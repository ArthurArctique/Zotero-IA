/* Zotero AI — Capture de zone haute précision sur le lecteur PDF Zotero 7–10 */
"use strict";

var ZoteroAIAreaCapture = (function () {
  const MAX_CAPTURE_EDGE = 1800;
  const MIN_DRAG_PX = 14;

  function getCaptureScale() {
    try {
      const val = Number(Zotero.Prefs.get("extensions.zotero-ai.captureScale", true));
      if (val >= 1 && val <= 4) return val;
    } catch {}
    return 2.5;
  }

  function getPdfIframeWindows(reader) {
    const readerWin = reader?._iframeWindow;
    const readerDoc = readerWin?.document;
    if (!readerDoc) return [];

    const iframes = Array.from(readerDoc.querySelectorAll("#primary-view iframe, #secondary-view iframe"));
    const results = [];
    for (const iframe of iframes) {
      try {
        const cw = iframe.contentWindow;
        if (cw && cw.document && cw.document.getElementById("viewerContainer")) {
          results.push({ iframe, win: cw, doc: cw.document });
        }
      } catch {}
    }
    return results;
  }

  function getPdfApp(pdfWin) {
    try {
      return pdfWin.wrappedJSObject?.PDFViewerApplication || pdfWin.PDFViewerApplication || null;
    } catch {
      return null;
    }
  }

  function getCurrentPageInfo(reader) {
    const views = getPdfIframeWindows(reader);
    if (!views.length) return { pageNumber: null, pageCount: null, pageLabel: null };
    const app = getPdfApp(views[0].win);
    const viewer = app?.pdfViewer;
    if (!viewer) return { pageNumber: null, pageCount: null, pageLabel: null };
    const pageNumber = Number(viewer.currentPageNumber) || 1;
    const pageCount = Number(viewer.pagesCount) || null;
    const pageLabel = viewer.currentPageLabel || String(pageNumber);
    return { pageNumber, pageCount, pageLabel };
  }

  function extractDocumentMetadata(reader) {
    const attachment = reader?.itemID ? Zotero.Items.get(reader.itemID) : null;
    const parent = attachment?.parentItem || null;
    const metaItem = parent || attachment;

    let title = "";
    let authors = "";
    let year = "";
    let fileName = "";
    let filePath = "";

    if (metaItem) {
      try {
        title = metaItem.getField("title") || "";
      } catch {}
      try {
        const creators = metaItem.getCreators ? metaItem.getCreators() : [];
        authors = creators
          .slice(0, 6)
          .map((c) => [c.firstName, c.lastName].filter(Boolean).join(" ") || c.name || "")
          .filter(Boolean)
          .join(", ");
        if (creators.length > 6) authors += " et al.";
      } catch {}
      try {
        const rawDate = metaItem.getField("date") || "";
        const ym = rawDate.match(/\b(19|20)\d{2}\b/);
        year = ym ? ym[0] : rawDate;
      } catch {}
    }

    if (attachment) {
      try {
        filePath = attachment.getFilePath() || "";
        fileName = filePath ? PathUtils.filename(filePath) : attachment.getField("title") || "";
      } catch {}
      if (!title) title = fileName;
    }

    const pageInfo = getCurrentPageInfo(reader);

    return {
      itemID: attachment?.id || null,
      itemKey: attachment?.key || "general",
      parentID: parent?.id || null,
      parentKey: parent?.key || null,
      libraryID: attachment?.libraryID || Zotero.Libraries.userLibraryID,
      title,
      authors,
      year,
      fileName,
      filePath,
      pageNumber: pageInfo.pageNumber,
      pageCount: pageInfo.pageCount,
      pageLabel: pageInfo.pageLabel
    };
  }

  function extractTextFromTextLayer(pageEl, selectionViewportRect) {
    const textLayer = pageEl.querySelector(".textLayer");
    if (!textLayer) return "";

    const spans = Array.from(textLayer.querySelectorAll("span"));
    const hits = [];
    for (const span of spans) {
      const txt = span.textContent;
      if (!txt || !txt.trim()) continue;
      const r = span.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;

      if (selectionViewportRect) {
        const overlapX = Math.min(r.right, selectionViewportRect.right) - Math.max(r.left, selectionViewportRect.left);
        const overlapY = Math.min(r.bottom, selectionViewportRect.bottom) - Math.max(r.top, selectionViewportRect.top);
        if (overlapX <= 2 || overlapY <= 2) continue;
      }
      hits.push({ top: r.top, left: r.left, height: r.height, text: txt });
    }

    if (!hits.length) return "";
    hits.sort((a, b) => {
      const lineTol = Math.max(4, Math.min(a.height, b.height) * 0.55);
      if (Math.abs(a.top - b.top) > lineTol) return a.top - b.top;
      return a.left - b.left;
    });

    const lines = [];
    let currentLine = [];
    let lastTop = hits[0].top;
    let lastHeight = hits[0].height;

    for (const h of hits) {
      const tol = Math.max(4, Math.min(lastHeight, h.height) * 0.55);
      if (Math.abs(h.top - lastTop) > tol) {
        lines.push(currentLine.join(" ").replace(/\s+/g, " ").trim());
        currentLine = [h.text];
        lastTop = h.top;
        lastHeight = h.height;
      } else {
        currentLine.push(h.text);
      }
    }
    if (currentLine.length) {
      lines.push(currentLine.join(" ").replace(/\s+/g, " ").trim());
    }

    return lines.filter(Boolean).join("\n");
  }

  async function extractFullPageText(reader, targetPageNumber = null) {
    const views = getPdfIframeWindows(reader);
    if (!views.length) return "";
    const { win, doc } = views[0];
    const app = getPdfApp(win);
    const pageNumber = targetPageNumber || Number(app?.pdfViewer?.currentPageNumber) || 1;

    // Prefer PDF.js getTextContent for complete text even when not scrolled onto page.
    try {
      const pdfPage = await app?.pdfDocument?.getPage?.(pageNumber);
      if (pdfPage) {
        const tc = await pdfPage.getTextContent();
        if (tc && tc.items && tc.items.length) {
          const parts = [];
          for (let i = 0; i < tc.items.length; i++) {
            const item = tc.items[i];
            if (typeof item.str === "string") {
              parts.push(item.str);
              if (item.hasEOL) parts.push("\n");
              else parts.push(" ");
            }
          }
          return parts.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
        }
      }
    } catch {}

    const pageEl = doc.querySelector(`.page[data-page-number="${pageNumber}"]`);
    return pageEl ? extractTextFromTextLayer(pageEl, null) : "";
  }

  async function renderRegionHighDpi(pdfWin, pageEl, pageNumber, localRect, targetRect) {
    const app = getPdfApp(pdfWin);
    const desiredScale = getCaptureScale();

    // Primary path: crisp vector PDF.js render at high DPI for the exact selected PDF rectangle.
    try {
      const pageView = app?.pdfViewer?.getPageView?.(pageNumber - 1);
      const pdfPage = await app?.pdfDocument?.getPage?.(pageNumber);
      if (pageView?.viewport && pdfPage) {
        const p1 = pageView.viewport.convertToPdfPoint(localRect.x1, localRect.y1);
        const p2 = pageView.viewport.convertToPdfPoint(localRect.x2, localRect.y2);
        const pdfRect = [
          Math.min(p1[0], p2[0]),
          Math.min(p1[1], p2[1]),
          Math.max(p1[0], p2[0]),
          Math.max(p1[1], p2[1])
        ];

        const baseVp = pdfPage.getViewport(Components.utils.cloneInto({ scale: 1 }, pdfWin));
        const unitRect = baseVp.convertToViewportRectangle(Components.utils.cloneInto(pdfRect, pdfWin));
        const unitW = Math.abs(unitRect[2] - unitRect[0]);
        const unitH = Math.abs(unitRect[3] - unitRect[1]);

        if (unitW > 2 && unitH > 2) {
          let scale = desiredScale;
          const maxDim = Math.max(unitW * scale, unitH * scale);
          if (maxDim > MAX_CAPTURE_EDGE) {
            scale = MAX_CAPTURE_EDGE / Math.max(unitW, unitH);
          }

          const scaledVp = pdfPage.getViewport(Components.utils.cloneInto({ scale }, pdfWin));
          const vr = scaledVp.convertToViewportRectangle(Components.utils.cloneInto(pdfRect, pdfWin));
          const vxMin = Math.min(vr[0], vr[2]);
          const vyMin = Math.min(vr[1], vr[3]);
          const outW = Math.max(1, Math.round(Math.abs(vr[2] - vr[0])));
          const outH = Math.max(1, Math.round(Math.abs(vr[3] - vr[1])));

          const cropVp = pdfPage.getViewport(
            Components.utils.cloneInto({ scale, offsetX: -vxMin, offsetY: -vyMin }, pdfWin)
          );

          const canvas = pdfWin.document.createElement("canvas");
          canvas.width = outW;
          canvas.height = outH;
          const ctx = canvas.getContext("2d", { alpha: false });
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, outW, outH);

          const renderParams = Components.utils.cloneInto(
            { canvasContext: ctx, viewport: cropVp },
            pdfWin,
            { wrapReflectors: true }
          );
          await pdfPage.render(renderParams).promise;
          const imageDataUrl = canvas.toDataURL("image/png");
          canvas.width = 0;
          canvas.height = 0;
          return { imageDataUrl, width: outW, height: outH };
        }
      }
    } catch (err) {
      Zotero.debug(`[zotero-ai] Fallback crop canvas (vector render indisponible) : ${err}`);
    }

    // Fallback path: direct crop from the already-rendered Retina PDF.js page canvas.
    const pageCanvas = pageEl.querySelector("canvas");
    if (!pageCanvas) {
      throw new Error("Impossible de capturer la zone : le canvas de la page n'est pas encore rendu.");
    }

    const scaleX = pageCanvas.width / targetRect.width;
    const scaleY = pageCanvas.height / targetRect.height;

    const sx = Math.max(0, Math.round(localRect.x1 * scaleX));
    const sy = Math.max(0, Math.round(localRect.y1 * scaleY));
    const sw = Math.max(1, Math.min(pageCanvas.width - sx, Math.round((localRect.x2 - localRect.x1) * scaleX)));
    const sh = Math.max(1, Math.min(pageCanvas.height - sy, Math.round((localRect.y2 - localRect.y1) * scaleY)));

    let outW = sw;
    let outH = sh;
    if (Math.max(outW, outH) > MAX_CAPTURE_EDGE) {
      const ratio = MAX_CAPTURE_EDGE / Math.max(outW, outH);
      outW = Math.max(1, Math.round(outW * ratio));
      outH = Math.max(1, Math.round(outH * ratio));
    }

    const outCanvas = pdfWin.document.createElement("canvas");
    outCanvas.width = outW;
    outCanvas.height = outH;
    const ctx = outCanvas.getContext("2d", { alpha: false });
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(pageCanvas, sx, sy, sw, sh, 0, 0, outW, outH);
    const imageDataUrl = outCanvas.toDataURL("image/png");
    outCanvas.width = 0;
    outCanvas.height = 0;
    return { imageDataUrl, width: outW, height: outH };
  }

  async function captureCurrentPage(reader) {
    const views = getPdfIframeWindows(reader);
    if (!views.length) {
      throw new Error("Aucun lecteur PDF actif dans cet onglet.");
    }
    const { win: pdfWin, doc: pdfDoc } = views[0];
    const app = getPdfApp(pdfWin);
    const pageNumber = Number(app?.pdfViewer?.currentPageNumber) || 1;
    const pageLabel = app?.pdfViewer?.currentPageLabel || String(pageNumber);
    const pageEl = pdfDoc.querySelector(`.page[data-page-number="${pageNumber}"]`);
    const text = await extractFullPageText(reader, pageNumber);

    // Render full page cleanly at capped resolution.
    try {
      const pdfPage = await app?.pdfDocument?.getPage?.(pageNumber);
      if (pdfPage) {
        const baseVp = pdfPage.getViewport(Components.utils.cloneInto({ scale: 1 }, pdfWin));
        let scale = Math.min(2.0, MAX_CAPTURE_EDGE / Math.max(baseVp.width, baseVp.height));
        const vp = pdfPage.getViewport(Components.utils.cloneInto({ scale }, pdfWin));
        const canvas = pdfWin.document.createElement("canvas");
        canvas.width = Math.round(vp.width);
        canvas.height = Math.round(vp.height);
        const ctx = canvas.getContext("2d", { alpha: false });
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        const renderParams = Components.utils.cloneInto(
          { canvasContext: ctx, viewport: vp },
          pdfWin,
          { wrapReflectors: true }
        );
        await pdfPage.render(renderParams).promise;
        const imageDataUrl = canvas.toDataURL("image/png");
        const w = canvas.width;
        const h = canvas.height;
        canvas.width = 0;
        canvas.height = 0;
        return {
          kind: "page",
          label: `Page ${pageNumber}`,
          pageNumber,
          pageLabel,
          width: w,
          height: h,
          imageDataUrl,
          text
        };
      }
    } catch {}

    if (pageEl) {
      const targetRect = (pageEl.querySelector("canvas") || pageEl).getBoundingClientRect();
      const rendered = await renderRegionHighDpi(
        pdfWin,
        pageEl,
        pageNumber,
        { x1: 0, y1: 0, x2: targetRect.width, y2: targetRect.height },
        targetRect
      );
      return {
        kind: "page",
        label: `Page ${pageNumber}`,
        pageNumber,
        pageLabel,
        width: rendered.width,
        height: rendered.height,
        imageDataUrl: rendered.imageDataUrl,
        text
      };
    }

    throw new Error("Impossible de capturer la page courante.");
  }

  function ensureCaptureStyles(doc) {
    if (doc.getElementById("zotero-ai-capture-style")) return;
    const style = doc.createElement("style");
    style.id = "zotero-ai-capture-style";
    style.textContent = `
      html.zai-capturing, html.zai-capturing * {
        cursor: crosshair !important;
        user-select: none !important;
      }
      #zai-selection-box {
        position: fixed;
        z-index: 2147483640;
        border: 2px solid #4f46e5;
        background: rgba(79, 70, 229, 0.14);
        box-shadow: 0 0 0 99999px rgba(15, 23, 42, 0.18), 0 4px 18px rgba(79, 70, 229, 0.25);
        border-radius: 3px;
        pointer-events: none;
        display: none;
      }
      #zai-selection-badge {
        position: fixed;
        z-index: 2147483641;
        background: #1e1b4b;
        color: #ffffff;
        font: 600 11px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        padding: 3px 8px;
        border-radius: 999px;
        pointer-events: none;
        display: none;
        box-shadow: 0 2px 8px rgba(0,0,0,0.3);
      }
    `;
    (doc.head || doc.documentElement).appendChild(style);
  }

  function ensureBannerStyles(readerDoc) {
    if (readerDoc.getElementById("zotero-ai-banner-style")) return;
    const style = readerDoc.createElement("style");
    style.id = "zotero-ai-banner-style";
    style.textContent = `
      #zai-capture-banner {
        position: fixed;
        top: 48px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 2147483645;
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 7px 12px;
        border-radius: 999px;
        background: rgba(30, 27, 75, 0.94);
        color: #f8fafc;
        font: 500 12px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        box-shadow: 0 8px 24px rgba(15, 23, 42, 0.32);
        backdrop-filter: blur(8px);
      }
      #zai-capture-banner button {
        border: 1px solid rgba(255,255,255,0.22);
        background: rgba(255,255,255,0.12);
        color: #ffffff;
        border-radius: 999px;
        padding: 3px 10px;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
      }
      #zai-capture-banner button:hover {
        background: rgba(255,255,255,0.24);
      }
      #zai-capture-banner .zai-banner-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #818cf8;
        box-shadow: 0 0 0 3px rgba(129, 140, 248, 0.35);
      }
    `;
    (readerDoc.head || readerDoc.documentElement).appendChild(style);
  }

  class CaptureController {
    constructor() {
      this._activeCleanup = null;
      this._activeReader = null;
    }

    isActiveFor(reader) {
      return Boolean(this._activeCleanup && this._activeReader === reader);
    }

    cancel() {
      if (this._activeCleanup) {
        const fn = this._activeCleanup;
        this._activeCleanup = null;
        this._activeReader = null;
        fn();
      }
    }

    start(reader, { onCaptured, onCancel, onError }) {
      this.cancel();

      const readerWin = reader?._iframeWindow;
      const readerDoc = readerWin?.document;
      const views = getPdfIframeWindows(reader);

      if (!readerDoc || !views.length) {
        if (onError) onError(new Error("Ouvre un PDF dans le lecteur Zotero pour capturer une zone."));
        return false;
      }

      ensureBannerStyles(readerDoc);

      const banner = readerDoc.createElement("div");
      banner.id = "zai-capture-banner";
      const dot = readerDoc.createElement("span");
      dot.className = "zai-banner-dot";
      const label = readerDoc.createElement("span");
      label.textContent = "Capture IA — Trace un rectangle sur le PDF (Échap pour annuler)";
      const fullPageBtn = readerDoc.createElement("button");
      fullPageBtn.type = "button";
      fullPageBtn.textContent = "Page entière";
      const cancelBtn = readerDoc.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.textContent = "Annuler";
      banner.append(dot, label, fullPageBtn, cancelBtn);
      readerDoc.body.appendChild(banner);

      const cleanups = [];

      const finish = (cancelled = false) => {
        if (!this._activeCleanup) return;
        this._activeCleanup = null;
        this._activeReader = null;
        banner.remove();
        for (const fn of cleanups) {
          try { fn(); } catch {}
        }
        if (cancelled && onCancel) onCancel();
      };

      this._activeCleanup = () => {
        banner.remove();
        for (const fn of cleanups) {
          try { fn(); } catch {}
        }
      };
      this._activeReader = reader;

      cancelBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        finish(true);
      });

      fullPageBtn.addEventListener("click", async (e) => {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
        try {
          const captured = await captureCurrentPage(reader);
          if (onCaptured) onCaptured(captured);
        } catch (err) {
          if (onError) onError(err);
        }
      });

      const onKeyDown = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          finish(true);
        }
      };
      readerWin.addEventListener("keydown", onKeyDown, true);
      cleanups.push(() => readerWin.removeEventListener("keydown", onKeyDown, true));

      for (const { win: pdfWin, doc: pdfDoc } of views) {
        ensureCaptureStyles(pdfDoc);
        pdfDoc.documentElement.classList.add("zai-capturing");

        const box = pdfDoc.createElement("div");
        box.id = "zai-selection-box";
        const badge = pdfDoc.createElement("div");
        badge.id = "zai-selection-badge";
        pdfDoc.body.appendChild(box);
        pdfDoc.body.appendChild(badge);

        const viewerContainer = pdfDoc.getElementById("viewerContainer") || pdfDoc.body;
        let dragging = false;
        let startX = 0;
        let startY = 0;

        const findBestPage = (rect) => {
          const pages = Array.from(pdfDoc.querySelectorAll(".page[data-page-number]"));
          let best = null;
          let bestArea = 0;
          for (const pageEl of pages) {
            const pr = pageEl.getBoundingClientRect();
            const ox = Math.max(0, Math.min(rect.right, pr.right) - Math.max(rect.left, pr.left));
            const oy = Math.max(0, Math.min(rect.bottom, pr.bottom) - Math.max(rect.top, pr.top));
            const area = ox * oy;
            if (area > bestArea) {
              bestArea = area;
              best = pageEl;
            }
          }
          return best;
        };

        const updateVisualBox = (cx, cy) => {
          const left = Math.min(startX, cx);
          const top = Math.min(startY, cy);
          const width = Math.abs(cx - startX);
          const height = Math.abs(cy - startY);
          box.style.display = "block";
          box.style.left = `${left}px`;
          box.style.top = `${top}px`;
          box.style.width = `${width}px`;
          box.style.height = `${height}px`;

          const bestPage = findBestPage({ left, top, right: left + width, bottom: top + height });
          const pNum = bestPage ? bestPage.getAttribute("data-page-number") : "";
          badge.textContent = `${pNum ? `Page ${pNum} · ` : ""}${Math.round(width)} × ${Math.round(height)}`;
          badge.style.display = "block";
          badge.style.left = `${Math.max(8, left)}px`;
          badge.style.top = `${Math.max(8, top - 26)}px`;
        };

        const onMouseDown = (e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.stopPropagation();
          dragging = true;
          startX = e.clientX;
          startY = e.clientY;
          updateVisualBox(startX, startY);
        };

        const onMouseMove = (e) => {
          if (!dragging) return;
          e.preventDefault();
          e.stopPropagation();
          updateVisualBox(e.clientX, e.clientY);
        };

        const onMouseUp = async (e) => {
          if (!dragging) return;
          dragging = false;
          e.preventDefault();
          e.stopPropagation();

          const selRect = {
            left: Math.min(startX, e.clientX),
            top: Math.min(startY, e.clientY),
            right: Math.max(startX, e.clientX),
            bottom: Math.max(startY, e.clientY)
          };
          const width = selRect.right - selRect.left;
          const height = selRect.bottom - selRect.top;

          if (width < MIN_DRAG_PX || height < MIN_DRAG_PX) {
            box.style.display = "none";
            badge.style.display = "none";
            return;
          }

          const pageEl = findBestPage(selRect);
          finish(false);

          if (!pageEl) {
            if (onError) onError(new Error("Aucune page PDF détectée sous la zone sélectionnée."));
            return;
          }

          try {
            const pageNumber = parseInt(pageEl.getAttribute("data-page-number"), 10) || 1;
            const app = getPdfApp(pdfWin);
            const pageLabel = app?.pdfViewer?.pageLabels?.[pageNumber - 1] || String(pageNumber);

            const targetEl = pageEl.querySelector("canvas") || pageEl;
            const targetRect = targetEl.getBoundingClientRect();

            const clampedLeft = Math.max(selRect.left, targetRect.left);
            const clampedTop = Math.max(selRect.top, targetRect.top);
            const clampedRight = Math.min(selRect.right, targetRect.right);
            const clampedBottom = Math.min(selRect.bottom, targetRect.bottom);

            const localRect = {
              x1: clampedLeft - targetRect.left,
              y1: clampedTop - targetRect.top,
              x2: clampedRight - targetRect.left,
              y2: clampedBottom - targetRect.top
            };

            const rendered = await renderRegionHighDpi(pdfWin, pageEl, pageNumber, localRect, targetRect);
            const extractedText = extractTextFromTextLayer(pageEl, {
              left: clampedLeft,
              top: clampedTop,
              right: clampedRight,
              bottom: clampedBottom
            });

            if (onCaptured) {
              onCaptured({
                kind: "area",
                label: `Zone p.${pageNumber}`,
                pageNumber,
                pageLabel,
                width: rendered.width,
                height: rendered.height,
                imageDataUrl: rendered.imageDataUrl,
                text: extractedText
              });
            }
          } catch (err) {
            if (onError) onError(err);
          }
        };

        viewerContainer.addEventListener("mousedown", onMouseDown, true);
        pdfWin.addEventListener("mousemove", onMouseMove, true);
        pdfWin.addEventListener("mouseup", onMouseUp, true);
        pdfWin.addEventListener("keydown", onKeyDown, true);

        cleanups.push(() => {
          pdfDoc.documentElement.classList.remove("zai-capturing");
          viewerContainer.removeEventListener("mousedown", onMouseDown, true);
          pdfWin.removeEventListener("mousemove", onMouseMove, true);
          pdfWin.removeEventListener("mouseup", onMouseUp, true);
          pdfWin.removeEventListener("keydown", onKeyDown, true);
          box.remove();
          badge.remove();
        });
      }

      return true;
    }
  }

  return {
    CaptureController,
    extractDocumentMetadata,
    extractFullPageText,
    captureCurrentPage,
    getCurrentPageInfo
  };
})();
