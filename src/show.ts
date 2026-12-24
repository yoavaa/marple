// CLI: condensed timeline of one session, for the report skill's deep dives.
// Prints to the terminal only; nothing here is persisted (Q1).
//   node src/show.ts --session <id-prefix> [--grep REGEX] [--context N] [--max N]
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { readTranscript, textOf } from "./transcript.ts";
import { isMain, listRecords } from "./store.ts";

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

export async function timeline(path: string): Promise<string[]> {
  const out: string[] = [];
  const pending = new Map<string, { line: number; t: number }>();
  let prev: number | null = null;
  for await (const r of readTranscript(path, { bad: 0 })) {
    const t = r.timestamp ? Date.parse(r.timestamp) / 1000 : null;
    const hh = r.timestamp ? r.timestamp.slice(5, 19).replace("T", " ") : "--";
    if (t !== null && prev !== null && t - prev > 600) out.push(`   … idle ${Math.round((t - prev) / 60)} min …`);
    if (t !== null) prev = t;
    if (r.type === "system" && r.subtype === "compact_boundary") out.push(`[${hh}] ── COMPACTED ──`);
    const c = r.message?.content;
    if (r.type === "user" && !r.isMeta) {
      if (typeof c === "string" && !c.startsWith("<")) out.push(`[${hh}] USER: ${clip(c, 300)}`);
      if (Array.isArray(c)) {
        for (const b of c) {
          if (b.type !== "tool_result" || !b.tool_use_id) continue;
          const p = pending.get(b.tool_use_id);
          if (!p) continue;
          pending.delete(b.tool_use_id);
          const dur = t !== null ? Math.round(t - p.t) : 0;
          out[p.line] = out[p.line].replace("(?s)", `(${dur}s)`);
          if (b.is_error) out.push(`           ERR: ${clip(textOf(b.content), 200)}`);
        }
      }
    }
    if (r.type === "assistant" && Array.isArray(c)) {
      for (const b of c) {
        if (b.type === "text" && b.text?.trim()) out.push(`[${hh}] A: ${clip(b.text, 200)}`);
        if (b.type === "tool_use" && b.id) {
          const i = b.input ?? {};
          const arg = typeof i.command === "string" ? i.command : typeof i.file_path === "string" ? i.file_path : JSON.stringify(i);
          out.push(`[${hh}] ${b.name}(?s): ${clip(arg, 220)}`);
          if (t !== null) pending.set(b.id, { line: out.length - 1, t });
        }
      }
    }
  }
  return out;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      session: { type: "string" },
      grep: { type: "string" },
      context: { type: "string", default: "4" },
      max: { type: "string", default: "400" },
    },
  });
  if (!values.session) throw new Error("usage: show.ts --session <id-prefix> [--grep REGEX] [--context N] [--max N]");
  const rec = listRecords().find((r) => r.session_id.startsWith(values.session!));
  if (!rec) throw new Error(`no record for session ${values.session}`);
  if (rec.synced_from || !existsSync(rec.transcript_path)) {
    throw new Error(
      rec.synced_from
        ? `transcript is on remote ${rec.synced_from}: run show.ts there through its exec prefix (see SKILL.md)`
        : `transcript deleted (retention?): ${rec.transcript_path}`,
    );
  }
  let lines = await timeline(rec.transcript_path);
  if (values.grep) {
    const re = new RegExp(values.grep, "i");
    const ctx = Number(values.context);
    const keep = new Set<number>();
    lines.forEach((l, i) => {
      if (re.test(l)) for (let j = Math.max(0, i - ctx); j <= Math.min(lines.length - 1, i + ctx); j++) keep.add(j);
    });
    const sorted = [...keep].sort((a, b) => a - b);
    lines = sorted.flatMap((i, k) => (k > 0 && i !== sorted[k - 1] + 1 ? ["   ⋯", lines[i]] : [lines[i]]));
  }
  const max = Number(values.max);
  process.stdout.write(`# ${rec.session_id} ${rec.context.project}/${rec.context.env} ${rec.summary?.text ?? ""}\n`);
  process.stdout.write(lines.slice(0, max).join("\n") + (lines.length > max ? `\n… ${lines.length - max} more lines (narrow with --grep)\n` : "\n"));
}

if (isMain(import.meta.url)) {
  main().catch((e: Error) => {
    process.stderr.write(`marple show: ${e.message}\n`);
    process.exitCode = 1;
  });
}
