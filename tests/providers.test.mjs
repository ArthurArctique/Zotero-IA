import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseSimpleTomlKeyValues, readStrataDefaults } from "../daemon/config.mjs";
import { buildUserPrompt, formatConversationHistory } from "../daemon/prompt.mjs";
import { buildAntigravityArgs, parseAgyModelsOutput, parseAntigravityStreamLine } from "../daemon/providers/antigravity.mjs";
import { parseClaudeStreamLine } from "../daemon/providers/claude.mjs";
import { parseCodexStreamLine } from "../daemon/providers/codex.mjs";
import { parseChatCompletionsSseEvent, parseResponsesApiSseEvent } from "../daemon/providers/strata.mjs";
import { createBridgeServer } from "../daemon/server.mjs";
import { ConversationStore } from "../daemon/store.mjs";

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

test("parseClaudeStreamLine handles init, thinking, text deltas, dedup assistant, and usage", () => {
  const state = { sessionId: null, resolvedModel: "", streamedText: "", streamedThinking: "", usage: null };

  assert.deepEqual(
    parseClaudeStreamLine(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_1", model: "claude-sonnet" }), state),
    []
  );
  assert.equal(state.sessionId, "sess_1");
  assert.equal(state.resolvedModel, "claude-sonnet");

  const tEvents = parseClaudeStreamLine(
    JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Analyse..." } }
    }),
    state
  );
  assert.deepEqual(tEvents, [{ type: "thinking", delta: "Analyse..." }]);

  const d1 = parseClaudeStreamLine(
    JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "Bonjour " } }
    }),
    state
  );
  const d2 = parseClaudeStreamLine(
    JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "Arthur" } }
    }),
    state
  );
  assert.deepEqual(d1, [{ type: "delta", delta: "Bonjour " }]);
  assert.deepEqual(d2, [{ type: "delta", delta: "Arthur" }]);

  // Assistant summary repeating already streamed text should emit no duplicate delta.
  const dup = parseClaudeStreamLine(
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "Bonjour Arthur" }] }
    }),
    state
  );
  assert.deepEqual(dup, []);

  // Result line records usage without duplicating text.
  const res = parseClaudeStreamLine(
    JSON.stringify({ stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 4 }, result: "Bonjour Arthur" }),
    state
  );
  assert.deepEqual(res, []);
  assert.deepEqual(state.usage, { input_tokens: 10, output_tokens: 4 });
});

test("parseCodexStreamLine handles thread start, incremental updates, deduplication, and reasoning", () => {
  const state = {
    threadId: null,
    emittedTextByItem: new Map(),
    emittedThinkingByItem: new Map(),
    streamedText: "",
    streamedThinking: "",
    usage: null
  };

  parseCodexStreamLine(JSON.stringify({ type: "thread.started", thread_id: "thr_abc" }), state);
  assert.equal(state.threadId, "thr_abc");

  const r = parseCodexStreamLine(
    JSON.stringify({ type: "item.completed", item: { id: "r1", type: "reasoning", text: "Step 1" } }),
    state
  );
  assert.deepEqual(r, [{ type: "thinking", delta: "Step 1" }]);

  const u1 = parseCodexStreamLine(
    JSON.stringify({ type: "item.updated", item: { id: "m1", type: "agent_message", text: "Hello" } }),
    state
  );
  const u2 = parseCodexStreamLine(
    JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "Hello world" } }),
    state
  );
  assert.deepEqual(u1, [{ type: "delta", delta: "Hello" }]);
  assert.deepEqual(u2, [{ type: "delta", delta: " world" }]);
  assert.equal(state.streamedText, "Hello world");
});

test("parseAntigravityStreamLine & parseAgyModelsOutput handle NDJSON stream and models list", () => {
  const state = { conversationId: null, resolvedModel: "", streamedText: "", usage: null };

  parseAntigravityStreamLine(
    JSON.stringify({ event: "init", conversation_id: "agy_123", init: { model: "gemini-4-neon-high" } }),
    state
  );
  assert.equal(state.conversationId, "agy_123");
  assert.equal(state.resolvedModel, "gemini-4-neon-high");

  const toolEv = parseAntigravityStreamLine(
    JSON.stringify({
      event: "step_update",
      step_update: { step_type: "tool", tool_name: "read_file", state: "ACTIVE" }
    }),
    state
  );
  assert.equal(toolEv[0].type, "status");
  assert.match(toolEv[0].message, /image/i);

  const deltaEv = parseAntigravityStreamLine(
    JSON.stringify({
      event: "step_update",
      step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "Voici la réponse." }
    }),
    state
  );
  assert.deepEqual(deltaEv, [{ type: "delta", delta: "Voici la réponse." }]);

  const models = parseAgyModelsOutput("gemini-4-neon-high   Gemini Neon (High)\ngemini-helium-high   Gemini Helium (High)\n");
  assert.equal(models.length, 3);
  assert.equal(models[1].id, "gemini-4-neon-high");

  // Do not pass --effort when --model already encodes a reasoning tier suffix.
  const argsWithSuffix = buildAntigravityArgs({
    capturesDir: "/tmp/cap",
    model: "gemini-4-neon-xhigh",
    effort: "high"
  });
  assert.ok(argsWithSuffix.includes("--model"));
  assert.ok(!argsWithSuffix.includes("--effort"));

  // Pass --effort when using default model (no suffix).
  const argsDefault = buildAntigravityArgs({
    capturesDir: "/tmp/cap",
    model: "",
    effort: "high"
  });
  assert.ok(!argsDefault.includes("--model"));
  assert.ok(argsDefault.includes("--effort"));
});

