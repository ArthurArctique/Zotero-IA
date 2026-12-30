/* Zotero AI — Point d'entrée principal de l'extension Zotero 7–10 */
"use strict";

var { setTimeout, clearTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
globalThis.setTimeout = setTimeout;
globalThis.clearTimeout = clearTimeout;

var ZoteroAIPlugin = {
  PLUGIN_ID: "zotero-ai@arthur.local",
  rootURI: null,
  bridge: null,
  captureController: null,
  panels: new Map(), // ChromeWindow -> AIPanelController
  keyHandlers: new Map(), // ChromeWindow -> listener
  notifierID: null,
  windowListener: null,
  prefPaneID: null,

  loadModules(rootURI) {
    const scripts = [
      "content/bridgeClient.js",
      "content/markdown.js",
      "content/areaCapture.js",
      "content/aiPanel.js"
    ];
    for (const rel of scripts) {
      Services.scriptloader.loadSubScript(rootURI + rel, globalThis);
    }
  },

  getActiveReaderForWindow(win) {
    if (!win) return null;
    // Standalone reader window (`chrome://zotero/content/reader.xhtml`)
    if (win.location?.href?.includes("reader.xhtml")) {
      const readers = Zotero.Reader._readers || [];
      const matched = readers.find((r) => r._window === win);
      return matched || null;
    }
    // Main Zotero window (`zoteroPane.xhtml`)
    try {
      const tabID = win.Zotero_Tabs?.selectedID;
      if (tabID) {
        return Zotero.Reader.getByTabID(tabID) || null;
      }
    } catch {}
    return null;
  },

  getPanelForReader(reader) {
    const win = reader?._window || Zotero.getMainWindow();
    if (!win) return null;
    if (!this.panels.has(win)) {
      this.attachToWindow(win);
    }
    return this.panels.get(win) || null;
  },

  attachToWindow(win) {
    if (!win || this.panels.has(win)) return;
    const href = win.location?.href || "";
    if (!href.includes("zoteroPane.xhtml") && !href.includes("reader.xhtml")) {
      return;
    }

    const panel = new ZoteroAIPanel.AIPanelController({
      win,
      bridge: this.bridge,
      captureController: this.captureController,
      getActiveReader: () => this.getActiveReaderForWindow(win),
      rootURI: this.rootURI
    });
    panel.mount();
    this.panels.set(win, panel);

    // Keyboard shortcuts:
    // - Alt+Shift+A : Capture a PDF zone for AI
    // - Alt+Shift+I : Toggle AI side panel
    const onKeyDown = (e) => {
      if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return;
      const key = String(e.key || "").toLowerCase();
      if (key === "a") {
        e.preventDefault();
        e.stopPropagation();
        panel.triggerAreaCapture();
      } else if (key === "i") {
        e.preventDefault();
        e.stopPropagation();
        panel.toggle();
      }
    };
    win.addEventListener("keydown", onKeyDown, true);
    this.keyHandlers.set(win, onKeyDown);
  },

  detachFromWindow(win) {
    if (!win) return;
    const keyHandler = this.keyHandlers.get(win);
    if (keyHandler) {
      try { win.removeEventListener("keydown", keyHandler, true); } catch {}
      this.keyHandlers.delete(win);
    }
    const panel = this.panels.get(win);
    if (panel) {
      try { panel.unmount(); } catch {}
      this.panels.delete(win);
    }
  },

  refreshAllPanels() {
    for (const panel of this.panels.values()) {
      panel.refreshProviders(true);
    }
  },

  async readAnnotationImageDataUrl(annotationItem) {
    try {
      const cachePath = Zotero.Annotations.getCacheImagePath(annotationItem);
      if (cachePath && (await IOUtils.exists(cachePath))) {
        const bytes = await IOUtils.read(cachePath);
        let binary = "";
        const chunkSize = 0x8000;
        for (let i = 0; i < bytes.length; i += chunkSize) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
        }
        const b64 = btoa(binary);
        return `data:image/png;base64,${b64}`;
      }
    } catch (err) {
      Zotero.debug(`[zotero-ai] Impossible de lire l'image d'annotation : ${err}`);
    }
    return null;
  },

  ensureReaderInlineStyles(doc) {
    if (doc.getElementById("zotero-ai-reader-ui-style")) return;
    const style = doc.createElement("style");
    style.id = "zotero-ai-reader-ui-style";
    style.textContent = `
      .zai-toolbar-group {
        display: inline-flex;
        align-items: center;
        gap: 2px;
      }
      .zai-toolbar-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        border: none;
        border-radius: 5px;
        background: transparent;
        color: inherit;
        cursor: pointer;
        padding: 4px;
      }
      .zai-toolbar-btn:hover {
        background: rgba(79, 70, 229, 0.14);
        color: #4f46e5;
      }
      .zai-popup-row {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 4px;
        padding-top: 6px;
        margin-top: 4px;
        border-top: 1px solid rgba(128, 128, 128, 0.22);
      }
      .zai-popup-btn {
        border: 1px solid rgba(79, 70, 229, 0.35);
        background: rgba(79, 70, 229, 0.1);
        color: #4f46e5;
        border-radius: 5px;
        padding: 3px 8px;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
      }
      .zai-popup-btn:hover {
        background: #4f46e5;
        color: #ffffff;
      }
      @media (prefers-color-scheme: dark) {
        .zai-popup-btn {
          color: #a5b4fc;
          border-color: rgba(165, 180, 252, 0.35);
          background: rgba(129, 140, 248, 0.16);
        }
      }
    `;
    (doc.head || doc.documentElement).appendChild(style);
  },

  createToolbarIconSvg(doc, kind) {
    const SVG_NS = "http://www.w3.org/2000/svg";
    const svg = doc.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 20 20");
    svg.setAttribute("width", "18");
    svg.setAttribute("height", "18");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.6");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");

    const addPath = (d, filled = false) => {
      const p = doc.createElementNS(SVG_NS, "path");
      p.setAttribute("d", d);
      if (filled) {
        p.setAttribute("fill", "currentColor");
        p.setAttribute("stroke", "none");
      }
      svg.appendChild(p);
    };

    if (kind === "capture") {
      addPath("M3 6.5V4.5A1.5 1.5 0 0 1 4.5 3h2");
      addPath("M13.5 3h2A1.5 1.5 0 0 1 17 4.5v2");
      addPath("M17 13.5v2a1.5 1.5 0 0 1-1.5 1.5h-2");
      addPath("M6.5 17h-2A1.5 1.5 0 0 1 3 15.5v-2");
      addPath("M10 6.2L11 9l2.8 1L11 11l-1 2.8L9 11l-2.8-1L9 9l1-2.8Z", true);
    } else {
      addPath("M4.5 4h11A1.5 1.5 0 0 1 17 5.5v7A1.5 1.5 0 0 1 15.5 14H9l-3.5 3v-3h-1A1.5 1.5 0 0 1 3 12.5v-7A1.5 1.5 0 0 1 4.5 4Z");
      addPath("M10 6.6l.75 2.05L12.8 9.4l-2.05.75L10 12.2l-.75-2.05L7.2 9.4l2.05-.75L10 6.6Z", true);
    }
    return svg;
  },

  registerReaderListeners() {
    // 1. Toolbar buttons inside every PDF Reader tab / window
    Zotero.Reader.registerEventListener(
      "renderToolbar",
      (event) => {
        const { reader, doc, append } = event;
        if (!reader || reader.type !== "pdf") return;
        this.ensureReaderInlineStyles(doc);

        const group = doc.createElement("div");
        group.className = "zai-toolbar-group";

        const captureBtn = doc.createElement("button");
        captureBtn.type = "button";
        captureBtn.className = "toolbar-button zai-toolbar-btn";
        captureBtn.title = "Zotero AI : Capturer une zone du PDF (Alt+Maj+A)";
        captureBtn.appendChild(this.createToolbarIconSvg(doc, "capture"));
        captureBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const panel = this.getPanelForReader(reader);
          if (panel) panel.triggerAreaCapture();
        });

        const panelBtn = doc.createElement("button");
        panelBtn.type = "button";
        panelBtn.className = "toolbar-button zai-toolbar-btn";
        panelBtn.title = "Zotero AI : Ouvrir / fermer le panneau IA (Alt+Maj+I)";
        panelBtn.appendChild(this.createToolbarIconSvg(doc, "chat"));
        panelBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const panel = this.getPanelForReader(reader);
          if (panel) panel.toggle();
        });

        group.append(captureBtn, panelBtn);
        append(group);
      },
      this.PLUGIN_ID
    );

    // 2. Text selection popup inside PDF reader
    Zotero.Reader.registerEventListener(
      "renderTextSelectionPopup",
      (event) => {
        const { reader, doc, params, append } = event;
        const selectedText = String(params?.annotation?.text || "").trim();
        if (!selectedText) return;

        this.ensureReaderInlineStyles(doc);
        const pageNumber =
          typeof params?.annotation?.position?.pageIndex === "number"
            ? params.annotation.position.pageIndex + 1
            : ZoteroAIAreaCapture.getCurrentPageInfo(reader).pageNumber;

        const row = doc.createElement("div");
        row.className = "zai-popup-row";

        const sendSelection = (autoPrompt = null) => {
          const panel = this.getPanelForReader(reader);
          if (!panel) return;
          panel.addAttachment(
            {
              kind: "text",
              label: `Texte p.${pageNumber || "?"}`,
              pageNumber,
              text: selectedText
            },
            { autoOpen: true, autoPrompt }
          );
        };

        const askBtn = doc.createElement("button");
        askBtn.type = "button";
        askBtn.className = "zai-popup-btn";
        askBtn.textContent = "✦ Demander à l'IA";
        askBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          sendSelection(null);
        });

        const explainBtn = doc.createElement("button");
        explainBtn.type = "button";
        explainBtn.className = "zai-popup-btn";
        explainBtn.textContent = "Expliquer";
        explainBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          sendSelection("Explique clairement ce passage du PDF.");
        });

        const translateBtn = doc.createElement("button");
        translateBtn.type = "button";
        translateBtn.className = "zai-popup-btn";
        translateBtn.textContent = "Traduire";
        translateBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          sendSelection("Traduis ce passage en français clair et précis.");
        });

        row.append(askBtn, explainBtn, translateBtn);
        append(row);
      },
      this.PLUGIN_ID
    );

    // 3. Context menu on any existing annotation (including native Zotero Area/Image annotations!)
    Zotero.Reader.registerEventListener(
      "createAnnotationContextMenu",
      (event) => {
        const { reader, params, append } = event;
        const ids = params?.ids || [];
        if (!ids.length) return;

        append({
          label: "✦ Demander à Zotero AI…",
          onCommand: async () => {
            const panel = this.getPanelForReader(reader);
            if (!panel) return;

            const attachmentItem = reader?.itemID ? Zotero.Items.get(reader.itemID) : null;
            const libraryID = attachmentItem?.libraryID || Zotero.Libraries.userLibraryID;

            for (const key of ids) {
              const annItem = Zotero.Items.getByLibraryAndKey(libraryID, key);
              if (!annItem) continue;

              let pos = null;
              try { pos = JSON.parse(annItem.annotationPosition || "{}"); } catch {}
              const pageNumber = typeof pos?.pageIndex === "number" ? pos.pageIndex + 1 : null;
              const isImage = annItem.annotationType === "image" || annItem.annotationType === "ink";
              const imageDataUrl = isImage ? await this.readAnnotationImageDataUrl(annItem) : null;

              panel.addAttachment(
                {
                  kind: imageDataUrl ? "area" : "text",
                  label: imageDataUrl ? `Annotation zone p.${pageNumber || "?"}` : `Annotation p.${pageNumber || "?"}`,
                  pageNumber,
                  imageDataUrl,
                  text: [annItem.annotationText, annItem.annotationComment].filter(Boolean).join("\n\n")
                },
                { autoOpen: true }
              );
            }
          }
        });
      },
      this.PLUGIN_ID
    );

    // 4. Context menu anywhere on the PDF view
    Zotero.Reader.registerEventListener(
      "createViewContextMenu",
      (event) => {
        const { reader, append } = event;
        if (!reader || reader.type !== "pdf") return;
        append(
          {
            label: "✂ Capturer une zone pour Zotero AI",
            onCommand: () => {
              const panel = this.getPanelForReader(reader);
              if (panel) panel.triggerAreaCapture();
            }
          },
          {
            label: "✦ Interroger Zotero AI sur cette page",
            onCommand: () => {
              const panel = this.getPanelForReader(reader);
              if (panel) panel.attachCurrentPage();
            }
          }
        );
      },
      this.PLUGIN_ID
    );
  },

  registerWindowWatcher() {
    const self = this;
    this.windowListener = {
      onOpenWindow(xulWin) {
        const domWin = xulWin.docShell.domWindow;
        const onLoad = () => {
          domWin.removeEventListener("load", onLoad, false);
          if (domWin.location?.href?.includes("reader.xhtml")) {
            self.attachToWindow(domWin);
          }
        };
        domWin.addEventListener("load", onLoad, false);
      },
      onCloseWindow(xulWin) {
        try {
          const domWin = xulWin.docShell.domWindow;
          self.detachFromWindow(domWin);
        } catch {}
      },
      onWindowTitleChange() {}
    };
    Services.wm.addListener(this.windowListener);

    // Attach to any already-open standalone reader windows.
    for (const win of Services.wm.getEnumerator(null)) {
      if (win.location?.href?.includes("reader.xhtml")) {
        this.attachToWindow(win);
      }
    }
  },

  registerTabObserver() {
    this.notifierID = Zotero.Notifier.registerObserver(
      {
        notify: (event, type) => {
          if (type === "tab" && (event === "select" || event === "load" || event === "close")) {
            for (const panel of this.panels.values()) {
              if (panel.isOpen) {
                panel.syncWithActiveReader();
              }
            }
          }
        }
      },
      ["tab"],
      "zotero-ai"
    );
  },

  async startup({ rootURI }) {
    this.rootURI = rootURI;
    this.loadModules(rootURI);

    this.bridge = new ZoteroAIBridgeClient.BridgeClient();
    this.captureController = new ZoteroAIAreaCapture.CaptureController();

    Zotero.ZoteroAI = this;

    // Register Zotero preferences pane
    try {
      this.prefPaneID = await Zotero.PreferencePanes.register({
        pluginID: this.PLUGIN_ID,
        id: "zotero-ai-prefpane",
        label: "Zotero AI",
        src: rootURI + "content/preferences.xhtml",
        scripts: [rootURI + "content/preferences.js"],
        stylesheets: [rootURI + "content/preferences.css"],
        image: rootURI + "icons/icon.svg"
      });
    } catch (err) {
      Zotero.debug(`[zotero-ai] Impossible d'enregistrer le panneau de préférences : ${err}`);
    }

    this.registerReaderListeners();
    this.registerWindowWatcher();
    this.registerTabObserver();

    // Attach to already-open main window(s)
    for (const win of Zotero.getMainWindows()) {
      this.attachToWindow(win);
    }

    // Warm up daemon silently in the background if configured.
    this.bridge.ensureDaemonRunning().catch((err) => {
      Zotero.debug(`[zotero-ai] Démon non démarré au lancement : ${err.message}`);
    });

    Zotero.debug("[zotero-ai] Extension v1.0.0 active");
  },

  async shutdown() {
    this.captureController?.cancel();

    if (this.notifierID) {
      try { Zotero.Notifier.unregisterObserver(this.notifierID); } catch {}
      this.notifierID = null;
    }

    if (this.windowListener) {
      try { Services.wm.removeListener(this.windowListener); } catch {}
      this.windowListener = null;
    }

    for (const win of Array.from(this.panels.keys())) {
      this.detachFromWindow(win);
    }

    if (this.prefPaneID) {
      try { Zotero.PreferencePanes.unregister(this.prefPaneID); } catch {}
      this.prefPaneID = null;
    }

    if (this.bridge) {
      await this.bridge.stopSpawnedDaemon();
    }

    try { delete Zotero.ZoteroAI; } catch {}
    Zotero.debug("[zotero-ai] Extension arrêtée proprement");
  }
};

function install() {}
function uninstall() {}

async function startup({ id, version, rootURI }, _reason) {
  await Zotero.initializationPromise;
  await ZoteroAIPlugin.startup({ id, version, rootURI });
}

function onMainWindowLoad({ window }) {
  ZoteroAIPlugin.attachToWindow(window);
}

function onMainWindowUnload({ window }) {
  ZoteroAIPlugin.detachFromWindow(window);
}

async function shutdown() {
  await ZoteroAIPlugin.shutdown();
}
