import { buildChildEnv, findExecutable, readStrataDefaults } from "../config.mjs";
import { buildUserPrompt } from "../prompt.mjs";
import { runCodexProcess } from "./codex.mjs";

export const STRATA_EFFORTS = ["minimal", "low", "medium", "high"];

function extractOrigin(baseUrl) {
  try {
    const parsed = new URL(baseUrl);
    return parsed.origin;
  } catch {
    return baseUrl.replace(/\/v1\/?$/, "");
  }
}

/**
 * Parses one SSE `data: ...` payload from an OpenAI Responses API stream.
 */
export function parseResponsesApiSseEvent(eventType, dataText, state) {
  const trimmed = String(dataText || "").trim();
  if (!trimmed || trimmed === "[DONE]") return [];

  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return [];
  }

  const kind = obj.type || eventType || "";
  const events = [];

  if (kind === "response.output_text.delta" && typeof obj.delta === "string" && obj.delta) {
    state.streamedText += obj.delta;
    events.push({ type: "delta", delta: obj.delta });
    return events;
  }

  if (
    (kind === "response.reasoning_summary_text.delta" ||
      kind === "response.reasoning_text.delta" ||
      kind === "response.reasoning.delta") &&
    typeof obj.delta === "string" &&
    obj.delta
  ) {
    state.streamedThinking += obj.delta;
    events.push({ type: "thinking", delta: obj.delta });
    return events;
  }

  if (kind === "response.output_text.done" && typeof obj.text === "string" && !state.streamedText) {
    state.streamedText = obj.text;
    events.push({ type: "delta", delta: obj.text });
    return events;
  }

  if (kind === "response.completed" && obj.response) {
    if (obj.response.id) state.responseId = obj.response.id;
    if (obj.response.usage) state.usage = obj.response.usage;
    if (obj.response.model) state.resolvedModel = obj.response.model;
    if (!state.streamedText && Array.isArray(obj.response.output)) {
      const collected = [];
      for (const item of obj.response.output) {
        if (item.type === "message" && Array.isArray(item.content)) {
          for (const part of item.content) {
            if ((part.type === "output_text" || part.type === "text") && part.text) {
              collected.push(part.text);
            }
          }
        }
      }
      const joined = collected.join("");
      if (joined) {
        state.streamedText = joined;
        events.push({ type: "delta", delta: joined });
      }
    }
    return events;
  }

  if (kind === "response.failed" || kind === "error") {
    const msg = obj.response?.error?.message || obj.error?.message || obj.message || "Erreur Mistral Strata";
    events.push({ type: "error", message: msg });
  }

  return events;
}

/**
 * Parses one SSE `data: ...` payload from an OpenAI Chat Completions stream.
 */
export function parseChatCompletionsSseEvent(dataText, state) {
  const trimmed = String(dataText || "").trim();
  if (!trimmed || trimmed === "[DONE]") return [];

  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return [];
  }

  const events = [];
  if (obj.model) state.resolvedModel = obj.model;
  if (obj.usage) state.usage = obj.usage;

  if (obj.error) {
    events.push({ type: "error", message: obj.error.message || "Erreur API compatible OpenAI" });
    return events;
  }

  const choice = obj.choices?.[0];
  const delta = choice?.delta;
  if (delta) {
    const reasoning = delta.reasoning_content || delta.reasoning;
    if (typeof reasoning === "string" && reasoning) {
      state.streamedThinking += reasoning;
      events.push({ type: "thinking", delta: reasoning });
    }
    if (typeof delta.content === "string" && delta.content) {
      state.streamedText += delta.content;
      events.push({ type: "delta", delta: delta.content });
    }
  }
  return events;
}

