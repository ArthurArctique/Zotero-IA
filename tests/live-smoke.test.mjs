import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

import { createBridgeServer } from "../daemon/server.mjs";

// Generate a valid 32x32 solid green PNG dynamically (no external deps).
function makeSolidPngDataUrl(width, height, r, g, b) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([t, data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 3);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      raw[rowStart + 1 + x * 3] = r;
      raw[rowStart + 1 + x * 3 + 1] = g;
      raw[rowStart + 1 + x * 3 + 2] = b;
    }
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const png = Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

async function runLiveProviderTest(bridge, base, provider, model, effort, greenPng) {
  const headers = { "X-Zotero-AI-Token": bridge.token, "Content-Type": "application/json" };
  const resp = await fetch(`${base}/ask`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      provider,
      model,
      effort,
      prompt: "Quelle couleur dominante vois-tu dans cette image ? Réponds en un seul mot en français.",
      attachments: [{ kind: "area", label: "Zone p.1", pageNumber: 1, width: 32, height: 32, imageDataUrl: greenPng }],
      documentContext: { itemKey: `LIVE_${provider}`, title: "Test visuel", pageNumber: 1 }
    })
  });
  assert.equal(resp.status, 200);
  const body = await resp.text();
  assert.match(body, /event: done/, `Expected done event from ${provider}, got:\n${body.slice(0, 600)}`);
  assert.match(body, /vert/i, `Expected ${provider} to recognize green image, got:\n${body.slice(0, 600)}`);
}

test("Live end-to-end multimodal streaming via Claude and Codex", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "zotero-ai-live-"));
  const bridge = createBridgeServer({ homeDir: tmpHome, port: 0 });
  const { port } = await bridge.listen();
  const base = `http://127.0.0.1:${port}`;
  const greenPng = makeSolidPngDataUrl(32, 32, 20, 210, 60);

  try {
    const provResp = await fetch(`${base}/providers?refresh=1`, {
      headers: { "X-Zotero-AI-Token": bridge.token }
    });
    const { providers } = await provResp.json();
    const byId = Object.fromEntries(providers.map((p) => [p.id, p]));

    if (byId.claude?.ready) {
      await runLiveProviderTest(bridge, base, "claude", "haiku", "low", greenPng);
    }
    if (byId.codex?.ready) {
      await runLiveProviderTest(bridge, base, "codex", "", "low", greenPng);
    }
  } finally {
    await bridge.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
