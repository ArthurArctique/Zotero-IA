import { spawn } from "node:child_process";
import { buildChildEnv, findExecutable } from "../config.mjs";
import { buildUserPrompt } from "../prompt.mjs";

export const CLAUDE_MODELS = [
  { id: "", label: "Par défaut (Claude Code)" },
  { id: "sonnet", label: "Claude Sonnet" },
  { id: "opus", label: "Claude Opus" },
  { id: "haiku", label: "Claude Haiku (rapide)" }
];

export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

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

/**
 * Parses one NDJSON line emitted by `claude -p --output-format stream-json --verbose --include-partial-messages`.
 */
export function parseClaudeStreamLine(line, state) {
  const trimmed = String(line || "").trim();
  if (!trimmed) return [];

  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return [];
  }

  const events = [];

  if (obj.session_id && !state.sessionId) {
    state.sessionId = obj.session_id;
  }

  if (obj.type === "system" && obj.subtype === "init") {
    if (obj.model) state.resolvedModel = obj.model;
    return events;
  }

  if (obj.type === "stream_event" && obj.event) {
    const ev = obj.event;
    if (ev.type === "message_start" && ev.message?.model) {
      state.resolvedModel = ev.message.model;
    } else if (ev.type === "content_block_delta" && ev.delta) {
      if (ev.delta.type === "text_delta" && typeof ev.delta.text === "string" && ev.delta.text) {
        state.streamedText += ev.delta.text;
        events.push({ type: "delta", delta: ev.delta.text });
      } else if (ev.delta.type === "thinking_delta" && typeof ev.delta.thinking === "string" && ev.delta.thinking) {
        state.streamedThinking += ev.delta.thinking;
        events.push({ type: "thinking", delta: ev.delta.thinking });
      }
    } else if (ev.type === "error") {
      const msg = ev.error?.message || "Erreur Claude";
      events.push({ type: "error", message: msg });
    }
    return events;
  }

  if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
    if (obj.message.model) state.resolvedModel = obj.message.model;
    const textParts = obj.message.content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("");
    if (textParts && textParts.length > state.streamedText.length && textParts.startsWith(state.streamedText)) {
      const diff = textParts.slice(state.streamedText.length);
      state.streamedText = textParts;
      events.push({ type: "delta", delta: diff });
    } else if (textParts && !state.streamedText) {
      state.streamedText = textParts;
      events.push({ type: "delta", delta: textParts });
    }
    return events;
  }

  if (obj.type === "result" || ("stop_reason" in obj && "usage" in obj)) {
    if (obj.usage) state.usage = obj.usage;
    if (typeof obj.total_cost_usd === "number") state.costUsd = obj.total_cost_usd;
    if (obj.is_error) {
      events.push({ type: "error", message: obj.result || obj.error || "Claude a renvoyé une erreur." });
    } else if (typeof obj.result === "string" && obj.result && !state.streamedText) {
      state.streamedText = obj.result;
      events.push({ type: "delta", delta: obj.result });
    }
  }

  return events;
}

export function createClaudeProvider({ getConfig, dirs }) {
  return {
    id: "claude",
    label: "Claude",
    shortLabel: "Claude",
    efforts: CLAUDE_EFFORTS,

    getBinary() {
      const cfg = getConfig().providers?.claude || {};
      return findExecutable("claude", cfg.binary);
    },

    getModels() {
      return CLAUDE_MODELS;
    },

    async checkHealth() {
      const binary = this.getBinary();
      const cfg = getConfig().providers?.claude || {};
      if (!binary) {
        return {
          id: "claude",
          label: "Claude",
          available: false,
          ready: false,
          status: "missing",
          message: "CLI `claude` introuvable dans le PATH.",
          models: this.getModels(),
          defaultModel: cfg.defaultModel || "sonnet",
          efforts: CLAUDE_EFFORTS,
          defaultEffort: cfg.defaultEffort || "medium"
        };
      }

      const env = buildChildEnv();
      const res = await runShortCommand(binary, ["auth", "status"], env, 5000);
      let info = null;
      try {
        info = JSON.parse(res.stdout);
      } catch {
        // Non-JSON output
      }

      const loggedIn = info ? Boolean(info.loggedIn) : res.code === 0;
      const plan = info?.planTier || info?.subscriptionType || "";
      const detail = loggedIn
        ? `Connecté${plan ? ` (${plan})` : ""}`
        : "Non connecté — lancer `claude auth login`";

      return {
        id: "claude",
        label: "Claude",
        available: true,
        ready: loggedIn,
        status: loggedIn ? "ready" : "auth_required",
        message: detail,
        binary,
        models: this.getModels(),
        defaultModel: cfg.defaultModel || "sonnet",
        efforts: CLAUDE_EFFORTS,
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
        throw new Error("CLI `claude` introuvable. Vérifie le chemin dans les préférences Zotero AI.");
      }

      const cfg = getConfig().providers?.claude || {};
      const selectedModel = model !== undefined ? model : cfg.defaultModel;
      const selectedEffort = effort !== undefined ? effort : cfg.defaultEffort;

      const args = [
        "-p",
        "--tools", "",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--verbose",
        "--include-partial-messages"
      ];

      if (selectedModel) {
        args.push("--model", selectedModel);
      }
      if (selectedEffort) {
        args.push("--effort", selectedEffort);
      }
      if (sessionId) {
        args.push("--resume", sessionId);
      } else if (systemPrompt) {
        args.push("--system-prompt", systemPrompt);
      }

      const userText = buildUserPrompt({
        prompt,
        attachments,
        documentContext,
        isFollowUp: Boolean(sessionId),
        missingHistory,
        includeImageFilePaths: false
      });

      const contentBlocks = [];
      const seenPaths = new Set();
      for (const att of [...(historyImages || []), ...(attachments || [])]) {
        if (att.filePath && seenPaths.has(att.filePath)) continue;
        if (att.filePath) seenPaths.add(att.filePath);
        if (att.base64 && att.mediaType) {
          contentBlocks.push({
            type: "image",
            source: {
              type: "base64",
              media_type: att.mediaType,
              data: att.base64
            }
          });
        }
      }
      contentBlocks.push({ type: "text", text: userText });

      const inputMessage = JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: contentBlocks
        }
      }) + "\n";

      const env = buildChildEnv();
      onEvent({ type: "status", message: "Connexion à Claude…" });

      return await new Promise((resolve, reject) => {
        const child = spawn(binary, args, {
          cwd: dirs.workDir,
          env,
          stdio: ["pipe", "pipe", "pipe"]
        });

        const state = {
          sessionId: sessionId || null,
          resolvedModel: selectedModel || "",
          streamedText: "",
          streamedThinking: "",
          usage: null,
          costUsd: null,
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
          const parsed = parseClaudeStreamLine(line, state);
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
          reject(new Error(`Impossible de lancer Claude CLI : ${err.message}`));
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
            const detail = stderrText.trim() || `Claude CLI s'est terminé avec le code ${code}.`;
            reject(new Error(detail));
            return;
          }
          resolve({
            text: state.streamedText,
            thinking: state.streamedThinking,
            providerSessionId: state.sessionId,
            resolvedModel: state.resolvedModel,
            usage: state.usage
          });
        });

        child.stdin.write(inputMessage, "utf8");
        child.stdin.end();
      });
    }
  };
}
