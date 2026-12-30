const MAX_PAGE_TEXT_CHARS = 14000;
const MAX_ZONE_TEXT_CHARS = 8000;

function trimText(value, limit) {
  const s = String(value || "").trim();
  if (!s) return "";
  if (s.length <= limit) return s;
  return `${s.slice(0, limit)}\n[… tronqué à ${limit} caractères]`;
}

/**
 * Builds the user turn text that accompanies any attached zone images.
 * Keeps metadata concise and avoids repeating full PDF metadata when resuming a session.
 */
export function buildUserPrompt({
  prompt,
  attachments = [],
  documentContext = {},
  isFollowUp = false,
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
