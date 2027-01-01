import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { URL, pathToFileURL } from "node:url";
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_SYSTEM_PROMPT,
  ensureRuntimeDirs,
  getHomeDir,
  loadConfig,
  loadOrCreateToken,
  sanitizeConfigForClient,
  saveConfig
} from "./config.mjs";
import { buildUserPrompt } from "./prompt.mjs";
import { createProviderRegistry } from "./providers/index.mjs";
import { ConversationStore } from "./store.mjs";

export const DAEMON_VERSION = "1.0.0";
const MAX_BODY_BYTES = 32 * 1024 * 1024; // 32 MB for multi-zone high-DPI PNGs

function secureEqual(left, right) {
  const a = Buffer.from(String(left || ""), "utf8");
  const b = Buffer.from(String(right || ""), "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  // Zotero chrome windows send no Origin or null/chrome:// origin.
  if (origin === "null" || !origin || origin.startsWith("chrome://") || origin.startsWith("resource://")) {
    res.setHeader("Access-Control-Allow-Origin", origin || "*");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Zotero-AI-Token");
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload)
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Requête trop volumineuse (> 32 Mo)."), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error("Corps JSON invalide."), { status: 400 }));
      }
    });

    req.on("error", (err) => reject(err));
  });
}

function writeSse(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function collectUnseenHistoryImages(missingHistory, store, maxImages = 3) {
  const collected = [];
  const seenPaths = new Set();

  // Traverse from newest to oldest so we prioritize the most recent captured zones.
  for (let i = missingHistory.length - 1; i >= 0 && collected.length < maxImages; i--) {
    const msg = missingHistory[i];
    if (!msg || msg.role !== "user" || !Array.isArray(msg.attachments)) continue;
    for (let j = msg.attachments.length - 1; j >= 0 && collected.length < maxImages; j--) {
      const att = msg.attachments[j];
      if (!att?.filePath || seenPaths.has(att.filePath)) continue;
      const dataUrl = store.loadCaptureDataUrl(att.filePath);
      if (!dataUrl) continue;
      const match = dataUrl.match(/^data:(image\/[^;]+);base64,(.+)$/);
      if (!match) continue;
      seenPaths.add(att.filePath);
      collected.unshift({
        ...att,
        mediaType: match[1],
        base64: match[2],
        fromHistory: true
      });
    }
  }
  return collected;
}

function summarizeConversationTitle(prompt, attachments, documentContext) {
  const cleanPrompt = String(prompt || "").replace(/\s+/g, " ").trim();
  if (cleanPrompt) {
    return cleanPrompt.length > 64 ? `${cleanPrompt.slice(0, 61)}…` : cleanPrompt;
  }
  const firstPage = attachments?.[0]?.pageNumber || documentContext?.pageNumber;
  if (firstPage) {
    return `Zone page ${firstPage}`;
  }
  return documentContext?.title ? documentContext.title.slice(0, 64) : "Discussion PDF";
}

export function createBridgeServer({ homeDir = getHomeDir(), port, host = DEFAULT_HOST } = {}) {
  const dirs = ensureRuntimeDirs(homeDir);
  const token = loadOrCreateToken(dirs.tokenPath);
  let config = loadConfig(dirs.configPath);
  const effectivePort = Number(port ?? config.port ?? DEFAULT_PORT);

  const store = new ConversationStore({
    conversationsDir: dirs.conversationsDir,
    capturesDir: dirs.capturesDir
  });

  const registry = createProviderRegistry({
    getConfig: () => config,
    dirs,
    store
  });

  const activeRequests = new Map();

  const isAuthorized = (req) => {
    const headerToken = req.headers["x-zotero-ai-token"];
    if (headerToken && secureEqual(headerToken, token)) return true;
    const auth = String(req.headers.authorization || "");
    if (auth.startsWith("Bearer ") && secureEqual(auth.slice(7).trim(), token)) return true;
    return false;
  };

  const server = http.createServer(async (req, res) => {
    setCorsHeaders(req, res);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const parsedUrl = new URL(req.url || "/", `http://${host}:${effectivePort}`);
    const pathname = parsedUrl.pathname;

    // Public loopback health ping (exposes no private data).
    if (req.method === "GET" && pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        name: "zotero-ai-daemon",
        version: DAEMON_VERSION,
        pid: process.pid,
        port: effectivePort
      });
      return;
    }

    if (!isAuthorized(req)) {
      sendJson(res, 401, {
        ok: false,
        error: "Jeton d'authentification manquant ou invalide (~/.zotero-ai/token)."
      });
      return;
    }

    try {
      if (req.method === "GET" && pathname === "/providers") {
        const refresh = parsedUrl.searchParams.get("refresh") === "1";
        const providers = await registry.checkAllHealth({ refresh });
        sendJson(res, 200, {
          ok: true,
          defaultProvider: config.defaultProvider || "claude",
          providers
        });
        return;
      }

      if (req.method === "GET" && pathname === "/config") {
        sendJson(res, 200, {
          ok: true,
          config: sanitizeConfigForClient(config),
          defaultSystemPrompt: DEFAULT_SYSTEM_PROMPT
        });
        return;
      }

      if (req.method === "PUT" && pathname === "/config") {
        const patch = await readJsonBody(req);
        // Preserve existing Strata API key if client sends empty string without explicit clear flag.
        if (patch?.providers?.strata && patch.providers.strata.apiKey === "" && !patch.providers.strata.clearApiKey) {
          delete patch.providers.strata.apiKey;
        }
        if (patch?.providers?.strata) {
          delete patch.providers.strata.clearApiKey;
          delete patch.providers.strata.hasApiKey;
        }
        config = saveConfig(dirs.configPath, { ...config, ...patch });
        // Refresh cached provider health after config change.
        const providers = await registry.checkAllHealth({ refresh: true });
        sendJson(res, 200, {
          ok: true,
          config: sanitizeConfigForClient(config),
          providers
        });
        return;
      }

      if (req.method === "GET" && pathname === "/conversations") {
        const itemKey = parsedUrl.searchParams.get("itemKey") || "general";
        const list = store.listByItem(itemKey);
        sendJson(res, 200, { ok: true, conversations: list });
        return;
      }

      if (req.method === "GET" && pathname.startsWith("/captures/")) {
        const fileName = decodeURIComponent(pathname.slice("/captures/".length));
        if (!/^[A-Za-z0-9._-]+$/.test(fileName)) {
          sendJson(res, 400, { ok: false, error: "Nom de capture invalide." });
          return;
        }
        const dataUrl = store.loadCaptureDataUrl(`${dirs.capturesDir}/${fileName}`);
        if (!dataUrl) {
          sendJson(res, 404, { ok: false, error: "Capture introuvable." });
          return;
        }
        sendJson(res, 200, { ok: true, dataUrl });
        return;
      }

      if (req.method === "DELETE" && pathname.startsWith("/conversations/")) {
        const convId = decodeURIComponent(pathname.slice("/conversations/".length));
        const itemKey = parsedUrl.searchParams.get("itemKey") || "general";
        const deleted = store.deleteConversation(itemKey, convId);
        sendJson(res, 200, { ok: true, deleted });
        return;
      }

      if (req.method === "POST" && pathname.startsWith("/abort/")) {
        const requestId = decodeURIComponent(pathname.slice("/abort/".length));
        const controller = activeRequests.get(requestId);
        if (controller) {
          controller.abort();
          activeRequests.delete(requestId);
          sendJson(res, 200, { ok: true, aborted: true });
        } else {
          sendJson(res, 200, { ok: true, aborted: false });
        }
        return;
      }

      if (req.method === "POST" && pathname === "/ask") {
        const body = await readJsonBody(req);
        const providerId = String(body.provider || config.defaultProvider || "claude");
        const provider = registry.get(providerId);
        if (!provider) {
          sendJson(res, 400, { ok: false, error: `Fournisseur IA inconnu : ${providerId}` });
          return;
        }

        const requestId = String(body.requestId || `req_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`);
        const itemKey = String(body.documentContext?.itemKey || "general");
        const rawAttachments = Array.isArray(body.attachments) ? body.attachments : [];

        // Persist captured zone images on disk so CLI tools (Codex/Antigravity) and history can access them.
        const savedAttachments = [];
        for (let i = 0; i < rawAttachments.length; i++) {
          const att = rawAttachments[i] || {};
          let savedImg = null;
          if (att.imageDataUrl) {
            savedImg = store.saveCaptureImage(att.imageDataUrl, {
              pageNumber: att.pageNumber || null,
              index: i
            });
          } else if (att.fileName) {
            const loaded = store.loadCaptureDataUrl(`${dirs.capturesDir}/${att.fileName}`);
            if (loaded) {
              savedImg = store.saveCaptureImage(loaded, {
                pageNumber: att.pageNumber || null,
                index: i
              });
            }
          }
          savedAttachments.push({
            kind: att.kind || (savedImg ? "area" : "text"),
            label: att.label || (savedImg ? `Zone ${i + 1}` : "Sélection"),
            pageNumber: att.pageNumber || null,
            pageLabel: att.pageLabel || null,
            width: att.width || null,
            height: att.height || null,
            text: att.text || "",
            fileName: savedImg?.fileName || null,
            filePath: savedImg?.filePath || null,
            mediaType: savedImg?.mediaType || null,
            base64: savedImg?.base64 || null
          });
        }

        const conv = store.createOrGetConversation({
          itemKey,
          conversationId: body.conversationId || null,
          title: summarizeConversationTitle(body.prompt, savedAttachments, body.documentContext),
          provider: providerId,
          model: body.model || "",
          effort: body.effort || "",
          documentContext: body.documentContext || {}
        });

        const historyBeforeTurn = conv.messages.slice();
        const providerSessionId = body.forceNewSession ? null : (conv.providerSessions?.[providerId] || null);

        // Compute which prior messages this provider has NOT yet seen in its native session.
        // - Switching to a new provider: syncedUpTo = 0 -> receives full prior conversation + recent captured images.
        // - Switching back to a previously used provider: syncedUpTo = its last synced index -> receives only the intermediate turns.
        // - Continuing with the same provider: syncedUpTo === historyBeforeTurn.length -> missingHistory = [] (pure native resume).
        conv.providerSyncIndex = conv.providerSyncIndex || {};
        let syncedUpTo = 0;
        if (providerSessionId) {
          if (typeof conv.providerSyncIndex[providerId] === "number") {
            syncedUpTo = Math.max(0, Math.min(historyBeforeTurn.length, conv.providerSyncIndex[providerId]));
          } else {
            // Backward compatibility for conversations saved before providerSyncIndex existed.
            const lastAssistant = [...historyBeforeTurn].reverse().find((m) => m.role === "assistant");
            syncedUpTo = lastAssistant?.provider === providerId ? historyBeforeTurn.length : 0;
          }
        }
        const missingHistory = historyBeforeTurn.slice(syncedUpTo);
        const historyImages = collectUnseenHistoryImages(missingHistory, store, 3);

        const systemPrompt = String(body.systemPrompt || config.systemPrompt || DEFAULT_SYSTEM_PROMPT);

        const renderedPromptForHistory = buildUserPrompt({
          prompt: body.prompt,
          attachments: savedAttachments,
          documentContext: body.documentContext || {},
          isFollowUp: historyBeforeTurn.length > 0,
          includeImageFilePaths: false
        });

        // Start SSE stream immediately.
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no"
        });

        const abortController = new AbortController();
        activeRequests.set(requestId, abortController);
        req.on("close", () => {
          if (!res.writableEnded) {
            abortController.abort();
          }
        });

        const turnId = `turn_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
        const startedAt = Date.now();

        writeSse(res, "meta", {
          requestId,
          turnId,
          conversationId: conv.id,
          provider: providerId,
          model: body.model || "",
          effort: body.effort || ""
        });

        try {
          const result = await provider.ask({
            prompt: body.prompt || "",
            attachments: savedAttachments,
            historyImages,
            missingHistory,
            documentContext: body.documentContext || {},
            systemPrompt,
            model: body.model,
            effort: body.effort,
            sessionId: providerSessionId,
            historyMessages: historyBeforeTurn,
            signal: abortController.signal,
            onEvent: (ev) => {
              if (ev.type === "delta") {
                writeSse(res, "delta", { delta: ev.delta });
              } else if (ev.type === "thinking") {
                writeSse(res, "thinking", { delta: ev.delta });
              } else if (ev.type === "status") {
                writeSse(res, "status", { message: ev.message });
              }
            }
          });

          const durationMs = Date.now() - startedAt;

          // Persist turn to conversation history (without raw base64 bloat — store capture fileName/filePath!).
          const userMsg = {
            id: `${turnId}_u`,
            role: "user",
            createdAt: startedAt,
            prompt: String(body.prompt || "").trim(),
            renderedPrompt: renderedPromptForHistory,
            pageNumber: body.documentContext?.pageNumber || savedAttachments[0]?.pageNumber || null,
            attachments: savedAttachments.map(({ base64: _drop, ...meta }) => meta)
          };

          const assistantMsg = {
            id: `${turnId}_a`,
            role: "assistant",
            createdAt: Date.now(),
            provider: providerId,
            model: result.resolvedModel || body.model || "",
            effort: body.effort || "",
            text: result.text || "",
            thinking: result.thinking || "",
            usage: result.usage || null,
            durationMs
          };

          if (conv.messages.length === 0) {
            conv.title = summarizeConversationTitle(body.prompt, savedAttachments, body.documentContext);
          }
          conv.provider = providerId;
          conv.model = assistantMsg.model;
          conv.effort = body.effort || conv.effort || "";
          conv.providerSessions = conv.providerSessions || {};
          conv.providerSyncIndex = conv.providerSyncIndex || {};
          if (result.providerSessionId) {
            conv.providerSessions[providerId] = result.providerSessionId;
          }
          conv.messages.push(userMsg, assistantMsg);
          conv.providerSyncIndex[providerId] = conv.messages.length;
          store.saveConversation(conv);
          store.pruneOldCaptures();

          writeSse(res, "done", {
            requestId,
            turnId,
            conversationId: conv.id,
            provider: providerId,
            model: assistantMsg.model,
            text: assistantMsg.text,
            thinking: assistantMsg.thinking,
            usage: assistantMsg.usage,
            durationMs,
            userMessage: userMsg,
            assistantMessage: assistantMsg,
            conversation: {
              id: conv.id,
              title: conv.title,
              updatedAt: conv.updatedAt,
              messageCount: conv.messages.length
            }
          });
        } catch (err) {
          writeSse(res, "error", {
            requestId,
            code: err.code || "PROVIDER_ERROR",
            message: err.message || String(err)
          });
        } finally {
          activeRequests.delete(requestId);
          if (!res.writableEnded) {
            res.end();
          }
        }
        return;
      }

      sendJson(res, 404, { ok: false, error: `Route introuvable : ${req.method} ${pathname}` });
    } catch (err) {
      const status = err.status || 500;
      sendJson(res, status, { ok: false, error: err.message || String(err) });
    }
  });

  const abortAll = () => {
    for (const controller of activeRequests.values()) {
      try { controller.abort(); } catch {}
    }
    activeRequests.clear();
  };

  return {
    server,
    dirs,
    token,
    store,
    registry,
    getConfig: () => config,
    abortAll,
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(effectivePort, host, () => {
          server.removeListener("error", reject);
          const addr = server.address();
          resolve({ host, port: typeof addr === "object" && addr ? addr.port : effectivePort });
        });
      });
    },
    close() {
      abortAll();
      return new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

// Run directly when executed as `node daemon/server.mjs`
const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const portArg = process.argv.find((a) => a.startsWith("--port="));
  const port = portArg ? Number(portArg.slice("--port=".length)) : undefined;
  const instance = createBridgeServer({ port });

  instance.listen().then(({ host, port: boundPort }) => {
    console.log(`[zotero-ai] Démon actif sur http://${host}:${boundPort} (pid=${process.pid})`);
  }).catch((err) => {
    if (err.code === "EADDRINUSE") {
      console.error(`[zotero-ai] Le port ${port || DEFAULT_PORT} est déjà utilisé (le démon tourne peut-être déjà).`);
      process.exit(0);
    }
    console.error(`[zotero-ai] Échec du démarrage : ${err.message}`);
    process.exit(1);
  });

  const shutdown = async () => {
    await instance.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
