import { spawn } from "node:child_process";
import { buildChildEnv, findExecutable } from "../config.mjs";
import { buildUserPrompt } from "../prompt.mjs";

export const ANTIGRAVITY_FALLBACK_MODELS = [
  { id: "", label: "Par défaut (Antigravity)" },
  { id: "gemini-4-neon-xhigh", label: "Gemini Neon (XHigh)" },
  { id: "gemini-4-neon-high", label: "Gemini Neon (High)" },
  { id: "gemini-4-neon-medium", label: "Gemini Neon (Medium)" },
  { id: "gemini-4-carbon-high", label: "Gemini Carbon (High)" },
  { id: "gemini-4-carbon-medium", label: "Gemini Carbon (Medium)" },
  { id: "gemini-helium-high", label: "Gemini Helium (High)" },
  { id: "gemini-helium-medium", label: "Gemini Helium (Medium)" },
  { id: "gemini-4-hydrogen-high", label: "Gemini Hydrogen (High)" }
];

export const ANTIGRAVITY_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

const MODEL_EFFORT_SUFFIX_RE = /-(?:none|low|medium|high|xhigh|max)$/i;

export function buildAntigravityArgs({ capturesDir, model = "", effort = "", sessionId = null }) {
  const args = [
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--mode", "auto",
    "--disable-slash-commands",
    "--add-dir", capturesDir
  ];

  const cleanModel = String(model || "").trim();
  const cleanEffort = String(effort || "").trim();

  if (cleanModel) {
    args.push("--model", cleanModel);
  }
  // Antigravity rejects `--effort` when `--model` already encodes a reasoning tier suffix (e.g. `-xhigh`).
  if (cleanEffort && !MODEL_EFFORT_SUFFIX_RE.test(cleanModel)) {
    args.push("--effort", cleanEffort);
  }
  if (sessionId) {
    args.push("--conversation", sessionId);
  }
  return args;
}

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

export function parseAgyModelsOutput(stdout) {
  const models = [{ id: "", label: "Par défaut (Antigravity)" }];
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^error:/i.test(line)) continue;
    const match = line.match(/^([a-z0-9._-]+)\s{2,}(.+)$/);
    if (match) {
      models.push({ id: match[1].trim(), label: match[2].trim() });
    }
  }
  return models.length > 1 ? models : ANTIGRAVITY_FALLBACK_MODELS;
}

/**
 * Parses one NDJSON line emitted by `agy --output-format stream-json`.
 */
export function parseAntigravityStreamLine(line, state) {
  const trimmed = String(line || "").trim();
  if (!trimmed || !trimmed.startsWith("{")) return [];

  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return [];
  }

  const events = [];

  if (obj.conversation_id && !state.conversationId) {
    state.conversationId = obj.conversation_id;
  }

  if (obj.event === "init") {
    if (obj.init?.model) state.resolvedModel = obj.init.model;
    return events;
  }

  if (obj.event === "step_update" && obj.step_update) {
    const su = obj.step_update;
    if (su.conversation_id && !state.conversationId) {
      state.conversationId = su.conversation_id;
    }
    if (su.step_type === "agent_response") {
      if (typeof su.text_delta === "string" && su.text_delta) {
        state.streamedText += su.text_delta;
        events.push({ type: "delta", delta: su.text_delta });
      }
      if (su.usage) state.usage = su.usage;
    } else if (su.step_type === "tool") {
      const toolName = su.tool_name || su.tool_info?.name || "outil";
      if (su.state === "ACTIVE") {
        const msg = toolName === "read_file"
          ? "Antigravity inspecte l'image capturée…"
          : `Antigravity exécute ${toolName}…`;
        events.push({ type: "status", message: msg });
      }
    }
    return events;
  }

  if (obj.event === "result" && obj.result) {
    const res = obj.result;
    if (res.conversation_id) state.conversationId = res.conversation_id;
    if (res.usage) state.usage = res.usage;
    if (res.status && res.status !== "SUCCESS") {
      events.push({
        type: "error",
        message: res.error || `Antigravity s'est arrêté avec le statut ${res.status}.`
      });
    } else if (typeof res.response === "string" && res.response && !state.streamedText) {
      state.streamedText = res.response;
      events.push({ type: "delta", delta: res.response });
    }
  }

  return events;
}

