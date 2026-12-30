/* Zotero AI — Rendu Markdown + Code + Maths 100 % DOM (sans innerHTML) et export Note Zotero */
"use strict";

var ZoteroAIMarkdown = (function () {
  const XHTML_NS = "http://www.w3.org/1999/xhtml";

  function el(doc, tag, className, text) {
    const node = doc.createElementNS ? doc.createElementNS(XHTML_NS, tag) : doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function isSafeUrl(url) {
    return /^(https?:\/\/|zotero:\/\/|mailto:)/i.test(String(url || "").trim());
  }

  function appendInline(doc, parent, text) {
    const src = String(text || "");
    // Order matters: inline code, inline math $...$ / \(...\), links, bold, italic, strike.
    const tokenRe = /(`[^`\n]+`|\$(?!\s)([^$\n]+?)(?<!\s)\$|\\\((.+?)\\\)|\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|__([^_]+)__|~~([^~]+)~~|\*([^*\n]+)\*|_([^_\n]+)_)/g;
    let last = 0;
    let match;

    while ((match = tokenRe.exec(src)) !== null) {
      if (match.index > last) {
        parent.appendChild(doc.createTextNode(src.slice(last, match.index)));
      }
      const token = match[0];

      if (token.startsWith("`")) {
        parent.appendChild(el(doc, "code", "zai-inline-code", token.slice(1, -1)));
      } else if (match[2] !== undefined) {
        parent.appendChild(el(doc, "code", "zai-inline-math", match[2]));
      } else if (match[3] !== undefined) {
        parent.appendChild(el(doc, "code", "zai-inline-math", match[3]));
      } else if (match[4] !== undefined && match[5] !== undefined) {
        if (isSafeUrl(match[5])) {
          const a = el(doc, "a", "zai-link", match[4]);
          a.setAttribute("href", match[5]);
          a.setAttribute("target", "_blank");
          a.setAttribute("rel", "noopener noreferrer");
          parent.appendChild(a);
        } else {
          parent.appendChild(doc.createTextNode(match[4]));
        }
      } else if (match[6] !== undefined || match[7] !== undefined) {
        const strong = el(doc, "strong", null);
        appendInline(doc, strong, match[6] ?? match[7]);
        parent.appendChild(strong);
      } else if (match[8] !== undefined) {
        const del = el(doc, "del", null);
        appendInline(doc, del, match[8]);
        parent.appendChild(del);
      } else if (match[9] !== undefined || match[10] !== undefined) {
        const em = el(doc, "em", null);
        appendInline(doc, em, match[9] ?? match[10]);
        parent.appendChild(em);
      }

      last = tokenRe.lastIndex;
    }

    if (last < src.length) {
      parent.appendChild(doc.createTextNode(src.slice(last)));
    }
  }

  function isTableSeparator(line) {
    return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
  }

  function splitTableRow(line) {
    let trimmed = line.trim();
    if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
    if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
    return trimmed.split("|").map((c) => c.trim());
  }

  function parseBlocks(markdown) {
    const lines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
    const blocks = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      if (!line.trim()) {
        i++;
        continue;
      }

      // Fenced code block ```lang
      const fenceMatch = line.match(/^\s*```([^\s`]*)\s*$/);
      if (fenceMatch) {
        const lang = fenceMatch[1] || "";
        const codeLines = [];
        i++;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        blocks.push({ type: "code", lang, content: codeLines.join("\n") });
        continue;
      }

      // Display math block $$ ... $$ or \[ ... \]
      if (/^\s*(\$\$|\\\[)/.test(line)) {
        const isBracket = line.trim().startsWith("\\[");
        const closeRe = isBracket ? /\\\]\s*$/ : /\$\$\s*$/;
        const strippedOpen = line.replace(/^\s*(\$\$|\\\[)/, "");
        if (strippedOpen.trim() && closeRe.test(strippedOpen)) {
          blocks.push({
            type: "math",
            content: strippedOpen.replace(closeRe, "").trim()
          });
          i++;
          continue;
        }
        const mathLines = strippedOpen.trim() ? [strippedOpen] : [];
        i++;
        while (i < lines.length && !closeRe.test(lines[i])) {
          mathLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) {
          const tail = lines[i].replace(closeRe, "").trim();
          if (tail) mathLines.push(tail);
          i++;
        }
        blocks.push({ type: "math", content: mathLines.join("\n").trim() });
        continue;
      }

      // Horizontal rule
      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
        blocks.push({ type: "hr" });
        i++;
        continue;
      }

      // Heading # .. ####
      const headingMatch = line.match(/^\s*(#{1,4})\s+(.+?)\s*#*$/);
      if (headingMatch) {
        blocks.push({ type: "heading", level: headingMatch[1].length, text: headingMatch[2] });
        i++;
        continue;
      }

      // Markdown table
      if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        const headers = splitTableRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        blocks.push({ type: "table", headers, rows });
        continue;
      }

      // Blockquote
      if (/^\s*>\s?/.test(line)) {
        const quoteLines = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
          i++;
        }
        blocks.push({ type: "blockquote", content: quoteLines.join("\n") });
        continue;
      }

      // Unordered list
      if (/^\s*[-*+]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
          i++;
        }
        blocks.push({ type: "ul", items });
        continue;
      }

      // Ordered list
      if (/^\s*\d+[.)]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+[.)]\s+/, ""));
          i++;
        }
        blocks.push({ type: "ol", items });
        continue;
      }

      // Paragraph
      const paraLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^\s*```/.test(lines[i]) &&
        !/^\s*(#{1,4})\s+/.test(lines[i]) &&
        !/^\s*[-*+]\s+/.test(lines[i]) &&
        !/^\s*\d+[.)]\s+/.test(lines[i]) &&
        !/^\s*>\s?/.test(lines[i]) &&
        !/^\s*(\$\$|\\\[)/.test(lines[i]) &&
        !/^\s*([-*_])\1{2,}\s*$/.test(lines[i])
      ) {
        paraLines.push(lines[i]);
        i++;
      }
      if (paraLines.length) {
        blocks.push({ type: "paragraph", text: paraLines.join("\n") });
      }
    }

    return blocks;
  }

  function renderToFragment(doc, markdown, { onCopyCode } = {}) {
    const frag = doc.createDocumentFragment();
    const blocks = parseBlocks(markdown);

    for (const block of blocks) {
      if (block.type === "heading") {
        const tag = `h${Math.min(4, Math.max(1, block.level))}`;
        const h = el(doc, tag, `zai-md-h zai-md-h${block.level}`);
        appendInline(doc, h, block.text);
        frag.appendChild(h);
      } else if (block.type === "hr") {
        frag.appendChild(el(doc, "hr", "zai-md-hr"));
      } else if (block.type === "code") {
        const wrap = el(doc, "div", "zai-code-wrap");
        const bar = el(doc, "div", "zai-code-bar");
        bar.appendChild(el(doc, "span", "zai-code-lang", block.lang || "code"));
        const copyBtn = el(doc, "button", "zai-code-copy", "Copier");
        copyBtn.type = "button";
        copyBtn.addEventListener("click", () => {
          if (typeof onCopyCode === "function") {
            onCopyCode(block.content, copyBtn);
          }
        });
        bar.appendChild(copyBtn);
        wrap.appendChild(bar);
        const pre = el(doc, "pre", "zai-code-pre");
        pre.appendChild(el(doc, "code", null, block.content));
        wrap.appendChild(pre);
        frag.appendChild(wrap);
      } else if (block.type === "math") {
        const box = el(doc, "pre", "zai-math-block", block.content);
        frag.appendChild(box);
      } else if (block.type === "blockquote") {
        const bq = el(doc, "blockquote", "zai-md-quote");
        bq.appendChild(renderToFragment(doc, block.content, { onCopyCode }));
        frag.appendChild(bq);
      } else if (block.type === "ul" || block.type === "ol") {
        const list = el(doc, block.type, "zai-md-list");
        for (const item of block.items) {
          const li = el(doc, "li", null);
          appendInline(doc, li, item);
          list.appendChild(li);
        }
        frag.appendChild(list);
      } else if (block.type === "table") {
        const scroll = el(doc, "div", "zai-table-wrap");
        const table = el(doc, "table", "zai-md-table");
        const thead = el(doc, "thead", null);
        const headTr = el(doc, "tr", null);
        for (const h of block.headers) {
          const th = el(doc, "th", null);
          appendInline(doc, th, h);
          headTr.appendChild(th);
        }
        thead.appendChild(headTr);
        table.appendChild(thead);

        const tbody = el(doc, "tbody", null);
        for (const row of block.rows) {
          const tr = el(doc, "tr", null);
          for (let c = 0; c < block.headers.length; c++) {
            const td = el(doc, "td", null);
            appendInline(doc, td, row[c] || "");
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        scroll.appendChild(table);
        frag.appendChild(scroll);
      } else if (block.type === "paragraph") {
        const p = el(doc, "p", "zai-md-p");
        const subLines = block.text.split("\n");
        subLines.forEach((sub, idx) => {
          appendInline(doc, p, sub);
          if (idx < subLines.length - 1) {
            p.appendChild(el(doc, "br", null));
          }
        });
        frag.appendChild(p);
      }
    }

    return frag;
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function inlineToHtml(str) {
    let out = escapeHtml(str);
    out = out.replace(/`([^`\n]+)`/g, "<code>$1</code>");
    out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    out = out.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
    return out;
  }

  /**
   * Produces safe, clean HTML suitable for a Zotero child note (`item.setNote(html)`).
   */
  function markdownToSafeNoteHtml(markdown) {
    const blocks = parseBlocks(markdown);
    const parts = [];
    for (const block of blocks) {
      if (block.type === "heading") {
        const lvl = Math.min(4, Math.max(2, block.level + 1));
        parts.push(`<h${lvl}>${inlineToHtml(block.text)}</h${lvl}>`);
      } else if (block.type === "hr") {
        parts.push("<hr/>");
      } else if (block.type === "code") {
        parts.push(`<pre><code>${escapeHtml(block.content)}</code></pre>`);
      } else if (block.type === "math") {
        parts.push(`<pre>${escapeHtml(block.content)}</pre>`);
      } else if (block.type === "blockquote") {
        parts.push(`<blockquote>${markdownToSafeNoteHtml(block.content)}</blockquote>`);
      } else if (block.type === "ul" || block.type === "ol") {
        const lis = block.items.map((it) => `<li>${inlineToHtml(it)}</li>`).join("");
        parts.push(`<${block.type}>${lis}</${block.type}>`);
      } else if (block.type === "table") {
        const ths = block.headers.map((h) => `<th>${inlineToHtml(h)}</th>`).join("");
        const trs = block.rows
          .map((r) => `<tr>${block.headers.map((_, idx) => `<td>${inlineToHtml(r[idx] || "")}</td>`).join("")}</tr>`)
          .join("");
        parts.push(`<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`);
      } else if (block.type === "paragraph") {
        parts.push(`<p>${block.text.split("\n").map(inlineToHtml).join("<br/>")}</p>`);
      }
    }
    return parts.join("\n");
  }

  return {
    parseBlocks,
    renderToFragment,
    markdownToSafeNoteHtml,
    escapeHtml
  };
})();

if (typeof globalThis !== "undefined") {
  globalThis.ZoteroAIMarkdown = ZoteroAIMarkdown;
}
