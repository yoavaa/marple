// CLI: render a marple markdown report as a standalone HTML page (no dependencies).
//   node src/html.ts <report.md> [out.html]
// Supports the subset reports use: headings, paragraphs, tables, lists, blockquotes, code, bold/italic, links.
import { readFileSync, writeFileSync } from "node:fs";
import { isMain } from "./store.ts";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function inline(s: string): string {
  const codes: string[] = [];
  let t = s.replace(/`([^`]+)`/g, (_, c: string) => `\u0000${codes.push(esc(c)) - 1}\u0000`);
  t = esc(t)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?=[^*\w]|$)/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>');
  return t.replace(/\u0000(\d+)\u0000/g, (_, i: string) => `<code>${codes[Number(i)]}</code>`);
}

const cells = (row: string) =>
  row
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, "|"));

export function markdownToHtml(md: string): { title: string; body: string } {
  const lines = md.replace(/\r/g, "").split("\n");
  const out: string[] = [];
  let title = "Marple report";
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) {
      i++;
      continue;
    }
    if (l.startsWith("```")) {
      const buf: string[] = [];
      for (i++; i < lines.length && !lines[i].startsWith("```"); i++) buf.push(lines[i]);
      i++;
      out.push(`<pre><code>${esc(buf.join("\n"))}</code></pre>`);
      continue;
    }
    const h = l.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      if (h[1].length === 1 && title === "Marple report") title = h[2];
      out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`);
      i++;
      continue;
    }
    if (l.trim().startsWith("|") && lines[i + 1]?.match(/^\s*\|?\s*:?-{3,}/)) {
      const head = cells(l);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i].trim().startsWith("|"); i++) rows.push(cells(lines[i]));
      out.push(
        `<div class="tw"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>` +
          rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("") +
          "</tbody></table></div>",
      );
      continue;
    }
    if (l.startsWith(">")) {
      const buf: string[] = [];
      for (; i < lines.length && lines[i].startsWith(">"); i++) buf.push(lines[i].replace(/^>\s?/, ""));
      const warn = /⚠️|\[!WARNING\]/.test(buf.join(" "));
      out.push(`<blockquote${warn ? ' class="warn"' : ""}>${buf.map((b) => inline(b.replace("[!WARNING]", ""))).join("<br>")}</blockquote>`);
      continue;
    }
    const li = l.match(/^(\s*)([-*]|\d+\.)\s+(.*)$/);
    if (li) {
      const ordered = /\d/.test(li[2]);
      const items: string[] = [];
      for (; i < lines.length; i++) {
        const m = lines[i].match(/^(\s*)([-*]|\d+\.)\s+(.*)$/);
        if (m) items.push(m[3]);
        else if (lines[i].match(/^\s{2,}\S/) && items.length) items[items.length - 1] += `<br>${lines[i].trim()}`;
        else break;
      }
      const tag = ordered ? "ol" : "ul";
      out.push(`<${tag}>${items.map((x) => `<li>${inline(x).replace(/&lt;br&gt;/g, "<br>")}</li>`).join("")}</${tag}>`);
      continue;
    }
    const buf: string[] = [];
    for (; i < lines.length && lines[i].trim() && !/^(#|\||>|```|\s*([-*]|\d+\.)\s)/.test(lines[i]); i++) buf.push(lines[i]);
    out.push(`<p>${inline(buf.join(" "))}</p>`);
  }
  return { title, body: out.join("\n") };
}

export function page(md: string): string {
  const { title, body } = markdownToHtml(md);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
:root{--bg:#fbfaf8;--fg:#1d1d1f;--muted:#6b6b70;--line:#e4e2dd;--card:#fff;--accent:#2f5fd0;--warn:#c8553d;--chip:#f0eee9}
@media (prefers-color-scheme:dark){:root{--bg:#141416;--fg:#ececef;--muted:#9a9aa2;--line:#2c2c31;--card:#1c1c20;--accent:#7ea2ff;--warn:#f0866e;--chip:#26262b}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,sans-serif}
main{max-width:1040px;margin:0 auto;padding:40px 16px 80px}
h1{font-size:30px;line-height:1.2;margin:0 0 12px;letter-spacing:-.02em}
h2{font-size:21px;margin:44px 0 10px;padding-top:12px;border-top:1px solid var(--line)}
h3{font-size:17px;margin:22px 0 6px}
p,li{max-width:80ch}
a{color:var(--accent)}
blockquote{margin:16px 0;padding:10px 16px;border-left:3px solid var(--accent);background:var(--chip);border-radius:8px;color:var(--fg)}
blockquote.warn{border-left-color:var(--warn)}
.tw{overflow-x:auto;margin:12px 0}
table{border-collapse:collapse;font-size:14px;min-width:100%}
th,td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);white-space:nowrap}
tbody tr:hover{background:var(--chip)}
code{background:var(--chip);padding:1px 5px;border-radius:4px;font-size:.88em}
pre{background:var(--chip);padding:12px 14px;border-radius:8px;overflow-x:auto}
pre code{background:none;padding:0}
footer{margin-top:48px;color:var(--muted);font-size:13px}
</style></head>
<body><main>
${body}
<footer>Generated by marple. Named after Agatha Christie's Miss Marple.</footer>
</main></body></html>
`;
}

if (isMain(import.meta.url)) {
  const [input, output] = process.argv.slice(2);
  if (!input) {
    process.stderr.write("usage: html.ts <report.md> [out.html]\n");
    process.exitCode = 2;
  } else {
    const out = output ?? input.replace(/\.md$/, "") + ".html";
    writeFileSync(out, page(readFileSync(input, "utf8")));
    process.stdout.write(out + "\n");
  }
}