export function createAntigravityProvider({ getConfig, dirs }) {
  let cachedModels = null;

  return {
    id: "antigravity",
    label: "Antigravity",
    shortLabel: "Antigravity",
    efforts: ANTIGRAVITY_EFFORTS,

    getBinary() {
      const cfg = getConfig().providers?.antigravity || {};
      return findExecutable("agy", cfg.binary);
    },

    getModels() {
      return cachedModels || ANTIGRAVITY_FALLBACK_MODELS;
    },

    async checkHealth({ refresh = false } = {}) {
      const binary = this.getBinary();
      const cfg = getConfig().providers?.antigravity || {};
      if (!binary) {
        return {
          id: "antigravity",
          label: "Antigravity",
          available: false,
          ready: false,
          status: "missing",
          message: "CLI `agy` introuvable dans le PATH.",
          models: this.getModels(),
          defaultModel: cfg.defaultModel || "",
          efforts: ANTIGRAVITY_EFFORTS,
          defaultEffort: cfg.defaultEffort || "high"
        };
      }

      const env = buildChildEnv();
      const statusRes = await runShortCommand(binary, ["login", "--status"], env, 5000);
      const loggedIn = statusRes.code === 0;

      if (loggedIn && (refresh || !cachedModels)) {
        const modelsRes = await runShortCommand(binary, ["models"], env, 6000);
        if (modelsRes.code === 0) {
          cachedModels = parseAgyModelsOutput(modelsRes.stdout);
        }
      }

      return {
        id: "antigravity",
        label: "Antigravity",
        available: true,
        ready: loggedIn,
        status: loggedIn ? "ready" : "auth_required",
        message: loggedIn
          ? "Connecté (Antigravity CLI)"
          : "Non connecté — lancer `agy login` dans un terminal",
        binary,
        models: this.getModels(),
        defaultModel: cfg.defaultModel || "",
        efforts: ANTIGRAVITY_EFFORTS,
        defaultEffort: cfg.defaultEffort || "high"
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
        throw new Error("CLI `agy` introuvable. Vérifie le chemin dans les préférences Zotero AI.");
      }

      const cfg = getConfig().providers?.antigravity || {};
      const selectedModel = model !== undefined ? model : cfg.defaultModel;
      const selectedEffort = effort !== undefined ? effort : cfg.defaultEffort;

      const args = buildAntigravityArgs({
        capturesDir: dirs.capturesDir,
        model: selectedModel,
        effort: selectedEffort,
        sessionId
      });

      const hasImages =
        (attachments || []).some((a) => Boolean(a.filePath)) ||
        (historyImages || []).some((a) => Boolean(a.filePath));
      const userBody = buildUserPrompt({
        prompt,
        attachments,
        documentContext,
        isFollowUp: Boolean(sessionId),
        missingHistory,
        includeImageFilePaths: hasImages
      });

      const imageDirective = hasImages
        ? "IMPORTANT : Une ou plusieurs captures PNG d'un PDF sont référencées ci-dessous. Commence impérativement par appeler `read_file` sur chaque chemin d'image indiqué pour voir la figure/zone exacte avant de répondre.\n\n"
        : "";

      const fullPrompt = !sessionId && systemPrompt
        ? `${systemPrompt}\n\n${imageDirective}${userBody}`
        : `${imageDirective}${userBody}`;

      const inputMessage = JSON.stringify({
        event: "user",
        message: { content: fullPrompt }
      }) + "\n";

      const env = buildChildEnv();
      onEvent({ type: "status", message: "Connexion à Antigravity…" });

      return await new Promise((resolve, reject) => {
        const child = spawn(binary, args, {
          cwd: dirs.workDir,
          env,
          stdio: ["pipe", "pipe", "pipe"]
        });

        const state = {
          conversationId: sessionId || null,
          resolvedModel: selectedModel || "",
          streamedText: "",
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
          const parsed = parseAntigravityStreamLine(line, state);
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
          reject(new Error(`Impossible de lancer Antigravity CLI : ${err.message}`));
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
            const errMsg = /sign in|authentication/i.test(stderrText)
              ? "Antigravity CLI n'est pas connecté. Lance `agy login` dans un terminal puis réessaie."
              : (stderrText.trim() || `Antigravity CLI s'est terminé avec le code ${code}.`);
            reject(new Error(errMsg));
            return;
          }
          resolve({
            text: state.streamedText,
            thinking: "",
            providerSessionId: state.conversationId,
            resolvedModel: state.resolvedModel || "antigravity",
            usage: state.usage
          });
        });

        child.stdin.write(inputMessage, "utf8");
        child.stdin.end();
      });
    }
  };
}
