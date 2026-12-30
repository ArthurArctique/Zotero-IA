import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

// Load plugin/content/markdown.js in an isolated VM sandbox just like Zotero's loadSubScript.
const mdSource = fs.readFileSync(path.resolve("plugin/content/markdown.js"), "utf8");
const sandbox = { globalThis: {} };
sandbox.globalThis = sandbox;
vm.runInNewContext(mdSource, sandbox);
const md = sandbox.ZoteroAIMarkdown;

test("parseBlocks recognizes headings, code fences, display math, tables, lists, and blockquotes", () => {
  const input = [
    "# Titre principal",
    "",
    "Paragraphe avec **gras**, *italique*, `code` et $E = mc^2$.",
    "",
    "$$",
    "\\Delta G = \\Delta H - T \\Delta S",
    "$$",
    "",
    "```python",
    "print(1 + 1)",
    "```",
    "",
    "| Gène | Log2FC |",
    "| --- | --- |",
    "| TP53 | 2.4 |",
    "",
    "- Point A",
    "- Point B",
    "",
    "> Citation importante"
  ].join("\n");

  const blocks = JSON.parse(JSON.stringify(md.parseBlocks(input)));
  assert.deepEqual(
    blocks.map((b) => b.type),
    ["heading", "paragraph", "math", "code", "table", "ul", "blockquote"]
  );
  assert.equal(blocks[0].level, 1);
  assert.equal(blocks[2].content, "\\Delta G = \\Delta H - T \\Delta S");
  assert.equal(blocks[3].lang, "python");
  assert.equal(blocks[3].content, "print(1 + 1)");
  assert.deepEqual(blocks[4].headers, ["Gène", "Log2FC"]);
  assert.deepEqual(blocks[4].rows, [["TP53", "2.4"]]);
  assert.deepEqual(blocks[5].items, ["Point A", "Point B"]);
});

test("markdownToSafeNoteHtml escapes HTML/XSS payloads cleanly", () => {
  const html = md.markdownToSafeNoteHtml(
    "Test <script>alert('xss')</script> et **gras** + `a < b`."
  );
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;alert\('xss'\)&lt;\/script&gt;/);
  assert.match(html, /<strong>gras<\/strong>/);
  assert.match(html, /<code>a &lt; b<\/code>/);
});
