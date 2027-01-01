import { spawn } from "node:child_process";
import { buildChildEnv, findExecutable, readCodexDefaults } from "../config.mjs";
import { buildUserPrompt } from "../prompt.mjs";

export const CODEX_EFFORTS = ["low", "medium", "high", "xhigh"];

function runShortCommand(binary, args, env, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn(binary, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { child.kill("SIGKILL"); } catch {}
        resolve({ code: -1, stdout, stderr: "timeout" });
      }
    }, timeoutMs);

    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code: -1, stdout, stderr: err.message });
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr });
      }
    });
  });
}

function emitDiff(fullText, emittedMap, itemId, eventType, events) {
  const prev = emittedMap.get(itemId) || "";
  if (!fullText) return;
  if (fullText.startsWith(prev)) {
    const delta = fullText.slice(prev.length);
    if (delta) {
      emittedMap.set(itemId, fullText);
      events.push({ type: eventType, delta });
    }
  } else if (fullText !== prev) {
    emittedMap.set(itemId, fullText);
    events.push({ type: eventType, delta: fullText });
  }
}

/**
 * Parses one JSONL line emitted by `codex exec --json` or `codex exec resume --json`.
 */
export function parseCodexStreamLine(line, state) {
  const trimmed = String(line || "").trim();
  if (!trimmed || !trimmed.startsWith("{")) return [];

  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return [];
  }

  const events = [];

  if (obj.type === "thread.started" && obj.thread_id) {
    state.threadId = obj.thread_id;
    return events;
  }

  if (obj.type === "item.delta" || obj.type === "agent_message.delta") {
    const delta = typeof obj.delta === "string" ? obj.delta : obj.delta?.text || "";
    const itemId = obj.item_id || obj.id || "default_agent";
    if (delta) {
      const prev = state.emittedTextByItem.get(itemId) || "";
      state.emittedTextByItem.set(itemId, prev + delta);
      state.streamedText += delta;
      events.push({ type: "delta", delta });
    }
    return events;
  }

  if (obj.type === "item.updated" || obj.type === "item.completed") {
    const item = obj.item;
    if (!item) return events;
    const itemId = item.id || "item_0";
    if (item.type === "agent_message") {
      const text = typeof item.text === "string"
        ? item.text
        : Array.isArray(item.content)
          ? item.content.map((c) => c?.text || "").join("")
          : "";
      const beforeCount = events.length;
      emitDiff(text, state.emittedTextByItem, itemId, "delta", events);
      for (let i = beforeCount; i < events.length; i++) {
        state.streamedText += events[i].delta;
      }
    } else if (item.type === "reasoning") {
      const reasoning = typeof item.text === "string"
        ? item.text
        : Array.isArray(item.summary)
          ? item.summary.map((s) => s?.text || "").join("\n")
          : "";
      const beforeCount = events.length;
      emitDiff(reasoning, state.emittedThinkingByItem, itemId, "thinking", events);
      for (let i = beforeCount; i < events.length; i++) {
        state.streamedThinking += events[i].delta;
      }
    }
    return events;
  }

  if (obj.type === "turn.completed") {
    if (obj.usage) state.usage = obj.usage;
    return events;
  }

  if (obj.type === "turn.failed" || obj.type === "error") {
    const msg = obj.error?.message || obj.message || "Codex a renvoyé une erreur.";
    events.push({ type: "error", message: msg });
  }

  return events;
}

