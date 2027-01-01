import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SAFE_KEY_RE = /^[A-Za-z0-9_-]{1,80}$/;

function sanitizeKey(key) {
  const cleaned = String(key || "general").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
  return cleaned || "general";
}

export class ConversationStore {
  constructor({ conversationsDir, capturesDir }) {
    this.conversationsDir = conversationsDir;
    this.capturesDir = capturesDir;
    fs.mkdirSync(this.conversationsDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.capturesDir, { recursive: true, mode: 0o700 });
  }

  _itemFile(itemKey) {
    return path.join(this.conversationsDir, `${sanitizeKey(itemKey)}.json`);
  }

  _readItemConversations(itemKey) {
    const file = this._itemFile(itemKey);
    if (!fs.existsSync(file)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  _writeItemConversations(itemKey, list) {
    const file = this._itemFile(itemKey);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  listByItem(itemKey) {
    const items = this._readItemConversations(itemKey);
    return items
      .slice()
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  getConversation(itemKey, conversationId) {
    const items = this._readItemConversations(itemKey);
    return items.find((c) => c.id === conversationId) || null;
  }

  createOrGetConversation({ itemKey, conversationId, title, provider, model, effort, documentContext }) {
    const key = sanitizeKey(itemKey);
    const list = this._readItemConversations(key);

    if (conversationId) {
      const existing = list.find((c) => c.id === conversationId);
      if (existing) {
        return existing;
      }
    }

    const now = Date.now();
    const conv = {
      id: conversationId && SAFE_KEY_RE.test(conversationId)
        ? conversationId
        : `conv_${now.toString(36)}_${crypto.randomBytes(4).toString("hex")}`,
      itemKey: key,
      title: title || documentContext?.title || "Nouvelle discussion",
      provider: provider || "claude",
      model: model || "",
      effort: effort || "",
      providerSessions: {},
      providerSyncIndex: {},
      createdAt: now,
      updatedAt: now,
      documentTitle: documentContext?.title || "",
      messages: []
    };

    list.unshift(conv);
    // Keep at most 40 conversations per PDF to avoid unbounded disk growth.
    if (list.length > 40) {
      list.length = 40;
    }
    this._writeItemConversations(key, list);
    return conv;
  }

  saveConversation(conv) {
    const key = sanitizeKey(conv.itemKey);
    const list = this._readItemConversations(key);
    const idx = list.findIndex((c) => c.id === conv.id);
    conv.updatedAt = Date.now();
    if (idx >= 0) {
      list[idx] = conv;
    } else {
      list.unshift(conv);
    }
    this._writeItemConversations(key, list);
    return conv;
  }

  deleteConversation(itemKey, conversationId) {
    const key = sanitizeKey(itemKey);
    const list = this._readItemConversations(key);
    const next = list.filter((c) => c.id !== conversationId);
    if (next.length === list.length) return false;
    this._writeItemConversations(key, next);
    return true;
  }

  /**
   * Saves a base64 PNG/JPEG data URL to capturesDir and returns metadata including file path.
   */
  saveCaptureImage(dataUrl, { pageNumber = null, index = 0 } = {}) {
    const match = String(dataUrl || "").match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/);
    if (!match) {
      throw new Error("Format d'image invalide (PNG/JPEG base64 attendu).");
    }
    const mediaType = match[1];
    const base64 = match[2].replace(/\s+/g, "");
    const buffer = Buffer.from(base64, "base64");
    if (buffer.length === 0) {
      throw new Error("Image vide.");
    }
    if (buffer.length > 20 * 1024 * 1024) {
      throw new Error("Image trop volumineuse (> 20 Mo).");
    }

    const ext = mediaType === "image/jpeg" ? "jpg" : mediaType === "image/webp" ? "webp" : "png";
    const hash = crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 16);
    const pagePart = pageNumber ? `p${pageNumber}_` : "";
    const fileName = `capture_${pagePart}${index + 1}_${hash}.${ext}`;
    const filePath = path.join(this.capturesDir, fileName);

    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, buffer, { mode: 0o600 });
    }

    return {
      id: hash,
      fileName,
      filePath,
      mediaType,
      base64,
      bytes: buffer.length
    };
  }

  loadCaptureDataUrl(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const ext = path.extname(filePath).toLowerCase();
    const mime = ext === ".jpg" || ext === ".jpeg"
      ? "image/jpeg"
      : ext === ".webp"
        ? "image/webp"
        : "image/png";
    const b64 = fs.readFileSync(filePath).toString("base64");
    return `data:${mime};base64,${b64}`;
  }

  pruneOldCaptures({ maxFiles = 300, maxAgeDays = 30 } = {}) {
    try {
      const entries = fs.readdirSync(this.capturesDir)
        .map((name) => {
          const full = path.join(this.capturesDir, name);
          const stat = fs.statSync(full);
          return { name, full, mtimeMs: stat.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      const cutoff = Date.now() - maxAgeDays * 86400 * 1000;
      entries.forEach((entry, idx) => {
        if (idx >= maxFiles || entry.mtimeMs < cutoff) {
          try {
            fs.unlinkSync(entry.full);
          } catch {
            // Ignore cleanup failure.
          }
        }
      });
    } catch {
      // Ignore cleanup errors.
    }
  }
}
