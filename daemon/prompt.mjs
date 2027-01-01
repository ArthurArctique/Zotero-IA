const MAX_PAGE_TEXT_CHARS = 14000;
const MAX_ZONE_TEXT_CHARS = 8000;
const MAX_HISTORY_CHARS = 36000;
const MAX_HISTORY_MESSAGES = 16;

const PROVIDER_DISPLAY = {
  claude: "Claude",
  antigravity: "Antigravity",
  codex: "Codex",
  strata: "Mistral Strata"
};

function trimText(value, limit) {
  const s = String(value || "").trim();
  if (!s) return "";
  if (s.length <= limit) return s;
  return `${s.slice(0, limit)}\n[… tronqué à ${limit} caractères]`;
}

/**
 * Formats unseen conversation turns (e.g. after switching AI providers mid-thread)
 * so the newly selected model has full context of previous questions, zones, and answers.
 */
export function formatConversationHistory(messages = [], { includeImageFilePaths = false } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return "";

  const sliced = messages.length > MAX_HISTORY_MESSAGES
    ? messages.slice(-MAX_HISTORY_MESSAGES)
    : messages;

  const blocks = [];
  let totalChars = 0;

  for (const msg of sliced) {
    if (!msg) continue;
    const lines = [];

    if (msg.role === "user") {
      const pageTag = msg.pageNumber ? ` (page ${msg.pageNumber})` : "";
      lines.push(`**Utilisateur${pageTag} :**`);
      if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
        msg.attachments.forEach((att, idx) => {
          const label = att.label || `Zone ${idx + 1}`;
          const p = att.pageNumber ? ` (page ${att.pageNumber})` : "";
          if (att.filePath && includeImageFilePaths) {
            lines.push(`- [${label}${p}] Image capturée : ${att.filePath}`);
          } else if (att.filePath) {
            lines.push(`- [${label}${p}] Image capturée jointe`);
          }
          const zt = trimText(att.text, 2500);
          if (zt) {
            lines.push(`  Extrait texte : """${zt}"""`);
          }
        });
      }
      if (msg.prompt) {
        lines.push(String(msg.prompt).trim());
      }
    } else if (msg.role === "assistant" && msg.text) {
      const provName = PROVIDER_DISPLAY[msg.provider] || msg.provider || "IA";
      const modelSuffix = msg.model ? ` · ${msg.model}` : "";
      lines.push(`**Assistant (${provName}${modelSuffix}) :**`);
      lines.push(trimText(msg.text, 8000));
    }

    const block = lines.join("\n").trim();
    if (!block) continue;
    if (totalChars + block.length > MAX_HISTORY_CHARS && blocks.length > 0) {
      blocks.push("[… échanges plus anciens tronqués pour limiter la taille du contexte]");
      break;
    }
    blocks.push(block);
    totalChars += block.length;
  }

  return blocks.join("\n\n");
}

/**
 * Builds the user turn text that accompanies any attached zone images.
 * Keeps metadata concise and avoids repeating full PDF metadata when resuming a session.
 * When switching providers mid-conversation, injects unseen prior turns via `missingHistory`.
 */
export function buildUserPrompt({
  prompt,
  attachments = [],
  documentContext = {},
  isFollowUp = false,
  missingHistory = [],
  includeImageFilePaths = false
}) {
  const sections = [];

  if (!isFollowUp && documentContext && (documentContext.title || documentContext.fileName)) {
    const metaLines = [];
    if (documentContext.title) metaLines.push(`- Document : ${documentContext.title}`);
    if (documentContext.authors) metaLines.push(`- Auteurs : ${documentContext.authors}`);
    if (documentContext.year) metaLines.push(`- Année : ${documentContext.year}`);
    if (documentContext.fileName) metaLines.push(`- Fichier : ${documentContext.fileName}`);
    if (documentContext.pageNumber) {
      const pageDesc = documentContext.pageLabel && String(documentContext.pageLabel) !== String(documentContext.pageNumber)
        ? `page ${documentContext.pageNumber} (étiquette « ${documentContext.pageLabel} »)`
        : `page ${documentContext.pageNumber}`;
      const total = documentContext.pageCount ? ` / ${documentContext.pageCount}` : "";
      metaLines.push(`- Page courante : ${pageDesc}${total}`);
    }
    if (metaLines.length) {
      sections.push(`## Contexte du PDF Zotero\n${metaLines.join("\n")}`);
    }
  } else if (isFollowUp && documentContext?.pageNumber) {
    sections.push(`[Page courante du PDF : page ${documentContext.pageNumber}]`);
  }

  if (Array.isArray(missingHistory) && missingHistory.length > 0) {
    const formattedHistory = formatConversationHistory(missingHistory, { includeImageFilePaths });
    if (formattedHistory) {
      const heading = isFollowUp
        ? "## Échanges intermédiaires de la discussion (réalisés avec un autre modèle)"
        : "## Historique précédent de cette discussion";
      sections.push(
        `${heading}\nPrends en compte ces échanges précédents pour assurer la continuité de la conversation :\n\n${formattedHistory}`
      );
    }
  }

  if (attachments.length > 0) {
    const attLines = [];
    attachments.forEach((att, idx) => {
      const label = att.label || (att.kind === "page" ? "Page entière" : att.kind === "text" ? "Texte sélectionné" : `Zone ${idx + 1}`);
      const pageTag = att.pageNumber ? ` (page ${att.pageNumber})` : "";
      attLines.push(`### ${label}${pageTag}`);
      if (att.filePath && includeImageFilePaths) {
        attLines.push(`Image capturée à inspecter impérativement avec l'outil de lecture de fichier : ${att.filePath}`);
      } else if (att.filePath) {
        attLines.push(`Image capturée jointe (#${idx + 1}).`);
      }
      const zoneText = trimText(att.text, MAX_ZONE_TEXT_CHARS);
      if (zoneText) {
        attLines.push(`Texte extrait de la sélection :\n"""\n${zoneText}\n"""`);
      }
    });
    sections.push(attLines.join("\n"));
  }

  const pageText = trimText(documentContext?.fullPageText, MAX_PAGE_TEXT_CHARS);
  if (pageText) {
    const pageNum = documentContext.pageNumber ? ` (page ${documentContext.pageNumber})` : "";
    sections.push(`## Contexte textuel de la page${pageNum}\n"""\n${pageText}\n"""`);
  }

  const userQuestion = String(prompt || "").trim() || "Explique clairement cet extrait du PDF.";
  sections.push(`## Question de l'utilisateur\n${userQuestion}`);

  return sections.join("\n\n");
}
