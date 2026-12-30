/* Zotero AI — Client HTTP & SSE authentifié vers le démon local (127.0.0.1) */
"use strict";

var ZoteroAIBridgeClient = (function () {
  const DEFAULT_PORT = 24819;

  function getHomePath() {
    return Services.dirsvc.get("Home", Components.interfaces.nsIFile).path;
  }

  function getPort() {
    try {
      const val = Zotero.Prefs.get("extensions.zotero-ai.port", true);
      if (val && Number(val) > 0) return Number(val);
    } catch {}
    return DEFAULT_PORT;
  }

  function getBaseUrl() {
    return `http://127.0.0.1:${getPort()}`;
  }

  async function readToken() {
    const tokenPath = PathUtils.join(getHomePath(), ".zotero-ai", "token");
    if (!(await IOUtils.exists(tokenPath))) {
      return null;
    }
    const raw = (await IOUtils.readUTF8(tokenPath)).trim();
    return raw.length >= 32 ? raw : null;
  }

  async function readDaemonConfigFile() {
    const infoPath = PathUtils.join(getHomePath(), ".zotero-ai", "daemon-launch.json");
    if (!(await IOUtils.exists(infoPath))) {
      return null;
    }
    try {
      return JSON.parse(await IOUtils.readUTF8(infoPath));
    } catch {
      return null;
    }
  }

  function getFetchHostWindow() {
    const mainWin = Zotero.getMainWindow();
    if (mainWin && typeof mainWin.fetch === "function" && typeof mainWin.AbortController === "function") {
      return mainWin;
    }
    for (const win of Services.wm.getEnumerator(null)) {
      if (win && typeof win.fetch === "function" && typeof win.AbortController === "function") {
        return win;
      }
    }
    return null;
  }

  function getFetchFn() {
    const win = getFetchHostWindow();
    if (win) return win.fetch.bind(win);
    if (typeof fetch === "function") return fetch;
    throw new Error("API fetch indisponible dans cette fenêtre Zotero.");
  }

  function createAbortController() {
    const win = getFetchHostWindow();
    if (win && win.AbortController) {
      return new win.AbortController();
    }
    if (typeof AbortController === "function") {
      return new AbortController();
    }
    return { signal: undefined, abort() {} };
  }

  class BridgeClient {
    constructor() {
      this._token = null;
      this._spawnedProcess = null;
      this._startingPromise = null;
    }

    get baseUrl() {
      return getBaseUrl();
    }

    async ensureToken(forceReload = false) {
      if (!forceReload && this._token) return this._token;
      this._token = await readToken();
      return this._token;
    }

    createAbortController() {
      return createAbortController();
    }

    async ping(timeoutMs = 1500) {
      const fetchFn = getFetchFn();
      const ac = createAbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const resp = await fetchFn(`${this.baseUrl}/health`, {
          method: "GET",
          signal: ac.signal
        });
        clearTimeout(timer);
        if (!resp.ok) return null;
        return await resp.json();
      } catch {
        clearTimeout(timer);
        return null;
      }
    }

    async ensureDaemonRunning() {
      const alive = await this.ping(1200);
      if (alive && alive.ok) {
        await this.ensureToken(true);
        return alive;
      }

      const autoStart = Zotero.Prefs.get("extensions.zotero-ai.autoStartDaemon", true);
      if (autoStart === false) {
        throw new Error(
          "Le démon Zotero AI n'est pas lancé sur " +
            this.baseUrl +
            ". Lance `npm run daemon` ou active le démarrage automatique dans les préférences."
        );
      }

      if (this._startingPromise) {
        return await this._startingPromise;
      }

      this._startingPromise = this._spawnDaemon().finally(() => {
        this._startingPromise = null;
      });
      return await this._startingPromise;
    }

    async _spawnDaemon() {
      const launchInfo = await readDaemonConfigFile();
      const prefNode = Zotero.Prefs.get("extensions.zotero-ai.nodePath", true) || "";
      const prefScript = Zotero.Prefs.get("extensions.zotero-ai.daemonScriptPath", true) || "";

      const nodeCandidates = [
        prefNode,
        launchInfo?.nodePath,
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "/usr/bin/node"
      ].filter(Boolean);

      let nodeBin = null;
      for (const candidate of nodeCandidates) {
        try {
          if (await IOUtils.exists(candidate)) {
            nodeBin = candidate;
            break;
          }
        } catch {}
      }

      const scriptPath = prefScript || launchInfo?.daemonScriptPath || "";
      if (!nodeBin || !scriptPath || !(await IOUtils.exists(scriptPath))) {
        throw new Error(
          "Démon Zotero AI injoignable et chemin Node/démon non configuré. " +
            "Exécute `node scripts/install.mjs` ou lance `npm run daemon` dans le dépôt zotero-ai."
        );
      }

      const { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
      const port = getPort();
      Zotero.debug(`[zotero-ai] Démarrage du démon : ${nodeBin} ${scriptPath} --port=${port}`);

      const proc = await Subprocess.call({
        command: nodeBin,
        arguments: [scriptPath, `--port=${port}`],
        stderr: "pipe",
        stdout: "pipe"
      });
      this._spawnedProcess = proc;

      // Poll /health for up to 5 seconds.
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const health = await this.ping(600);
        if (health && health.ok) {
          await this.ensureToken(true);
          return health;
        }
        await new Promise((r) => setTimeout(r, 200));
      }

      throw new Error("Le démon Zotero AI n'a pas répondu dans les 5 secondes après démarrage.");
    }

    async stopSpawnedDaemon() {
      if (!this._spawnedProcess) return;
      try {
        await this._spawnedProcess.kill(1000);
      } catch {}
      this._spawnedProcess = null;
    }

    async requestJson(method, pathAndQuery, body = undefined) {
      await this.ensureDaemonRunning();
      const token = await this.ensureToken();
      if (!token) {
        throw new Error("Jeton ~/.zotero-ai/token introuvable.");
      }

      const fetchFn = getFetchFn();
      const headers = {
        "X-Zotero-AI-Token": token
      };
      const init = { method, headers };
      if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }

      const resp = await fetchFn(`${this.baseUrl}${pathAndQuery}`, init);
      let data = null;
      try {
        data = await resp.json();
      } catch {
        throw new Error(`Réponse non-JSON du démon (HTTP ${resp.status}).`);
      }
      if (!resp.ok || data.ok === false) {
        throw new Error(data.error || `Erreur démon HTTP ${resp.status}`);
      }
      return data;
    }

    async getProviders(refresh = false) {
      return await this.requestJson("GET", `/providers${refresh ? "?refresh=1" : ""}`);
    }

    async getConfig() {
      return await this.requestJson("GET", "/config");
    }

    async updateConfig(patch) {
      return await this.requestJson("PUT", "/config", patch);
    }

    async listConversations(itemKey) {
      const q = encodeURIComponent(itemKey || "general");
      return await this.requestJson("GET", `/conversations?itemKey=${q}`);
    }

    async deleteConversation(itemKey, conversationId) {
      const q = encodeURIComponent(itemKey || "general");
      const id = encodeURIComponent(conversationId);
      return await this.requestJson("DELETE", `/conversations/${id}?itemKey=${q}`);
    }

    async getCaptureDataUrl(fileName) {
      const data = await this.requestJson("GET", `/captures/${encodeURIComponent(fileName)}`);
      return data.dataUrl;
    }

    async abortRequest(requestId) {
      if (!requestId) return;
      try {
        await this.requestJson("POST", `/abort/${encodeURIComponent(requestId)}`, {});
      } catch {}
    }

    /**
     * Streams a question to `/ask` and invokes `onEvent(eventName, payload)` for each SSE block.
     */
    async askStream(payload, { signal, onEvent }) {
      await this.ensureDaemonRunning();
      const token = await this.ensureToken();
      if (!token) {
        throw new Error("Jeton ~/.zotero-ai/token introuvable.");
      }

      const fetchFn = getFetchFn();
      const resp = await fetchFn(`${this.baseUrl}/ask`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          "X-Zotero-AI-Token": token
        },
        body: JSON.stringify(payload),
        signal
      });

      if (!resp.ok) {
        let msg = `Erreur démon HTTP ${resp.status}`;
        try {
          const errJson = await resp.json();
          if (errJson?.error) msg = errJson.error;
        } catch {}
        throw new Error(msg);
      }

      if (!resp.body) {
        throw new Error("Flux SSE indisponible dans la réponse.");
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";

      const emitBlock = (block) => {
        const lines = block.split(/\r?\n/);
        let eventName = "message";
        const dataLines = [];
        for (const line of lines) {
          if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        if (dataLines.length === 0) return;
        let parsed;
        try {
          parsed = JSON.parse(dataLines.join("\n"));
        } catch {
          parsed = { raw: dataLines.join("\n") };
        }
        onEvent(eventName, parsed);
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let idx;
        while ((idx = buffer.search(/\r?\n\r?\n/)) !== -1) {
          const block = buffer.slice(0, idx);
          const sepMatch = buffer.slice(idx).match(/^\r?\n\r?\n/);
          buffer = buffer.slice(idx + (sepMatch ? sepMatch[0].length : 2));
          if (block.trim()) emitBlock(block);
        }
      }

      if (buffer.trim()) {
        emitBlock(buffer);
      }
    }
  }

  return { BridgeClient, DEFAULT_PORT };
})();
