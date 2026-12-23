import { chunkText } from "./helpers.js";

const FENCE = /^\s*(```|~~~)\s*([\w#+.-]*)\s*$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const TASK = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const SAFE_URL = /^(https?:\/\/|tg:\/\/|mailto:)/i;
const HOLD = "\u0000";

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function emphasis(text: string): string {
  return text
    .replace(/\*\*(?=\S)(.*?\S)\*\*/g, "<b>$1</b>")
    .replace(/~~(?=\S)(.*?\S)~~/g, "<s>$1</s>")
    .replace(/(^|[^*\w])\*(?=[^\s*])([^*]*?[^\s*])\*(?![*\w])/g, "$1<i>$2</i>")
    .replace(/(^|[^_\w])_(?=[^\s_])([^_]*?[^\s_])_(?![_\w])/g, "$1<i>$2</i>");
}

export function inlineHtml(text: string): string {
  const held: string[] = [];
  const hold = (html: string) => `${HOLD}${held.push(html) - 1}${HOLD}`;
  let out = text.replace(/`([^`\n]+)`/g, (_, code: string) => hold(`<code>${escapeHtml(code)}</code>`));
  out = out.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (all, label: string, url: string) =>
    SAFE_URL.test(url) ? hold(`<a href="${escapeHtml(url).replace(/"/g, "&quot;")}">${emphasis(escapeHtml(label))}</a>`) : all,
  );
  out = emphasis(escapeHtml(out));
  return out.replace(new RegExp(`${HOLD}(\\d+)${HOLD}`, "g"), (_, i: string) => held[Number(i)]);
}

function blockLine(line: string): string {
  let m = HEADING.exec(line);
  if (m) return `<b>${inlineHtml(m[1])}</b>`;
  if (RULE.test(line)) return "───";
  m = TASK.exec(line);
  if (m) return `${m[1]}${m[2] === " " ? "☐" : "☑"} ${inlineHtml(m[3])}`;
  m = BULLET.exec(line);
  if (m) return `${m[1]}• ${inlineHtml(m[2])}`;
  return inlineHtml(line);
}

export function markdownToHtml(markdown: string): string {
  const out: string[] = [];
  const lines = markdown.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const fence = FENCE.exec(lines[i]);
    if (fence) {
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i].trimStart().startsWith(fence[1]); i++) code.push(lines[i]);
      const lang = fence[2] ? ` class="language-${escapeHtml(fence[2])}"` : "";
      out.push(`<pre><code${lang}>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    if (QUOTE.test(lines[i])) {
      const quote: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i]); i++) quote.push(blockLine(QUOTE.exec(lines[i])![1]));
      i--;
      out.push(`<blockquote>${quote.join("\n")}</blockquote>`);
      continue;
    }
    out.push(blockLine(lines[i]));
  }
  return out.join("\n");
}

export interface TextChunk {
  html: string;
  plain: string;
}

export function telegramChunks(markdown: string): TextChunk[] {
  let open: string | undefined;
  return chunkText(markdown).map((plain) => {
    const html = markdownToHtml(open !== undefined ? `${open}\n${plain}` : plain);
    for (const line of plain.split("\n")) {
      if (FENCE.test(line)) open = open === undefined ? line.trim() : undefined;
    }
    return { html, plain };
  });
}