test("Strata Responses API and Chat Completions SSE parsers stream text and thinking", () => {
  const state = { streamedText: "", streamedThinking: "", responseId: null, usage: null, resolvedModel: "" };

  assert.deepEqual(
    parseResponsesApiSseEvent(
      "response.reasoning_summary_text.delta",
      JSON.stringify({ type: "response.reasoning_summary_text.delta", delta: "Je regarde la courbe." }),
      state
    ),
    [{ type: "thinking", delta: "Je regarde la courbe." }]
  );
  assert.deepEqual(
    parseResponsesApiSseEvent(
      "response.output_text.delta",
      JSON.stringify({ type: "response.output_text.delta", delta: "Le pic est à 42 nm." }),
      state
    ),
    [{ type: "delta", delta: "Le pic est à 42 nm." }]
  );
  parseResponsesApiSseEvent(
    "response.completed",
    JSON.stringify({ type: "response.completed", response: { id: "resp_9", model: "mistral-5-nano", usage: { total_tokens: 99 } } }),
    state
  );
  assert.equal(state.responseId, "resp_9");
  assert.equal(state.usage.total_tokens, 99);

  const chatState = { streamedText: "", streamedThinking: "", usage: null, resolvedModel: "" };
  const cEv = parseChatCompletionsSseEvent(
    JSON.stringify({ choices: [{ delta: { reasoning_content: "Hmm", content: "OK" } }] }),
    chatState
  );
  assert.deepEqual(cEv, [
    { type: "thinking", delta: "Hmm" },
    { type: "delta", delta: "OK" }
  ]);
});

