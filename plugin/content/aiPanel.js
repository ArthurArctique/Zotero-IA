/* Zotero AI — Panneau latéral IA intégré aux fenêtres Zotero (onglets + lecteurs détachés) */
"use strict";

var ZoteroAIPanel = (function () {
  const XHTML_NS = "http://www.w3.org/1999/xhtml";

  const QUICK_PROMPTS = [
    { label: "Expliquer", prompt: "Explique clairement cet extrait du PDF et les concepts clés qu'il contient." },
    { label: "Traduire (FR)", prompt: "Traduis fidèlement cet extrait en français scientifique clair, en conservant les termes techniques importants." },
    { label: "Résumer", prompt: "Résume en points clés essentiels ce qu'il faut retenir de cet extrait." },
    { label: "Formule / Schéma", prompt: "Décrypte étape par étape cette formule, ce schéma ou ce graphique (variables, unités, axes, interprétation)." },
    { label: "Critiquer", prompt: "Analyse de manière critique cet extrait : hypothèses implicites, limites et points à vérifier." }
  ];

  const PROVIDER_LABELS = {
    claude: "Claude",
    antigravity: "Antigravity",
    codex: "Codex",
    strata: "Mistral Strata"
  };

  function h(doc, tag, className, text) {
    const node = doc.createElementNS(XHTML_NS, tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function copyToClipboard(text) {
    try {
      const helper = Components.classes["@mozilla.org/widget/clipboardhelper;1"]
        .getService(Components.interfaces.nsIClipboardHelper);
      helper.copyString(String(text || ""));
      return true;
    } catch {
      return false;
    }
  }

  function formatDuration(ms) {
    if (!ms || ms < 0) return "";
    if (ms < 1000) return `${ms} ms`;
    return `${(ms / 1000).toFixed(1)} s`;
  }

  class AIPanelController {
    constructor({ win, bridge, captureController, getActiveReader, rootURI }) {
      this.win = win;
      this.doc = win.document;
      this.bridge = bridge;
      this.captureController = captureController;
      this.getActiveReader = getActiveReader;
      this.rootURI = rootURI;

      this.isOpen = false;
      this.providers = [];
      this.selectedProvider = "claude";
      this.selectedModel = "";
      this.selectedEffort = "";

      this.currentItemKey = null;
      this.currentMeta = null;
      this.conversations = [];
      this.activeConversation = null;

      this.pendingAttachments = [];
      this.includePageText = false;
      this.isStreaming = false;
      this.activeAbortController = null;
      this.activeRequestId = null;

      this._captureCache = new Map();
      this._mounted = false;
      this._splitter = null;
      this._pane = null;
      this._lightbox = null;
    }

    mount() {
      if (this._mounted) return;
      const doc = this.doc;

      // Inject stylesheet into this chrome window.
      if (!doc.getElementById("zotero-ai-stylesheet")) {
        const link = doc.createElementNS(XHTML_NS, "link");
        link.id = "zotero-ai-stylesheet";
        link.setAttribute("rel", "stylesheet");
        link.setAttribute("href", `${this.rootURI}content/styles.css`);
        (doc.head || doc.documentElement).appendChild(link);
      }

      // Main Zotero window: dock next to #zotero-context-pane.
      // Standalone reader window: dock next to #zotero-reader.
      const contextPane = doc.getElementById("zotero-context-pane");
      const standaloneReader = doc.getElementById("zotero-reader");
      const anchor = contextPane || standaloneReader;
      if (!anchor || !anchor.parentNode) {
        Zotero.debug("[zotero-ai] Impossible de trouver un point d'ancrage dans la fenêtre.");
        return;
      }

      const splitter = doc.createXULElement("splitter");
      splitter.id = "zotero-ai-splitter";
      splitter.className = "zotero-ai-splitter";
      splitter.setAttribute("hidden", "true");
      splitter.setAttribute("resizebefore", "closest");
      splitter.setAttribute("resizeafter", "closest");
      splitter.setAttribute("collapse", "after");
      splitter.setAttribute("orient", "horizontal");

      const pane = doc.createXULElement("vbox");
      pane.id = "zotero-ai-pane";
      pane.className = "zotero-ai-pane";
      pane.setAttribute("hidden", "true");
      const savedWidth = this._readPrefInt("extensions.zotero-ai.panelWidth", 420);
      pane.style.width = `${Math.max(310, Math.min(760, savedWidth))}px`;

      const root = this._buildDom();
      pane.appendChild(root);

      const parent = anchor.parentNode;
      if (anchor.nextSibling) {
        parent.insertBefore(splitter, anchor.nextSibling);
        parent.insertBefore(pane, splitter.nextSibling);
      } else {
        parent.appendChild(splitter);
        parent.appendChild(pane);
      }

      splitter.addEventListener("command", () => {
        const w = Math.round(pane.getBoundingClientRect().width);
        if (w >= 300) {
          try { Zotero.Prefs.set("extensions.zotero-ai.panelWidth", w, true); } catch {}
        }
      });

      this._splitter = splitter;
      this._pane = pane;
      this._mounted = true;
    }

    unmount() {
      this.abortStreaming();
      if (this._lightbox) {
        this._lightbox.remove();
        this._lightbox = null;
      }
      if (this._splitter) {
        this._splitter.remove();
        this._splitter = null;
      }
      if (this._pane) {
        this._pane.remove();
        this._pane = null;
      }
      const styleLink = this.doc.getElementById("zotero-ai-stylesheet");
      if (styleLink) styleLink.remove();
      this._mounted = false;
    }

    _readPrefInt(key, fallback) {
      try {
        const v = Number(Zotero.Prefs.get(key, true));
        return Number.isFinite(v) && v > 0 ? v : fallback;
      } catch {
        return fallback;
      }
    }

    _buildDom() {
      const doc = this.doc;
      const root = h(doc, "div", "zai-root");

      // 1. Top header
      const header = h(doc, "div", "zai-header");
      const titleWrap = h(doc, "div", "zai-title-wrap");
      const brand = h(doc, "div", "zai-brand");
      const logo = h(doc, "span", "zai-brand-dot");
      const brandTitle = h(doc, "span", "zai-brand-name", "Zotero AI");
      brand.append(logo, brandTitle);
      this._docBadge = h(doc, "div", "zai-doc-badge", "Aucun PDF ouvert");
      titleWrap.append(brand, this._docBadge);

      const headerActions = h(doc, "div", "zai-header-actions");
      const newChatBtn = h(doc, "button", "zai-icon-btn", "+");
      newChatBtn.type = "button";
      newChatBtn.title = "Nouvelle discussion";
      newChatBtn.addEventListener("click", () => this.startNewConversation());

      const refreshBtn = h(doc, "button", "zai-icon-btn", "↻");
      refreshBtn.type = "button";
      refreshBtn.title = "Actualiser l'état des fournisseurs IA";
      refreshBtn.addEventListener("click", () => this.refreshProviders(true));

      const prefsBtn = h(doc, "button", "zai-icon-btn", "⚙");
      prefsBtn.type = "button";
      prefsBtn.title = "Préférences Zotero AI";
      prefsBtn.addEventListener("click", () => this.openPreferences());

      const closeBtn = h(doc, "button", "zai-icon-btn", "✕");
      closeBtn.type = "button";
      closeBtn.title = "Fermer le panneau IA";
      closeBtn.addEventListener("click", () => this.close());

      headerActions.append(newChatBtn, refreshBtn, prefsBtn, closeBtn);
      header.append(titleWrap, headerActions);

      // 2. Provider selector pills
      this._providerBar = h(doc, "div", "zai-provider-bar");

      // 3. Model, Effort & History bar
      const controlsBar = h(doc, "div", "zai-controls-bar");
      this._modelSelect = h(doc, "select", "zai-select zai-select-model");
      this._modelSelect.title = "Modèle";
      this._modelSelect.addEventListener("change", () => {
        this.selectedModel = this._modelSelect.value;
        this._syncEffortControlState();
      });

      this._effortSelect = h(doc, "select", "zai-select zai-select-effort");
      this._effortSelect.title = "Niveau de réflexion";
      this._effortSelect.addEventListener("change", () => {
        this.selectedEffort = this._effortSelect.value;
      });

      this._historySelect = h(doc, "select", "zai-select zai-select-history");
      this._historySelect.title = "Historique des discussions de ce PDF";
      this._historySelect.addEventListener("change", () => {
        const val = this._historySelect.value;
        if (!val) {
          this.startNewConversation();
        } else {
          const found = this.conversations.find((c) => c.id === val);
          if (found) {
            this.activeConversation = found;
            this._renderMessages();
          }
        }
      });

      const deleteConvBtn = h(doc, "button", "zai-icon-btn zai-icon-btn-sm", "🗑");
      deleteConvBtn.type = "button";
      deleteConvBtn.title = "Supprimer cette discussion";
      deleteConvBtn.addEventListener("click", () => this.deleteCurrentConversation());

      controlsBar.append(this._modelSelect, this._effortSelect);

      const historyRow = h(doc, "div", "zai-history-row");
      historyRow.append(this._historySelect, deleteConvBtn);

      // 4. Status notice banner (daemon offline / provider auth hint / errors)
      this._noticeBar = h(doc, "div", "zai-notice zai-hidden");

      // 5. Messages scroll container
      this._messagesEl = h(doc, "div", "zai-messages");

      // 6. Composer area
      const composer = h(doc, "div", "zai-composer");

      // Capture / Context action row
      const captureRow = h(doc, "div", "zai-capture-row");
      const snipBtn = h(doc, "button", "zai-chip-action zai-chip-primary", "✂ Capturer une zone");
      snipBtn.type = "button";
      snipBtn.title = "Tracer un rectangle sur le PDF (Alt+Maj+A)";
      snipBtn.addEventListener("click", () => this.triggerAreaCapture());

      const pageBtn = h(doc, "button", "zai-chip-action", "📄 Page entière");
      pageBtn.type = "button";
      pageBtn.title = "Joindre la page PDF courante en image + texte";
      pageBtn.addEventListener("click", () => this.attachCurrentPage());

      const pageTextLabel = h(doc, "label", "zai-toggle-label");
      this._pageTextCheckbox = h(doc, "input", "zai-toggle-checkbox");
      this._pageTextCheckbox.type = "checkbox";
      this._pageTextCheckbox.addEventListener("change", () => {
        this.includePageText = this._pageTextCheckbox.checked;
      });
      pageTextLabel.append(this._pageTextCheckbox, doc.createTextNode("+ texte page"));

      captureRow.append(snipBtn, pageBtn, pageTextLabel);

      // Pending attachments tray
      this._attachmentsTray = h(doc, "div", "zai-attachments-tray zai-hidden");

      // Quick prompt chips
      this._quickChips = h(doc, "div", "zai-quick-chips");
      for (const item of QUICK_PROMPTS) {
        const chip = h(doc, "button", "zai-quick-chip", item.label);
        chip.type = "button";
        chip.addEventListener("click", () => {
          this._textarea.value = item.prompt;
          this.sendMessage();
        });
        this._quickChips.appendChild(chip);
      }

      // Prompt box
      const inputWrap = h(doc, "div", "zai-input-wrap");
      this._textarea = h(doc, "textarea", "zai-textarea");
      this._textarea.setAttribute("rows", "2");
      this._textarea.setAttribute("placeholder", "Pose une question sur la zone capturée ou le PDF… (Entrée pour envoyer)");
      this._textarea.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          if (!this.isStreaming) {
            this.sendMessage();
          }
        }
      });
      this._textarea.addEventListener("input", () => this._autoResizeTextarea());

      const sendCol = h(doc, "div", "zai-send-col");
      this._sendBtn = h(doc, "button", "zai-send-btn", "Envoyer");
      this._sendBtn.type = "button";
      this._sendBtn.addEventListener("click", () => {
        if (this.isStreaming) {
          this.abortStreaming();
        } else {
          this.sendMessage();
        }
      });
      sendCol.appendChild(this._sendBtn);

      inputWrap.append(this._textarea, sendCol);
      composer.append(captureRow, this._attachmentsTray, this._quickChips, inputWrap);

      root.append(header, this._providerBar, controlsBar, historyRow, this._noticeBar, this._messagesEl, composer);
      return root;
    }

    _autoResizeTextarea() {
      const ta = this._textarea;
      if (!ta) return;
      ta.style.height = "auto";
      ta.style.height = `${Math.min(160, Math.max(44, ta.scrollHeight))}px`;
    }

    showNotice(text, level = "info") {
      if (!this._noticeBar) return;
      if (!text) {
        this._noticeBar.className = "zai-notice zai-hidden";
        this._noticeBar.textContent = "";
        return;
      }
      this._noticeBar.className = `zai-notice zai-notice-${level}`;
      this._noticeBar.textContent = text;
    }

    openPreferences() {
      try {
        this.win.ZoteroPane.openPreferences("zotero-ai-prefpane");
      } catch {
        try {
          const mainWin = Zotero.getMainWindow();
          mainWin?.ZoteroPane?.openPreferences("zotero-ai-prefpane");
        } catch {}
      }
    }

    async open({ focusInput = true } = {}) {
      if (!this._mounted) this.mount();
      if (!this._pane) return;

      this.isOpen = true;
      this._splitter.removeAttribute("hidden");
      this._pane.removeAttribute("hidden");

      await this.syncWithActiveReader();
      if (!this.providers.length) {
        await this.refreshProviders(false);
      }

      if (focusInput && this._textarea) {
        setTimeout(() => {
          try { this._textarea.focus(); } catch {}
        }, 40);
      }
    }

    close() {
      if (!this._pane) return;
      this.isOpen = false;
      this._splitter.setAttribute("hidden", "true");
      this._pane.setAttribute("hidden", "true");
    }

    async toggle() {
      if (this.isOpen) {
        this.close();
      } else {
        await this.open();
      }
    }

    async syncWithActiveReader() {
      const reader = this.getActiveReader();
      const meta = reader ? ZoteroAIAreaCapture.extractDocumentMetadata(reader) : null;
      this.currentMeta = meta;

      if (meta && meta.title) {
        const pageStr = meta.pageNumber ? ` · p.${meta.pageNumber}` : "";
        this._docBadge.textContent = `${meta.title}${pageStr}`;
        this._docBadge.title = meta.title;
      } else {
        this._docBadge.textContent = "Aucun PDF ouvert";
        this._docBadge.title = "";
      }

      const nextKey = meta?.itemKey || "general";
      if (nextKey !== this.currentItemKey) {
        this.currentItemKey = nextKey;
        await this.loadConversationsForCurrentItem();
      }
    }

    async refreshProviders(forceRefresh = false) {
      try {
        const res = await this.bridge.getProviders(forceRefresh);
        this.providers = res.providers || [];
        if (!this.providers.some((p) => p.id === this.selectedProvider)) {
          this.selectedProvider = res.defaultProvider || "claude";
        }
        this._renderProviders();
        this._updateModelAndEffortSelectors();
        this._updateProviderHint();
      } catch (err) {
        this.showNotice(err.message || "Démon Zotero AI injoignable.", "error");
        this._renderFallbackProviders();
      }
    }

    _renderFallbackProviders() {
      this.providers = ["claude", "antigravity", "codex", "strata"].map((id) => ({
        id,
        label: PROVIDER_LABELS[id],
        ready: false,
        status: "offline",
        message: "Démon local hors ligne",
        models: [{ id: "", label: "Par défaut" }],
        efforts: ["low", "medium", "high"]
      }));
      this._renderProviders();
      this._updateModelAndEffortSelectors();
    }

    _renderProviders() {
      const doc = this.doc;
      this._providerBar.replaceChildren();

      for (const p of this.providers) {
        const btn = h(doc, "button", `zai-provider-pill${p.id === this.selectedProvider ? " active" : ""}`);
        btn.type = "button";
        btn.title = `${p.label} — ${p.message || p.status}`;

        const dot = h(doc, "span", `zai-status-dot zai-status-${p.status || "offline"}`);
        const label = h(doc, "span", null, p.id === "strata" ? "Strata" : p.label);
        btn.append(dot, label);

        btn.addEventListener("click", () => {
          this.selectedProvider = p.id;
          this.selectedModel = p.defaultModel || "";
          this.selectedEffort = p.defaultEffort || "";
          this._renderProviders();
          this._updateModelAndEffortSelectors();
          this._updateProviderHint();
        });
        this._providerBar.appendChild(btn);
      }
    }

    _updateProviderHint() {
      const current = this.providers.find((p) => p.id === this.selectedProvider);
      if (!current) {
        this.showNotice("");
        return;
      }
      if (current.status === "ready") {
        this.showNotice("");
      } else if (current.status === "standby") {
        this.showNotice(`${current.label} : ${current.message}`, "info");
      } else {
        this.showNotice(`${current.label} : ${current.message}`, "warn");
      }
    }

    _updateModelAndEffortSelectors() {
      const doc = this.doc;
      const current = this.providers.find((p) => p.id === this.selectedProvider);
      const models = current?.models || [{ id: "", label: "Par défaut" }];
      const efforts = current?.efforts || ["low", "medium", "high"];

      this._modelSelect.replaceChildren();
      for (const m of models) {
        const opt = h(doc, "option", null, m.label || m.id || "Par défaut");
        opt.value = m.id;
        this._modelSelect.appendChild(opt);
      }

      if (models.some((m) => m.id === this.selectedModel)) {
        this._modelSelect.value = this.selectedModel;
      } else {
        this.selectedModel = current?.defaultModel ?? models[0]?.id ?? "";
        this._modelSelect.value = this.selectedModel;
      }

      this._effortSelect.replaceChildren();
      for (const eff of efforts) {
        const opt = h(doc, "option", null, `Réflexion : ${eff}`);
        opt.value = eff;
        this._effortSelect.appendChild(opt);
      }

      if (efforts.includes(this.selectedEffort)) {
        this._effortSelect.value = this.selectedEffort;
      } else {
        this.selectedEffort = current?.defaultEffort || efforts[0] || "";
        this._effortSelect.value = this.selectedEffort;
      }
      this._syncEffortControlState();
    }

    _syncEffortControlState() {
      if (!this._effortSelect) return;
      const modelEncodesEffort =
        this.selectedProvider === "antigravity" &&
        /-(?:none|low|medium|high|xhigh|max)$/i.test(String(this.selectedModel || ""));
      this._effortSelect.disabled = modelEncodesEffort;
      this._effortSelect.title = modelEncodesEffort
        ? "Le niveau de réflexion est déjà inclus dans le modèle Antigravity choisi"
        : "Niveau de réflexion";
    }

    async loadConversationsForCurrentItem() {
      try {
        const res = await this.bridge.listConversations(this.currentItemKey || "general");
        this.conversations = res.conversations || [];
        this.activeConversation = this.conversations[0] || null;
      } catch {
        this.conversations = [];
        this.activeConversation = null;
      }
      this._renderHistorySelect();
      this._renderMessages();
    }

    _renderHistorySelect() {
      const doc = this.doc;
      this._historySelect.replaceChildren();
      const newOpt = h(doc, "option", null, "＋ Nouvelle discussion");
      newOpt.value = "";
      this._historySelect.appendChild(newOpt);

      for (const conv of this.conversations) {
        const count = conv.messages?.length ? Math.floor(conv.messages.length / 2) : 0;
        const label = `${conv.title || "Discussion"} (${count} Q&R)`;
        const opt = h(doc, "option", null, label);
        opt.value = conv.id;
        this._historySelect.appendChild(opt);
      }

      this._historySelect.value = this.activeConversation?.id || "";
    }

    startNewConversation() {
      this.activeConversation = null;
      this._historySelect.value = "";
      this._renderMessages();
      if (this._textarea) this._textarea.focus();
    }

    async deleteCurrentConversation() {
      if (!this.activeConversation) return;
      const targetId = this.activeConversation.id;
      try {
        await this.bridge.deleteConversation(this.currentItemKey || "general", targetId);
        this.conversations = this.conversations.filter((c) => c.id !== targetId);
        this.activeConversation = this.conversations[0] || null;
        this._renderHistorySelect();
        this._renderMessages();
      } catch (err) {
        this.showNotice(err.message || "Erreur lors de la suppression.", "error");
      }
    }

    addAttachment(att, { autoOpen = true, autoPrompt = null } = {}) {
      if (!att) return;
      this.pendingAttachments.push(att);
      this._renderAttachmentsTray();
      if (autoOpen) {
        this.open({ focusInput: !autoPrompt }).then(() => {
          if (autoPrompt) {
            this._textarea.value = autoPrompt;
            this.sendMessage();
          }
        });
      }
    }

    _renderAttachmentsTray() {
      const doc = this.doc;
      this._attachmentsTray.replaceChildren();

      if (!this.pendingAttachments.length) {
        this._attachmentsTray.className = "zai-attachments-tray zai-hidden";
        return;
      }
      this._attachmentsTray.className = "zai-attachments-tray";

      this.pendingAttachments.forEach((att, idx) => {
        const card = h(doc, "div", "zai-att-card");

        if (att.imageDataUrl) {
          const img = h(doc, "img", "zai-att-thumb");
          img.src = att.imageDataUrl;
          img.alt = att.label || "Capture";
          img.title = "Cliquer pour agrandir";
          img.addEventListener("click", () => this.openLightbox(att.imageDataUrl, att.label));
          card.appendChild(img);
        } else {
          const textIcon = h(doc, "div", "zai-att-text-icon", "¶");
          card.appendChild(textIcon);
        }

        const meta = h(doc, "div", "zai-att-meta");
        const title = h(doc, "div", "zai-att-title", att.label || (att.kind === "text" ? "Texte sélectionné" : `Zone ${idx + 1}`));
        const subParts = [];
        if (att.pageNumber) subParts.push(`p.${att.pageNumber}`);
        if (att.width && att.height) subParts.push(`${att.width}×${att.height}`);
        if (att.text) subParts.push(`${att.text.length} car.`);
        const sub = h(doc, "div", "zai-att-sub", subParts.join(" · "));
        meta.append(title, sub);

        const removeBtn = h(doc, "button", "zai-att-remove", "×");
        removeBtn.type = "button";
        removeBtn.title = "Retirer cette pièce jointe";
        removeBtn.addEventListener("click", () => {
          this.pendingAttachments.splice(idx, 1);
          this._renderAttachmentsTray();
        });

        card.append(meta, removeBtn);
        this._attachmentsTray.appendChild(card);
      });
    }

    triggerAreaCapture() {
      const reader = this.getActiveReader();
      if (!reader) {
        this.showNotice("Ouvre d'abord un PDF dans Zotero pour capturer une zone.", "warn");
        return;
      }
      this.captureController.start(reader, {
        onCaptured: (capture) => {
          this.addAttachment(capture, { autoOpen: true });
        },
        onCancel: () => {},
        onError: (err) => {
          this.showNotice(err.message || "Erreur de capture.", "error");
        }
      });
    }

    async attachCurrentPage() {
      const reader = this.getActiveReader();
      if (!reader) {
        this.showNotice("Ouvre d'abord un PDF dans Zotero.", "warn");
        return;
      }
      try {
        this.showNotice("Capture de la page courante…", "info");
        const capture = await ZoteroAIAreaCapture.captureCurrentPage(reader);
        this.showNotice("");
        this.addAttachment(capture, { autoOpen: true });
      } catch (err) {
        this.showNotice(err.message || "Impossible de capturer la page.", "error");
      }
    }

    jumpToPage(pageNumber) {
      if (!pageNumber) return;
      const reader = this.getActiveReader();
      if (!reader) return;
      try {
        reader.navigate({ pageIndex: Math.max(0, Number(pageNumber) - 1) });
      } catch {}
    }

    openLightbox(src, caption = "") {
      if (this._lightbox) this._lightbox.remove();
      const doc = this.doc;
      const overlay = h(doc, "div", "zai-lightbox");
      const inner = h(doc, "div", "zai-lightbox-inner");
      const img = h(doc, "img", "zai-lightbox-img");
      img.src = src;
      const footer = h(doc, "div", "zai-lightbox-footer");
      footer.appendChild(h(doc, "span", null, caption || "Capture PDF"));
      const closeBtn = h(doc, "button", "zai-chip-action", "Fermer");
      closeBtn.type = "button";
      closeBtn.addEventListener("click", () => {
        overlay.remove();
        this._lightbox = null;
      });
      footer.appendChild(closeBtn);
      inner.append(img, footer);
      overlay.appendChild(inner);
      overlay.addEventListener("click", (e) => {
        if (e.target === overlay) {
          overlay.remove();
          this._lightbox = null;
        }
      });
      doc.documentElement.appendChild(overlay);
      this._lightbox = overlay;
    }

    _renderMessages() {
      const doc = this.doc;
      this._messagesEl.replaceChildren();

      const messages = this.activeConversation?.messages || [];
      if (!messages.length) {
        const empty = h(doc, "div", "zai-empty");
        empty.appendChild(h(doc, "div", "zai-empty-title", "Interroge tes PDF directement dans Zotero"));
        empty.appendChild(
          h(
            doc,
            "p",
            "zai-empty-desc",
            "Clique sur « Capturer une zone » (Alt+Maj+A) ou sélectionne du texte dans le PDF, puis pose ta question à Claude, Antigravity, Codex ou Mistral Strata."
          )
        );
        this._messagesEl.appendChild(empty);
        return;
      }

      for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];
        const prevUserMsg = msg.role === "assistant" && i > 0 ? messages[i - 1] : null;
        this._messagesEl.appendChild(this._createMessageNode(msg, prevUserMsg));
      }

      this._scrollToBottom();
    }

    _createMessageNode(msg, pairedUserMsg = null) {
      const doc = this.doc;
      const isUser = msg.role === "user";
      const wrap = h(doc, "div", `zai-msg zai-msg-${isUser ? "user" : "assistant"}`);

      // Header row
      const metaRow = h(doc, "div", "zai-msg-meta");
      if (isUser) {
        metaRow.appendChild(h(doc, "span", "zai-msg-author", "Toi"));
        if (msg.pageNumber) {
          const pageBtn = h(doc, "button", "zai-page-pill", `p.${msg.pageNumber}`);
          pageBtn.type = "button";
          pageBtn.title = `Aller à la page ${msg.pageNumber}`;
          pageBtn.addEventListener("click", () => this.jumpToPage(msg.pageNumber));
          metaRow.appendChild(pageBtn);
        }
      } else {
        const provLabel = PROVIDER_LABELS[msg.provider] || msg.provider || "IA";
        const modelText = msg.model ? ` · ${msg.model}` : "";
        metaRow.appendChild(h(doc, "span", "zai-msg-author", `${provLabel}${modelText}`));
        if (msg.durationMs) {
          metaRow.appendChild(h(doc, "span", "zai-msg-stat", formatDuration(msg.durationMs)));
        }
      }
      wrap.appendChild(metaRow);

      // User attachments thumbnails
      if (isUser && Array.isArray(msg.attachments) && msg.attachments.length > 0) {
        const attRow = h(doc, "div", "zai-msg-atts");
        for (const att of msg.attachments) {
          const chip = h(doc, "div", "zai-msg-att-chip");
          if (att.imageDataUrl || att.fileName) {
            const img = h(doc, "img", "zai-msg-att-img");
            img.alt = att.label || "Capture";
            if (att.imageDataUrl) {
              img.src = att.imageDataUrl;
              img.addEventListener("click", () => this.openLightbox(att.imageDataUrl, att.label));
            } else if (att.fileName) {
              this._loadCaptureThumb(att.fileName, img, att.label);
            }
            chip.appendChild(img);
          }
          const info = h(doc, "div", "zai-msg-att-info");
          info.appendChild(h(doc, "span", null, att.label || "Extrait"));
          if (att.pageNumber) {
            const pJump = h(doc, "button", "zai-page-pill", `p.${att.pageNumber}`);
            pJump.type = "button";
            pJump.addEventListener("click", () => this.jumpToPage(att.pageNumber));
            info.appendChild(pJump);
          }
          chip.appendChild(info);
          attRow.appendChild(chip);
        }
        wrap.appendChild(attRow);
      }

      // Thinking block (assistant)
      if (!isUser && msg.thinking) {
        const details = h(doc, "details", "zai-thinking");
        details.appendChild(h(doc, "summary", null, "Réflexion"));
        details.appendChild(h(doc, "pre", "zai-thinking-body", msg.thinking));
        wrap.appendChild(details);
      }

      // Body content
      const body = h(doc, "div", "zai-msg-body");
      if (isUser) {
        body.appendChild(h(doc, "p", "zai-md-p", msg.prompt || ""));
      } else {
        body.appendChild(
          ZoteroAIMarkdown.renderToFragment(doc, msg.text || "", {
            onCopyCode: (code, btn) => {
              if (copyToClipboard(code)) {
                btn.textContent = "Copié !";
                setTimeout(() => { btn.textContent = "Copier"; }, 1400);
              }
            }
          })
        );
      }
      wrap.appendChild(body);

      // Assistant actions bar
      if (!isUser && msg.text) {
        const actions = h(doc, "div", "zai-msg-actions");

        const copyBtn = h(doc, "button", "zai-msg-action-btn", "Copier");
        copyBtn.type = "button";
        copyBtn.addEventListener("click", () => {
          if (copyToClipboard(msg.text)) {
            copyBtn.textContent = "Copié !";
            setTimeout(() => { copyBtn.textContent = "Copier"; }, 1400);
          }
        });

        const noteBtn = h(doc, "button", "zai-msg-action-btn", "＋ Note Zotero");
        noteBtn.type = "button";
        noteBtn.title = "Créer une note enfant attachée à ce document dans Zotero";
        noteBtn.addEventListener("click", async () => {
          noteBtn.disabled = true;
          try {
            await this.saveAnswerAsZoteroNote(pairedUserMsg, msg);
            noteBtn.textContent = "Note créée ✓";
            setTimeout(() => {
              noteBtn.textContent = "＋ Note Zotero";
              noteBtn.disabled = false;
            }, 2200);
          } catch (err) {
            noteBtn.disabled = false;
            this.showNotice(err.message || "Impossible de créer la note Zotero.", "error");
          }
        });

        actions.append(copyBtn, noteBtn);

        // One-click compare with another AI provider
        if (pairedUserMsg) {
          const compareSel = h(doc, "select", "zai-compare-select");
          const placeholder = h(doc, "option", null, "Comparer avec…");
          placeholder.value = "";
          compareSel.appendChild(placeholder);
          for (const pid of ["claude", "antigravity", "codex", "strata"]) {
            if (pid === msg.provider) continue;
            const opt = h(doc, "option", null, PROVIDER_LABELS[pid]);
            opt.value = pid;
            compareSel.appendChild(opt);
          }
          compareSel.addEventListener("change", () => {
            const targetProvider = compareSel.value;
            compareSel.value = "";
            if (targetProvider) {
              this.retryWithProvider(pairedUserMsg, targetProvider);
            }
          });
          actions.appendChild(compareSel);
        }

        wrap.appendChild(actions);
      }

      return wrap;
    }

    async _loadCaptureThumb(fileName, imgEl, label) {
      if (this._captureCache.has(fileName)) {
        const cached = this._captureCache.get(fileName);
        imgEl.src = cached;
        imgEl.addEventListener("click", () => this.openLightbox(cached, label));
        return;
      }
      try {
        const dataUrl = await this.bridge.getCaptureDataUrl(fileName);
        this._captureCache.set(fileName, dataUrl);
        imgEl.src = dataUrl;
        imgEl.addEventListener("click", () => this.openLightbox(dataUrl, label));
      } catch {
        imgEl.style.display = "none";
      }
    }

    async saveAnswerAsZoteroNote(userMsg, assistantMsg) {
      const reader = this.getActiveReader();
      const meta = reader ? ZoteroAIAreaCapture.extractDocumentMetadata(reader) : this.currentMeta;
      const targetParentID = meta?.parentID || meta?.itemID;
      if (!targetParentID) {
        throw new Error("Aucun document Zotero actif auquel rattacher la note.");
      }

      const note = new Zotero.Item("note");
      note.libraryID = meta.libraryID || Zotero.Libraries.userLibraryID;
      note.parentID = targetParentID;

      const pageNumber = userMsg?.pageNumber || meta.pageNumber;
      const openPdfUrl = meta.itemKey && pageNumber
        ? `zotero://open-pdf/library/items/${meta.itemKey}?page=${pageNumber}`
        : "";
      const provLabel = PROVIDER_LABELS[assistantMsg.provider] || assistantMsg.provider || "IA";
      const modelTag = assistantMsg.model ? ` (${assistantMsg.model})` : "";

      const headerParts = [
        `<h2>Zotero AI — ${ZoteroAIMarkdown.escapeHtml(provLabel + modelTag)}</h2>`
      ];
      if (pageNumber) {
        const link = openPdfUrl
          ? `<a href="${openPdfUrl}">Ouvrir la page ${pageNumber} du PDF</a>`
          : `Page ${pageNumber}`;
        headerParts.push(`<p><strong>Source :</strong> ${link}</p>`);
      }
      if (userMsg?.prompt) {
        headerParts.push(`<p><strong>Question :</strong> ${ZoteroAIMarkdown.escapeHtml(userMsg.prompt)}</p>`);
      }
      headerParts.push("<hr/>");
      headerParts.push(ZoteroAIMarkdown.markdownToSafeNoteHtml(assistantMsg.text));

      note.setNote(`<div data-schema-version="9">${headerParts.join("\n")}</div>`);
      note.addTag("zotero-ai");
      await note.saveTx();
    }

    async retryWithProvider(userMsg, providerId) {
      this.selectedProvider = providerId;
      const prov = this.providers.find((p) => p.id === providerId);
      this.selectedModel = prov?.defaultModel || "";
      this.selectedEffort = prov?.defaultEffort || "";
      this._renderProviders();
      this._updateModelAndEffortSelectors();
      this._updateProviderHint();

      const clonedAtts = (userMsg.attachments || []).map((a) => ({ ...a }));
      await this.sendMessage({
        overridePrompt: userMsg.prompt,
        overrideAttachments: clonedAtts,
        forceNewSession: true
      });
    }

    abortStreaming() {
      if (this.activeAbortController) {
        try { this.activeAbortController.abort(); } catch {}
        this.activeAbortController = null;
      }
      if (this.activeRequestId) {
        this.bridge.abortRequest(this.activeRequestId);
        this.activeRequestId = null;
      }
    }

    _setStreamingState(active) {
      this.isStreaming = active;
      if (this._sendBtn) {
        this._sendBtn.textContent = active ? "Arrêter" : "Envoyer";
        this._sendBtn.className = active ? "zai-send-btn zai-send-stop" : "zai-send-btn";
      }
    }

    _scrollToBottom() {
      if (this._messagesEl) {
        this._messagesEl.scrollTop = this._messagesEl.scrollHeight;
      }
    }

    async sendMessage({ overridePrompt = null, overrideAttachments = null, forceNewSession = false } = {}) {
      if (this.isStreaming) return;

      const prompt = (overridePrompt !== null ? overridePrompt : this._textarea.value).trim();
      const attachments = overrideAttachments !== null ? overrideAttachments : this.pendingAttachments.slice();

      if (!prompt && !attachments.length) {
        return;
      }

      const effectivePrompt = prompt || "Explique clairement cet extrait du PDF.";

      if (overridePrompt === null) {
        this._textarea.value = "";
        this._autoResizeTextarea();
      }
      if (overrideAttachments === null) {
        this.pendingAttachments = [];
        this._renderAttachmentsTray();
      }

      await this.syncWithActiveReader();

      const reader = this.getActiveReader();
      const docContext = reader
        ? ZoteroAIAreaCapture.extractDocumentMetadata(reader)
        : (this.currentMeta || { itemKey: "general" });

      if (this.includePageText && reader) {
        try {
          docContext.fullPageText = await ZoteroAIAreaCapture.extractFullPageText(reader);
        } catch {}
      }

      // Clear empty state if present
      const emptyEl = this._messagesEl.querySelector(".zai-empty");
      if (emptyEl) emptyEl.remove();

      // Render optimistic user bubble immediately
      const optimisticUser = {
        role: "user",
        prompt: effectivePrompt,
        pageNumber: attachments[0]?.pageNumber || docContext.pageNumber || null,
        attachments
      };
      this._messagesEl.appendChild(this._createMessageNode(optimisticUser));

      // Render streaming assistant placeholder
      const doc = this.doc;
      const streamWrap = h(doc, "div", "zai-msg zai-msg-assistant zai-msg-streaming");
      const metaRow = h(doc, "div", "zai-msg-meta");
      const provLabel = PROVIDER_LABELS[this.selectedProvider] || this.selectedProvider;
      const authorSpan = h(doc, "span", "zai-msg-author", provLabel);
      const statusSpan = h(doc, "span", "zai-msg-status", "Préparation…");
      metaRow.append(authorSpan, statusSpan);

      const thinkDetails = h(doc, "details", "zai-thinking zai-hidden");
      thinkDetails.appendChild(h(doc, "summary", null, "Réflexion"));
      const thinkPre = h(doc, "pre", "zai-thinking-body", "");
      thinkDetails.appendChild(thinkPre);

      const bodyEl = h(doc, "div", "zai-msg-body");
      const liveTextNode = h(doc, "div", "zai-stream-raw", "");
      bodyEl.appendChild(liveTextNode);

      streamWrap.append(metaRow, thinkDetails, bodyEl);
      this._messagesEl.appendChild(streamWrap);
      this._scrollToBottom();

      this._setStreamingState(true);
      this.showNotice("");

      const ac = this.bridge.createAbortController();
      this.activeAbortController = ac;
      const requestId = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      this.activeRequestId = requestId;

      let accText = "";
      let accThinking = "";
      let renderTimer = null;

      const scheduleMarkdownRender = () => {
        if (renderTimer) return;
        renderTimer = setTimeout(() => {
          renderTimer = null;
          bodyEl.replaceChildren(
            ZoteroAIMarkdown.renderToFragment(doc, accText, {
              onCopyCode: (code, btn) => {
                if (copyToClipboard(code)) {
                  btn.textContent = "Copié !";
                  setTimeout(() => { btn.textContent = "Copier"; }, 1400);
                }
              }
            })
          );
          this._scrollToBottom();
        }, 70);
      };

      try {
        await this.bridge.askStream(
          {
            requestId,
            conversationId: this.activeConversation?.id || null,
            forceNewSession,
            provider: this.selectedProvider,
            model: this.selectedModel,
            effort: this.selectedEffort,
            prompt: effectivePrompt,
            attachments,
            documentContext: docContext
          },
          {
            signal: ac.signal,
            onEvent: (eventName, data) => {
              if (eventName === "status" && data.message) {
                statusSpan.textContent = data.message;
              } else if (eventName === "thinking" && data.delta) {
                accThinking += data.delta;
                thinkDetails.className = "zai-thinking";
                thinkPre.textContent = accThinking;
                statusSpan.textContent = "Réflexion…";
                this._scrollToBottom();
              } else if (eventName === "delta" && data.delta) {
                accText += data.delta;
                statusSpan.textContent = "Rédaction…";
                scheduleMarkdownRender();
              } else if (eventName === "done") {
                if (renderTimer) {
                  clearTimeout(renderTimer);
                  renderTimer = null;
                }
                const finalMsg = data.assistantMessage || {
                  role: "assistant",
                  provider: data.provider || this.selectedProvider,
                  model: data.model || this.selectedModel,
                  text: data.text || accText,
                  thinking: data.thinking || accThinking,
                  durationMs: data.durationMs
                };
                const finalUser = data.userMessage || optimisticUser;

                if (!this.activeConversation || this.activeConversation.id !== data.conversationId) {
                  this.activeConversation = {
                    id: data.conversationId,
                    itemKey: this.currentItemKey || "general",
                    title: data.conversation?.title || effectivePrompt.slice(0, 60),
                    updatedAt: Date.now(),
                    messages: []
                  };
                  this.conversations.unshift(this.activeConversation);
                }
                this.activeConversation.messages.push(finalUser, finalMsg);
                this._renderHistorySelect();

                // Replace streaming placeholder with final rich message node
                const finalNode = this._createMessageNode(finalMsg, finalUser);
                streamWrap.replaceWith(finalNode);
                this._scrollToBottom();
              } else if (eventName === "error") {
                if (renderTimer) {
                  clearTimeout(renderTimer);
                  renderTimer = null;
                }
                const errText = data.message || "Erreur inconnue du fournisseur IA.";
                streamWrap.className = "zai-msg zai-msg-error";
                statusSpan.textContent = "Erreur";
                bodyEl.replaceChildren(h(doc, "p", "zai-md-p", errText));
                this._scrollToBottom();
              }
            }
          }
        );
      } catch (err) {
        if (renderTimer) clearTimeout(renderTimer);
        const aborted = ac.signal.aborted || err?.name === "AbortError";
        streamWrap.className = aborted ? "zai-msg zai-msg-assistant" : "zai-msg zai-msg-error";
        statusSpan.textContent = aborted ? "Interrompu" : "Erreur";
        if (aborted && accText) {
          bodyEl.replaceChildren(ZoteroAIMarkdown.renderToFragment(doc, accText));
        } else {
          bodyEl.replaceChildren(
            h(doc, "p", "zai-md-p", aborted ? "Génération interrompue." : (err.message || String(err)))
          );
        }
        this._scrollToBottom();
      } finally {
        this._setStreamingState(false);
        this.activeAbortController = null;
        this.activeRequestId = null;
      }
    }
  }

  return { AIPanelController, PROVIDER_LABELS };
})();
