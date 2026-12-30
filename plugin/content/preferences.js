/* Zotero AI — Logique du panneau de préférences Zotero */
"use strict";

var ZoteroAIPrefs = (function () {
  const XHTML_NS = "http://www.w3.org/1999/xhtml";

  function $(id) {
    return document.getElementById(id);
  }

  function getBridge() {
    return Zotero.ZoteroAI?.bridge || null;
  }

  function setMsg(text, isError = false) {
    const el = $("zai-prefs-save-msg");
    if (!el) return;
    el.textContent = text;
    el.style.color = isError ? "#dc2626" : "#059669";
  }

  function renderStatuses(providers) {
    const box = $("zai-prefs-status-list");
    if (!box) return;
    box.replaceChildren();
    for (const p of providers || []) {
      const row = document.createElementNS(XHTML_NS, "div");
      row.className = "zai-prefs-status-row";
      const dot = document.createElementNS(XHTML_NS, "span");
      dot.className = `zai-prefs-dot zai-prefs-dot-${p.status || "offline"}`;
      const name = document.createElementNS(XHTML_NS, "strong");
      name.textContent = p.label;
      const msg = document.createElementNS(XHTML_NS, "span");
      msg.textContent = ` — ${p.message || p.status}`;
      row.append(dot, name, msg);
      box.appendChild(row);
    }
  }

  async function refreshStatus() {
    const bridge = getBridge();
    if (!bridge) {
      setMsg("Extension Zotero AI non initialisée.", true);
      return;
    }
    const box = $("zai-prefs-status-list");
    if (box) box.textContent = "Vérification en cours…";
    try {
      const res = await bridge.getProviders(true);
      renderStatuses(res.providers);
      setMsg("");
    } catch (err) {
      if (box) box.textContent = `Démon injoignable : ${err.message}`;
      setMsg("Démon local injoignable.", true);
    }
  }

  async function loadValues() {
    const port = Number(Zotero.Prefs.get("extensions.zotero-ai.port", true)) || 24819;
    const autoStart = Zotero.Prefs.get("extensions.zotero-ai.autoStartDaemon", true) !== false;
    const scale = Number(Zotero.Prefs.get("extensions.zotero-ai.captureScale", true)) || 2.5;

    $("zai-pref-port").value = String(port);
    $("zai-pref-autostart").checked = autoStart;
    $("zai-pref-scale").value = String(scale);

    const bridge = getBridge();
    if (!bridge) return;

    try {
      const cfgRes = await bridge.getConfig();
      const cfg = cfgRes.config || {};
      $("zai-pref-default-provider").value = cfg.defaultProvider || "claude";
      $("zai-pref-strata-mode").value = cfg.providers?.strata?.mode || "http";
      $("zai-pref-strata-url").value = cfg.providers?.strata?.baseUrl || "";
      $("zai-pref-strata-model").value = cfg.providers?.strata?.defaultModel || "mistral-5-nano";
      $("zai-pref-claude-bin").value = cfg.providers?.claude?.binary || "";
      $("zai-pref-agy-bin").value = cfg.providers?.antigravity?.binary || "";
      $("zai-pref-codex-bin").value = cfg.providers?.codex?.binary || "";
      $("zai-pref-system-prompt").value = cfg.systemPrompt || cfgRes.defaultSystemPrompt || "";
    } catch (err) {
      setMsg(`Impossible de lire la configuration du démon : ${err.message}`, true);
    }
  }

  async function saveValues() {
    const port = Math.max(1024, Math.min(65535, Number($("zai-pref-port").value) || 24819));
    const autoStart = Boolean($("zai-pref-autostart").checked);
    const scale = Math.max(1, Math.min(4, Number($("zai-pref-scale").value) || 2.5));

    Zotero.Prefs.set("extensions.zotero-ai.port", port, true);
    Zotero.Prefs.set("extensions.zotero-ai.autoStartDaemon", autoStart, true);
    Zotero.Prefs.set("extensions.zotero-ai.captureScale", String(scale), true);

    const bridge = getBridge();
    if (!bridge) {
      setMsg("Préférences Zotero enregistrées.");
      return;
    }

    try {
      const res = await bridge.updateConfig({
        port,
        defaultProvider: $("zai-pref-default-provider").value,
        systemPrompt: $("zai-pref-system-prompt").value,
        providers: {
          claude: { binary: $("zai-pref-claude-bin").value.trim() },
          antigravity: { binary: $("zai-pref-agy-bin").value.trim() },
          codex: { binary: $("zai-pref-codex-bin").value.trim() },
          strata: {
            mode: $("zai-pref-strata-mode").value,
            baseUrl: $("zai-pref-strata-url").value.trim(),
            defaultModel: $("zai-pref-strata-model").value.trim()
          }
        }
      });
      renderStatuses(res.providers);
      Zotero.ZoteroAI?.refreshAllPanels?.();
      setMsg("Configuration enregistrée et testée.");
    } catch (err) {
      setMsg(`Erreur : ${err.message}`, true);
    }
  }

  return {
    init() {
      $("zai-prefs-test-btn")?.addEventListener("click", () => refreshStatus());
      $("zai-prefs-save-btn")?.addEventListener("click", () => saveValues());
      loadValues();
      refreshStatus();
    }
  };
})();