export async function runCodexProcess({
  binary,
  cwd,
  env,
  prompt,
  attachments,
  historyImages = [],
  missingHistory = [],
  documentContext,
  systemPrompt,
  model,
  effort,
  sessionId,
  signal,
  onEvent,
  statusLabel = "Exécution de Codex…"
}) {
  const imagePaths = [];
  const seenPaths = new Set();
  for (const att of [...(historyImages || []), ...(attachments || [])]) {
    if (att?.filePath && !seenPaths.has(att.filePath)) {
      seenPaths.add(att.filePath);
      imagePaths.push(att.filePath);
    }
  }

  const args = ["exec"];
  if (sessionId) {
    args.push("resume", sessionId, "--json", "--skip-git-repo-check");
  } else {
    args.push("--json", "--sandbox", "read-only", "--skip-git-repo-check");
  }

  if (model) {
    args.push("-m", model);
  }
  if (effort) {
    args.push("--effort", effort);
  }
  for (const imgPath of imagePaths) {
    args.push("-i", imgPath);
  }
  // `--` stops variadic `-i <FILE>...` from swallowing the prompt marker `-`.
  args.push("--", "-");

  const userBody = buildUserPrompt({
    prompt,
    attachments,
    documentContext,
    isFollowUp: Boolean(sessionId),
    missingHistory,
    includeImageFilePaths: false
  });

  const fullPrompt = !sessionId && systemPrompt
    ? `<instructions>\n${systemPrompt}\n</instructions>\n\n${userBody}`
    : userBody;

  onEvent({ type: "status", message: statusLabel });

  return await new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"]
    });

    const state = {
      threadId: sessionId || null,
      emittedTextByItem: new Map(),
      emittedThinkingByItem: new Map(),
      streamedText: "",
      streamedThinking: "",
      usage: null,
      lastError: null
    };

    let stdoutBuf = "";
    let stderrText = "";
    let aborted = false;

    const onAbort = () => {
      aborted = true;
      try { child.kill("SIGTERM"); } catch {}
      setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, 1500).unref();
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const handleLine = (line) => {
      const parsed = parseCodexStreamLine(line, state);
      for (const ev of parsed) {
        if (ev.type === "error") {
          state.lastError = ev.message;
        } else {
          onEvent(ev);
        }
      }
    };

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      let nl;
      while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
        const line = stdoutBuf.slice(0, nl);
        stdoutBuf = stdoutBuf.slice(nl + 1);
        handleLine(line);
      }
    });

    child.stderr.on("data", (chunk) => {
      stderrText += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if (signal) signal.removeEventListener("abort", onAbort);
      reject(new Error(`Impossible de lancer Codex CLI : ${err.message}`));
    });

    child.on("close", (code) => {
      if (signal) signal.removeEventListener("abort", onAbort);
      if (stdoutBuf.trim()) {
        handleLine(stdoutBuf);
      }
      if (aborted) {
        reject(Object.assign(new Error("Génération interrompue."), { code: "ABORTED" }));
        return;
      }
      if (state.lastError) {
        reject(new Error(state.lastError));
        return;
      }
      if (code !== 0 && !state.streamedText) {
        const detail = stderrText.trim() || `Codex CLI s'est terminé avec le code ${code}.`;
        reject(new Error(detail));
        return;
      }
      resolve({
        text: state.streamedText,
        thinking: state.streamedThinking,
        providerSessionId: state.threadId,
        resolvedModel: model || readCodexDefaults().model || "codex",
        usage: state.usage
      });
    });

    child.stdin.write(fullPrompt, "utf8");
    child.stdin.end();
  });
}

export function createCodexProvider({ getConfig, dirs }) {
  return {
    id: "codex",
    label: "Codex",
    shortLabel: "Codex",
    efforts: CODEX_EFFORTS,

    getBinary() {
      const cfg = getConfig().providers?.codex || {};
      return findExecutable("codex", cfg.binary);
    },

    getModels() {
      const localDefaults = readCodexDefaults();
      const models = [{ id: "", label: localDefaults.model ? `Par défaut (${localDefaults.model})` : "Par défaut (config Codex)" }];
      const presets = ["gpt-6-luna", "gpt-5.4", "gpt-5.3-codex", "o4-mini"];
      for (const slug of presets) {
        if (!models.some((m) => m.id === slug)) {
          models.push({ id: slug, label: slug });
        }
      }
      if (localDefaults.model && !models.some((m) => m.id === localDefaults.model)) {
        models.splice(1, 0, { id: localDefaults.model, label: localDefaults.model });
      }
      return models;
    },

    async checkHealth() {
      const binary = this.getBinary();
      const cfg = getConfig().providers?.codex || {};
      if (!binary) {
        return {
          id: "codex",
          label: "Codex",
          available: false,
          ready: false,
          status: "missing",
          message: "CLI `codex` introuvable dans le PATH.",
          models: this.getModels(),
          defaultModel: cfg.defaultModel || "",
          efforts: CODEX_EFFORTS,
          defaultEffort: cfg.defaultEffort || "medium"
        };
      }

      const env = buildChildEnv();
      const res = await runShortCommand(binary, ["login", "status"], env, 5000);
      const output = `${res.stdout} ${res.stderr}`.trim();
      const loggedIn = res.code === 0 && !/not logged in/i.test(output);

      return {
        id: "codex",
        label: "Codex",
        available: true,
        ready: loggedIn,
        status: loggedIn ? "ready" : "auth_required",
        message: loggedIn ? (output || "Connecté") : "Non connecté — lancer `codex login`",
        binary,
        models: this.getModels(),
        defaultModel: cfg.defaultModel || "",
        efforts: CODEX_EFFORTS,
        defaultEffort: cfg.defaultEffort || "medium"
      };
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
      signal,
      onEvent
    }) {
      const binary = this.getBinary();
      if (!binary) {
        throw new Error("CLI `codex` introuvable. Vérifie le chemin dans les préférences Zotero AI.");
      }

      const cfg = getConfig().providers?.codex || {};
      const selectedModel = model !== undefined ? model : cfg.defaultModel;
      const selectedEffort = effort !== undefined ? effort : cfg.defaultEffort;

      return await runCodexProcess({
        binary,
        cwd: dirs.workDir,
        env: buildChildEnv(),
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
        statusLabel: "Analyse par Codex…"
      });
    }
  };
}
