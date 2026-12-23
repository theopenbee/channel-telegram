import { test } from "node:test";
import assert from "node:assert/strict";

import { markdownToHtml, telegramChunks } from "../dist/markdown.js";

test("markdown becomes Telegram HTML", () => {
  const md = [
    "# Weekly report",
    "Revenue is **¥12.4k** and *rising*; see [the board](https://example.com/a?b=1&c=2).",
    "- Mon: 120 users",
    "* Tue: 180 users",
    "- [ ] Write the notes",
    "- [x] Tag the release",
    "1. Create the bot",
    "Color `#F48120` & 2 < 3",
    "~~old~~ snake_case_name 2 * 3 * 4",
    "---",
    "> quoted **line**",
    "> second",
  ].join("\n");
  assert.equal(
    markdownToHtml(md),
    [
      "<b>Weekly report</b>",
      'Revenue is <b>¥12.4k</b> and <i>rising</i>; see <a href="https://example.com/a?b=1&amp;c=2">the board</a>.',
      "• Mon: 120 users",
      "• Tue: 180 users",
      "☐ Write the notes",
      "☑ Tag the release",
      "1. Create the bot",
      "Color <code>#F48120</code> &amp; 2 &lt; 3",
      "<s>old</s> snake_case_name 2 * 3 * 4",
      "───",
      "<blockquote>quoted <b>line</b>\nsecond</blockquote>",
    ].join("\n"),
  );
});

test("code blocks keep their text and language", () => {
  assert.equal(markdownToHtml("```go\nif a < b && **c** {\n}\n```\nafter"), '<pre><code class="language-go">if a &lt; b &amp;&amp; **c** {\n}</code></pre>\nafter');
  assert.equal(markdownToHtml("```\nopen"), "<pre><code>open</code></pre>");
});

test("links that are not web links stay text", () => {
  assert.equal(markdownToHtml("[x](javascript:alert(1))"), "[x](javascript:alert(1))");
});

test("a code block split across chunks reopens in the next chunk", () => {
  const md = "```js\n" + "x\n".repeat(3000) + "```\nend";
  const chunks = telegramChunks(md);
  assert.equal(chunks.length, 2);
  assert.equal(chunks.map((c) => c.plain).join(""), md);
  for (const c of chunks) assert.match(c.html, /^<pre><code class="language-js">/);
  assert.match(chunks[1].html, /<\/code><\/pre>\nend$/);
});
