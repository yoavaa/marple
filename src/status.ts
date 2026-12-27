// CLI: one JSON object on marple's health and history, for the setup skill (DL#04).
//   node src/status.ts
// Read-only: writes no records, calls no model, touches no remote.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { summaryEnabled, transcriptState } from "./extract.ts";
import type { TranscriptState } from "./extract.ts";
import { selectRecords } from "./report.ts";
import { cleanupPeriodDays, hookInputsDir, isMain, listRecords, loadConfig, marpleHome, projectsDir } from "./store.ts";
import { listTranscripts, transcriptMtime } from "./transcript.ts";

const MIN_NODE = [22, 18];
const MIN_RETENTION_DAYS = 90;
const ACTIVE_MS = 10 * 60_000; // written this recently: a session still running (likely the one asking)
const SUMMARY_TOKENS = 1000; // one Haiku summary call (DL#02 "Summary")

export interface Status {
  node: { path: string; version: string; ok: boolean };
  plugin_root: string;
  hook: { last_hook_record: string | null; pending_inputs: number; node_not_found: { count: number; last: string | null } };
  transcripts: Record<TranscriptState | "active", number> & {
    on_disk: number; bytes: number; oldest: string | null; newest: string | null; summary_tokens_estimate: number;
  };
  records: {
    total: number; local: number; synced: Record<string, number>; from: string | null; to: string | null;
    by_project_env: { project: string; env: string; sessions: number }[];
  };
  retention: { cleanup_period_days: number | null; ok: boolean };
  remotes: { name: string; last_sync: string | null }[];
  warnings: string[];
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function nodeOk(version: string): boolean {
  const [maj, min] = version.split(".").map(Number);
  return maj > MIN_NODE[0] || (maj === MIN_NODE[0] && min >= MIN_NODE[1]);
}

// session-end.sh logs "<date> hook: node not found; …" when it can't start the extractor.
function nodeNotFound(): { count: number; last: string | null } {
  const f = join(marpleHome(), "marple.log");
  if (!existsSync(f)) return { count: 0, last: null };
  const hits = readFileSync(f, "utf8").split("\n").filter((l) => l.includes("hook: node not found"));
  return { count: hits.length, last: hits.length ? hits[hits.length - 1].split(" ")[0] : null };
}

export function status(): Status {
  const config = loadConfig();
  const withSummary = summaryEnabled(config);
  const records = listRecords();
  const byId = new Map(records.filter((r) => !r.synced_from).map((r) => [r.session_id, r]));

  // Running sessions are always behind their record; the hook imports them when they end (DL#04 live run).
  const states: Record<TranscriptState | "active", number> = { new: 0, stale: 0, needs_summary: 0, fresh: 0, active: 0 };
  const now = Date.now();
  let bytes = 0;
  let oldest = Infinity;
  let newest = 0;
  const transcripts = listTranscripts(projectsDir());
  for (const t of transcripts) {
    const state = transcriptState(t, byId.get(basename(t, ".jsonl")) ?? null, { withSummary });
    states[state !== "fresh" && now - transcriptMtime(t) < ACTIVE_MS ? "active" : state]++;
    const st = statSync(t);
    bytes += st.size;
    oldest = Math.min(oldest, st.mtimeMs);
    newest = Math.max(newest, st.mtimeMs);
  }

  const local = records.filter((r) => !r.synced_from);
  const synced: Record<string, number> = {};
  for (const r of records) if (r.synced_from) synced[r.synced_from] = (synced[r.synced_from] ?? 0) + 1;
  const hookEnds = local.filter((r) => r.source === "hook").map((r) => r.time.end ?? r.extracted_at).sort();
  const starts = records.map((r) => r.time.start).filter((s): s is string => !!s).sort();

  const groups = new Map<string, { project: string; env: string; sessions: number }>();
  for (const r of selectRecords(records, {}).included) {
    const k = `${r.context.project}\0${r.context.env}`;
    const g = groups.get(k) ?? { project: r.context.project, env: r.context.env, sessions: 0 };
    g.sessions++;
    groups.set(k, g);
  }

  const pending = existsSync(hookInputsDir()) ? readdirSync(hookInputsDir()).filter((f) => f.endsWith(".json")).length : 0;
  const days = cleanupPeriodDays();
  const remotes = (config.remotes ?? []).map((r) => {
    const f = join(marpleHome(), "remotes", `${r.name}.stamp`);
    const at = existsSync(f) ? Number(readFileSync(f, "utf8").trim()) : NaN;
    return { name: r.name, last_sync: Number.isFinite(at) ? new Date(at * 1000).toISOString() : null };
  });

  const s: Status = {
    node: { path: process.execPath, version: process.versions.node, ok: nodeOk(process.versions.node) },
    plugin_root: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
    hook: { last_hook_record: hookEnds.at(-1) ?? null, pending_inputs: pending, node_not_found: nodeNotFound() },
    transcripts: {
      on_disk: transcripts.length, bytes,
      oldest: transcripts.length ? day(oldest) : null, newest: transcripts.length ? day(newest) : null,
      ...states,
      summary_tokens_estimate: withSummary ? (states.new + states.stale + states.needs_summary) * SUMMARY_TOKENS : 0,
    },
    records: {
      total: records.length, local: local.length, synced,
      from: starts[0]?.slice(0, 10) ?? null, to: starts.at(-1)?.slice(0, 10) ?? null,
      by_project_env: [...groups.values()].sort((a, b) => b.sessions - a.sessions),
    },
    retention: { cleanup_period_days: days, ok: !!days && days >= MIN_RETENTION_DAYS },
    remotes,
    warnings: [],
  };

  const w = s.warnings;
  if (!s.node.ok) w.push(`node ${s.node.version} is older than ${MIN_NODE.join(".")}; marple can't run .ts files with it.`);
  if (!s.hook.last_hook_record) w.push("The SessionEnd hook has not recorded a session on this machine yet (normal right after install).");
  if (pending) w.push(`${pending} hook inputs are waiting in ${hookInputsDir()}; extract.ts --all retries them.`);
  if (s.hook.node_not_found.count) w.push(`The hook could not find node ${s.hook.node_not_found.count}× (last ${s.hook.node_not_found.last}).`);
  if (!s.retention.ok) {
    w.push(days
      ? `cleanupPeriodDays is ${days}: transcripts older than that are deleted before backfill or deep dives can use them.`
      : "cleanupPeriodDays is not set: Claude Code deletes transcripts after 30 days.");
  }
  return s;
}

if (isMain(import.meta.url)) {
  process.stdout.write(JSON.stringify(status(), null, 1) + "\n");
}