test("TOML parser and readStrataDefaults discover Strata URL and catalog models", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zotero-ai-strata-cfg-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "config.toml"),
      `model = "mistral-5-nano"\nmodel_reasoning_effort = "medium"\n[model_providers.strata]\nbase_url = "http://pc.example.ts.net:1235/v1"\nwire_api = "responses"\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, "strata-catalog.json"),
      JSON.stringify({
        models: [
          {
            slug: "mistral-5-nano",
            display_name: "Mistral 5 Nano Custom",
            default_reasoning_level: "high",
            supported_reasoning_levels: [{ effort: "minimal" }, { effort: "high" }]
          }
        ]
      })
    );

    const parsed = parseSimpleTomlKeyValues(fs.readFileSync(path.join(tmpDir, "config.toml"), "utf8"));
    assert.equal(parsed.sections["model_providers.strata"].base_url, "http://pc.example.ts.net:1235/v1");

    const strata = readStrataDefaults(tmpDir);
    assert.equal(strata.baseUrl, "http://pc.example.ts.net:1235/v1");
    assert.equal(strata.model, "mistral-5-nano");
    assert.equal(strata.effort, "medium");
    assert.equal(strata.models[0].label, "Mistral 5 Nano Custom");
    assert.deepEqual(strata.models[0].efforts, ["minimal", "high"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ConversationStore saves captures, deduplicates by hash, and persists per-PDF conversations", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zotero-ai-store-"));
  try {
    const store = new ConversationStore({
      conversationsDir: path.join(tmpDir, "conversations"),
      capturesDir: path.join(tmpDir, "captures")
    });

    const img1 = store.saveCaptureImage(TINY_PNG_DATA_URL, { pageNumber: 4, index: 0 });
    const img2 = store.saveCaptureImage(TINY_PNG_DATA_URL, { pageNumber: 4, index: 0 });
    assert.equal(img1.filePath, img2.filePath);
    assert.equal(store.loadCaptureDataUrl(img1.filePath), TINY_PNG_DATA_URL);

    assert.throws(() => store.saveCaptureImage("not-an-image"), /Format d'image invalide/);

    const conv = store.createOrGetConversation({ itemKey: "ITEMKEY1", title: "Bioinfo Fig 2" });
    conv.messages.push({ role: "user", prompt: "Explique", createdAt: Date.now() });
    store.saveConversation(conv);

    const listed = store.listByItem("ITEMKEY1");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].messages.length, 1);

    assert.equal(store.deleteConversation("ITEMKEY1", conv.id), true);
    assert.equal(store.listByItem("ITEMKEY1").length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildUserPrompt formats document context, zones, and omits redundant metadata on follow-up", () => {
  const turn1 = buildUserPrompt({
    prompt: "Explique l'axe Y",
    attachments: [{ label: "Zone p.5", pageNumber: 5, text: "Expression (TPM)", filePath: "/tmp/z.png" }],
    documentContext: { title: "RNA-seq review", authors: "Doe", year: "2025", pageNumber: 5, pageCount: 20 },
    isFollowUp: false,
    includeImageFilePaths: true
  });
  assert.match(turn1, /RNA-seq review/);
  assert.match(turn1, /\/tmp\/z\.png/);
  assert.match(turn1, /Expression \(TPM\)/);

  const turn2 = buildUserPrompt({
    prompt: "Et l'axe X ?",
    attachments: [],
    documentContext: { title: "RNA-seq review", pageNumber: 5 },
    isFollowUp: true
  });
  assert.doesNotMatch(turn2, /## Contexte du PDF Zotero/);
  assert.match(turn2, /Et l'axe X \?/);

  // Cross-provider handoff injects unseen turns with provider attribution and image file paths when requested.
  const handoff = buildUserPrompt({
    prompt: "Es-tu d'accord avec Claude ?",
    attachments: [],
    documentContext: { title: "RNA-seq review", pageNumber: 5 },
    isFollowUp: false,
    missingHistory: [
      {
        role: "user",
        pageNumber: 5,
        prompt: "Explique l'axe Y",
        attachments: [{ label: "Zone p.5", pageNumber: 5, filePath: "/tmp/z.png", text: "TPM" }]
      },
      {
        role: "assistant",
        provider: "claude",
        model: "claude-sonnet",
        text: "L'axe Y montre les TPM normalisés."
      }
    ],
    includeImageFilePaths: true
  });
  assert.match(handoff, /Historique précédent de cette discussion/);
  assert.match(handoff, /Assistant \(Claude · claude-sonnet\)/);
  assert.match(handoff, /\/tmp\/z\.png/);
  assert.match(handoff, /TPM normalisés/);

  // Returning to a resumed provider labels intermediate turns clearly.
  const resumeHandoff = buildUserPrompt({
    prompt: "Conclusion ?",
    attachments: [],
    documentContext: { pageNumber: 5 },
    isFollowUp: true,
    missingHistory: [
      { role: "user", prompt: "Avis de Codex ?" },
      { role: "assistant", provider: "codex", model: "gpt-6-luna", text: "Je confirme." }
    ]
  });
  assert.match(resumeHandoff, /Échanges intermédiaires/);
  assert.match(resumeHandoff, /Assistant \(Codex · gpt-6-luna\)/);
  assert.ok(formatConversationHistory([]).length === 0);
});

test("Full HTTP/SSE integration test: bridge server streams multimodal request to mock Strata endpoint", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "zotero-ai-e2e-"));
  const receivedBodies = [];

  // Mock Mistral Strata server (non-waking /health + SSE /v1/responses)
  const mockStrata = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ strata_loaded: false, in_flight: false }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/responses") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", delta: "Analyse visuelle." })}\n\n`);
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "C'est une " })}\n\n`);
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "figure de test." })}\n\n`);
      res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_mock_1", model: "mistral-5-nano", usage: { input_tokens: 40, output_tokens: 8 } } })}\n\n`);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockStrata.listen(0, "127.0.0.1", r));
  const mockPort = mockStrata.address().port;

  const bridge = createBridgeServer({ homeDir: tmpHome, port: 0 });
  const { port: bridgePort } = await bridge.listen();
  const base = `http://127.0.0.1:${bridgePort}`;
  const authHeaders = { "X-Zotero-AI-Token": bridge.token, "Content-Type": "application/json" };

  try {
    // 1. /health is reachable without token
    const healthResp = await fetch(`${base}/health`);
    assert.equal(healthResp.status, 200);
    const health = await healthResp.json();
    assert.equal(health.ok, true);

    // 2. Protected route rejects missing token
    const unauth = await fetch(`${base}/providers`);
    assert.equal(unauth.status, 401);

    // 3. Configure Strata to point at our mock server
    const cfgResp = await fetch(`${base}/config`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        providers: {
          strata: {
            mode: "http",
            baseUrl: `http://127.0.0.1:${mockPort}/v1`,
            wireApi: "responses",
            defaultModel: "mistral-5-nano"
          }
        }
      })
    });
    assert.equal(cfgResp.status, 200);
    const cfgJson = await cfgResp.json();
    const strataStatus = cfgJson.providers.find((p) => p.id === "strata");
    assert.equal(strataStatus.status, "standby");
    assert.equal(strataStatus.ready, true);

    // 4. Stream a multimodal question with a cropped zone image
    const askResp = await fetch(`${base}/ask`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        provider: "strata",
        model: "mistral-5-nano",
        effort: "medium",
        prompt: "Décris cette zone.",
        attachments: [
          {
            kind: "area",
            label: "Zone p.3",
            pageNumber: 3,
            width: 1,
            height: 1,
            imageDataUrl: TINY_PNG_DATA_URL,
            text: "Fig. 1"
          }
        ],
        documentContext: {
          itemKey: "PDFKEY99",
          title: "Cours GNF",
          pageNumber: 3
        }
      })
    });
    assert.equal(askResp.status, 200);
    const rawSse = await askResp.text();
    assert.match(rawSse, /event: meta/);
    assert.match(rawSse, /event: thinking/);
    assert.match(rawSse, /event: delta/);
    assert.match(rawSse, /event: done/);
    assert.match(rawSse, /figure de test\./);

    // Verify Strata received the base64 input_image block!
    assert.equal(receivedBodies.length, 1);
    const userTurnContent = receivedBodies[0].input[0].content;
    assert.equal(userTurnContent[0].type, "input_image");
    assert.equal(userTurnContent[0].image_url, TINY_PNG_DATA_URL);

    // 5. Verify conversation & capture persisted and readable
    const convResp = await fetch(`${base}/conversations?itemKey=PDFKEY99`, { headers: authHeaders });
    const convData = await convResp.json();
    assert.equal(convData.conversations.length, 1);
    assert.equal(convData.conversations[0].messages.length, 2);
    const savedFileName = convData.conversations[0].messages[0].attachments[0].fileName;
    assert.ok(savedFileName);

    const capResp = await fetch(`${base}/captures/${encodeURIComponent(savedFileName)}`, { headers: authHeaders });
    const capData = await capResp.json();
    assert.equal(capData.dataUrl, TINY_PNG_DATA_URL);

    // 6. Simulate switching providers mid-conversation:
    // Seed an earlier Claude turn with a captured image, then send a follow-up to Strata on the same conversationId.
    const convId = convData.conversations[0].id;
    const savedConv = bridge.store.getConversation("PDFKEY99", convId);
    savedConv.messages.push(
      {
        id: "t2_u",
        role: "user",
        prompt: "Question intermédiaire envoyée à Claude",
        renderedPrompt: "Question intermédiaire envoyée à Claude",
        pageNumber: 3,
        attachments: []
      },
      {
        id: "t2_a",
        role: "assistant",
        provider: "claude",
        model: "claude-sonnet",
        text: "Réponse de Claude sur la courbe bleue."
      }
    );
    bridge.store.saveConversation(savedConv);

    const followUpResp = await fetch(`${base}/ask`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        conversationId: convId,
        provider: "strata",
        model: "mistral-5-nano",
        effort: "medium",
        prompt: "Et toi Strata, que penses-tu de la réponse de Claude ?",
        attachments: [],
        documentContext: { itemKey: "PDFKEY99", title: "Cours GNF", pageNumber: 3 }
      })
    });
    assert.equal(followUpResp.status, 200);
    await followUpResp.text();

    assert.equal(receivedBodies.length, 2);
    const secondInput = receivedBodies[1].input;
    // Strata must receive Turn 1 (with its original input_image!), Turn 2 (Claude's turn), AND Turn 3!
    assert.equal(secondInput.length, 5);
    assert.equal(secondInput[0].content[0].type, "input_image");
    assert.equal(secondInput[0].content[0].image_url, TINY_PNG_DATA_URL);
    assert.match(secondInput[3].content[0].text, /Réponse de Claude sur la courbe bleue/);
    assert.match(secondInput[4].content[0].text, /que penses-tu de la réponse de Claude/);

    // Verify providerSyncIndex updated for strata
    const updatedConv = bridge.store.getConversation("PDFKEY99", convId);
    assert.equal(updatedConv.providerSyncIndex.strata, 6);
  } finally {
    await bridge.close();
    await new Promise((r) => mockStrata.close(r));
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