async function consumeSseResponse(response, onBlock) {
  if (!response.body) {
    throw new Error("Réponse HTTP sans flux lisible.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  const flushBlock = (block) => {
    const lines = block.split(/\r?\n/);
    let eventName = "";
    const dataLines = [];
    for (const line of lines) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      onBlock(eventName, dataLines.join("\n"));
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let sep;
    while ((sep = buffer.search(/\r?\n\r?\n/)) !== -1) {
      const block = buffer.slice(0, sep);
      const match = buffer.slice(sep).match(/^\r?\n\r?\n/);
      buffer = buffer.slice(sep + (match ? match[0].length : 2));
      if (block.trim()) flushBlock(block);
    }
  }

  if (buffer.trim()) {
    flushBlock(buffer);
  }
}

function selectRecentHistoryImagePaths(recentHistory, maxImages = 3) {
  const chosen = new Set();
  for (let i = recentHistory.length - 1; i >= 0 && chosen.size < maxImages; i--) {
    const msg = recentHistory[i];
    if (msg?.role !== "user" || !Array.isArray(msg.attachments)) continue;
    for (let j = msg.attachments.length - 1; j >= 0 && chosen.size < maxImages; j--) {
      const fp = msg.attachments[j]?.filePath;
      if (fp) chosen.add(fp);
    }
  }
  return chosen;
}

function buildResponsesInput({ historyMessages, currentUserText, attachments, store }) {
  const input = [];
  const recentHistory = (historyMessages || []).slice(-16);
  const allowedImagePaths = selectRecentHistoryImagePaths(recentHistory, 3);
  const attachedPaths = new Set();

  recentHistory.forEach((msg) => {
    if (msg.role === "user") {
      const content = [];
      if (Array.isArray(msg.attachments)) {
        for (const att of msg.attachments) {
          if (!att?.filePath || !allowedImagePaths.has(att.filePath) || attachedPaths.has(att.filePath)) continue;
          const dataUrl = store.loadCaptureDataUrl(att.filePath);
          if (dataUrl) {
            attachedPaths.add(att.filePath);
            content.push({ type: "input_image", image_url: dataUrl });
          }
        }
      }
      content.push({ type: "input_text", text: msg.renderedPrompt || msg.prompt || "" });
      input.push({ role: "user", content });
    } else if (msg.role === "assistant" && msg.text) {
      input.push({
        role: "assistant",
        content: [{ type: "output_text", text: msg.text }]
      });
    }
  });

  const currentContent = [];
  for (const att of attachments || []) {
    if (att.base64 && att.mediaType) {
      currentContent.push({
        type: "input_image",
        image_url: `data:${att.mediaType};base64,${att.base64}`
      });
    }
  }
  currentContent.push({ type: "input_text", text: currentUserText });
  input.push({ role: "user", content: currentContent });

  return input;
}

function buildChatCompletionsMessages({ systemPrompt, historyMessages, currentUserText, attachments, store }) {
  const messages = [];
  if (systemPrompt) {
    messages.push({ role: "system", content: systemPrompt });
  }
  const recentHistory = (historyMessages || []).slice(-16);
  const allowedImagePaths = selectRecentHistoryImagePaths(recentHistory, 3);
  const attachedPaths = new Set();

  recentHistory.forEach((msg) => {
    if (msg.role === "user") {
      const parts = [];
      if (Array.isArray(msg.attachments)) {
        for (const att of msg.attachments) {
          if (!att?.filePath || !allowedImagePaths.has(att.filePath) || attachedPaths.has(att.filePath)) continue;
          const dataUrl = store.loadCaptureDataUrl(att.filePath);
          if (dataUrl) {
            attachedPaths.add(att.filePath);
            parts.push({ type: "image_url", image_url: { url: dataUrl } });
          }
        }
      }
      parts.push({ type: "text", text: msg.renderedPrompt || msg.prompt || "" });
      messages.push({ role: "user", content: parts });
    } else if (msg.role === "assistant" && msg.text) {
      messages.push({ role: "assistant", content: msg.text });
    }
  });

  const currentParts = [];
  for (const att of attachments || []) {
    if (att.base64 && att.mediaType) {
      currentParts.push({
        type: "image_url",
        image_url: { url: `data:${att.mediaType};base64,${att.base64}` }
      });
    }
  }
  currentParts.push({ type: "text", text: currentUserText });
  messages.push({ role: "user", content: currentParts });

  return messages;
}

export function createStrataProvider({ getConfig, dirs, store }) {
  return {
    id: "strata",
    label: "Mistral Strata",
    shortLabel: "Strata",
    efforts: STRATA_EFFORTS,

    getStrataConfig() {
      const cfg = getConfig().providers?.strata || {};
      const defaults = readStrataDefaults(cfg.codexHome || undefined);
      return {
        mode: cfg.mode || defaults.mode || "http",
        baseUrl: (cfg.baseUrl || defaults.baseUrl).replace(/\/+$/, ""),
        wireApi: cfg.wireApi || defaults.wireApi || "responses",
        codexHome: cfg.codexHome || defaults.codexHome,
        apiKey: cfg.apiKey || "",
        defaultModel: cfg.defaultModel || defaults.model || "mistral-5-nano",
        defaultEffort: cfg.defaultEffort || defaults.effort || "high",
        models: defaults.models
      };
    },

    getModels() {
      const sc = this.getStrataConfig();
      const models = (sc.models || []).map((m) => ({
        id: m.id,
        label: m.label || m.id
      }));
      if (sc.defaultModel && !models.some((m) => m.id === sc.defaultModel)) {
        models.unshift({ id: sc.defaultModel, label: sc.defaultModel });
      }
      return models.length ? models : [{ id: "mistral-5-nano", label: "Mistral 5 Nano (Strata)" }];
    },

    async checkHealth() {
      const sc = this.getStrataConfig();
      const origin = extractOrigin(sc.baseUrl);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1800);

      try {
        // Strictly probe `/health` (never `/metrics` or `/v1/...`), so Strata stays unloaded at rest.
        const resp = await fetch(`${origin}/health`, {
          method: "GET",
          signal: controller.signal
        });
        clearTimeout(timer);

        if (!resp.ok) {
          return {
            id: "strata",
            label: "Mistral Strata",
            available: true,
            ready: false,
            status: "offline",
            message: `Pont Strata a répondu HTTP ${resp.status} (${origin})`,
            baseUrl: sc.baseUrl,
            mode: sc.mode,
            models: this.getModels(),
            defaultModel: sc.defaultModel,
            efforts: STRATA_EFFORTS,
            defaultEffort: sc.defaultEffort
          };
        }

        let healthJson = {};
        try {
          healthJson = await resp.json();
        } catch {
          // Non-JSON /health is still reachable.
        }

        const loaded = Boolean(healthJson.strata_loaded);
        const busy = Boolean(healthJson.in_flight);
        const msg = busy
          ? "PC Windows en ligne · génération en cours"
          : loaded
            ? "PC Windows en ligne · modèle chargé"
            : "PC Windows en ligne · modèle en veille (se charge à la demande)";

        return {
          id: "strata",
          label: "Mistral Strata",
          available: true,
          ready: true,
          status: loaded ? "ready" : "standby",
          message: msg,
          baseUrl: sc.baseUrl,
          mode: sc.mode,
          models: this.getModels(),
          defaultModel: sc.defaultModel,
          efforts: STRATA_EFFORTS,
          defaultEffort: sc.defaultEffort
        };
      } catch {
        clearTimeout(timer);
        return {
          id: "strata",
          label: "Mistral Strata",
          available: true,
          ready: false,
          status: "offline",
          message: `PC Windows hors ligne ou Tailscale injoignable (${origin})`,
          baseUrl: sc.baseUrl,
          mode: sc.mode,
          models: this.getModels(),
          defaultModel: sc.defaultModel,
          efforts: STRATA_EFFORTS,
          defaultEffort: sc.defaultEffort
        };
      }
    },

    async ask({
      prompt,
      attachments,
      historyImages = [],
      missingHistory = [],
      documentContext,
      systemPrompt,
      model,
      effort,
      sessionId,
      historyMessages,
      signal,
      onEvent
    }) {
      const sc = this.getStrataConfig();
      const selectedModel = model || sc.defaultModel || "mistral-5-nano";
      const selectedEffort = effort || sc.defaultEffort || "high";

      if (sc.mode === "codex-cli") {
        const codexCfg = getConfig().providers?.codex || {};
        const binary = findExecutable("codex", codexCfg.binary);
        if (!binary) {
          throw new Error("CLI `codex` introuvable pour le mode Codex Strata.");
        }
        return await runCodexProcess({
          binary,
          cwd: dirs.workDir,
          env: buildChildEnv({ CODEX_HOME: sc.codexHome }),
          prompt,
          attachments,
          historyImages,
          missingHistory,
          documentContext,
          systemPrompt,
          model: selectedModel,
          effort: selectedEffort,
          sessionId,
          signal,
          onEvent,
          statusLabel: "Envoi vers Mistral Strata (Codex)…"
        });
      }

      const currentUserText = buildUserPrompt({
        prompt,
        attachments,
        documentContext,
        isFollowUp: (historyMessages || []).length > 0,
        includeImageFilePaths: false
      });

      const headers = {
        "Content-Type": "application/json",
        Accept: "text/event-stream"
      };
      if (sc.apiKey) {
        headers.Authorization = `Bearer ${sc.apiKey}`;
      }

      onEvent({ type: "status", message: "Connexion à Mistral Strata (PC Windows)…" });

      const useChatFirst = sc.wireApi === "chat_completions";

      const runResponsesApi = async () => {
        const body = {
          model: selectedModel,
          stream: true,
          instructions: systemPrompt || undefined,
          input: buildResponsesInput({
            historyMessages,
            currentUserText,
            attachments,
            store
          })
        };
        if (selectedEffort) {
          body.reasoning = { effort: selectedEffort };
        }

        const resp = await fetch(`${sc.baseUrl}/responses`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal
        });

        if (resp.status === 404 || resp.status === 405) {
          return { fallbackToChat: true };
        }

        if (!resp.ok) {
          const errText = await resp.text().catch(() => "");
          throw new Error(`Mistral Strata HTTP ${resp.status}${errText ? ` : ${errText.slice(0, 300)}` : ""}`);
        }

        const contentType = resp.headers.get("content-type") || "";
        if (contentType.includes("application/json")) {
          const data = await resp.json();
          const state = { streamedText: "", streamedThinking: "", responseId: data.id || null, usage: data.usage || null, resolvedModel: data.model || selectedModel };
          const events = parseResponsesApiSseEvent("response.completed", JSON.stringify({ type: "response.completed", response: data }), state);
          for (const ev of events) {
            if (ev.type === "error") throw new Error(ev.message);
            onEvent(ev);
          }
          return {
            text: state.streamedText,
            thinking: state.streamedThinking,
            providerSessionId: state.responseId,
            resolvedModel: state.resolvedModel,
            usage: state.usage
          };
        }

        const state = {
          streamedText: "",
          streamedThinking: "",
          responseId: null,
          usage: null,
          resolvedModel: selectedModel,
          lastError: null
        };

        await consumeSseResponse(resp, (eventName, dataText) => {
          const parsed = parseResponsesApiSseEvent(eventName, dataText, state);
          for (const ev of parsed) {
            if (ev.type === "error") state.lastError = ev.message;
            else onEvent(ev);
          }
        });

        if (state.lastError) throw new Error(state.lastError);
        return {
          text: state.streamedText,
          thinking: state.streamedThinking,
          providerSessionId: state.responseId,
          resolvedModel: state.resolvedModel,
          usage: state.usage
        };
      };

      const runChatCompletionsApi = async () => {
        const body = {
          model: selectedModel,
          stream: true,
          messages: buildChatCompletionsMessages({
            systemPrompt,
            historyMessages,
            currentUserText,
            attachments,
            store
          })
        };
        if (selectedEffort && selectedEffort !== "minimal") {
          body.reasoning_effort = selectedEffort;
        }

        const resp = await fetch(`${sc.baseUrl}/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal
        });

        if (!resp.ok) {
          const errText = await resp.text().catch(() => "");
          throw new Error(`Mistral Strata HTTP ${resp.status}${errText ? ` : ${errText.slice(0, 300)}` : ""}`);
        }

        const state = {
          streamedText: "",
          streamedThinking: "",
          usage: null,
          resolvedModel: selectedModel,
          lastError: null
        };

        await consumeSseResponse(resp, (_eventName, dataText) => {
          const parsed = parseChatCompletionsSseEvent(dataText, state);
          for (const ev of parsed) {
            if (ev.type === "error") state.lastError = ev.message;
            else onEvent(ev);
          }
        });

        if (state.lastError) throw new Error(state.lastError);
        return {
          text: state.streamedText,
          thinking: state.streamedThinking,
          providerSessionId: null,
          resolvedModel: state.resolvedModel,
          usage: state.usage
        };
      };

      try {
        if (!useChatFirst) {
          const result = await runResponsesApi();
          if (!result.fallbackToChat) {
            return result;
          }
        }
        return await runChatCompletionsApi();
      } catch (err) {
        if (signal?.aborted || err?.name === "AbortError") {
          throw Object.assign(new Error("Génération interrompue."), { code: "ABORTED" });
        }
        if (/fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH/i.test(String(err?.message || err?.cause?.code || ""))) {
          throw new Error(`Impossible de joindre Mistral Strata (${sc.baseUrl}). Vérifie que ton PC Windows et Tailscale sont actifs.`);
        }
        throw err;
      }
    }
  };
}
