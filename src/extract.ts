// CLI: transcript → SessionRecord. Callers: the SessionEnd hook (--hook-input), backfill (--all),
// the report skill (--all --quiet) and tests (--transcript). See DL#02.
import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { SessionAccumulator } from "./metrics.ts";
import type { Digest } from "./metrics.ts";
import { Classifier } from "./friction.ts";
import { captureContext, projectOf } from "./context.ts";
import { readTranscript, subagentFiles, transcriptMtime, listTranscripts } from "./transcript.ts";
import type { ReadStats } from "./transcript.ts";
import { ensureDirs, hookInputsDir, isMain, loadConfig, log, marpleHome, projectsDir, readRecord, writeRecord } from "./store.ts";
import { summarize, withCorrectionFriction } from "./summary.ts";
import { runInterviews } from "./interview.ts";
import type { MarpleConfig, SessionRecord } from "./types.ts";

// Bump when extraction rules change: older records are re-extracted by --all (summaries are kept).
export const EXTRACTOR_VERSION = 10;

export interface HookInput {
  session_id: string;
  transcript_path: string;
  cwd?: string;
  reason?: string;
}

export async function extractSession(
  transcriptPath: string,
  opts: { hook?: HookInput; config?: MarpleConfig } = {},
): Promise<{ record: SessionRecord; digest: Digest }> {
  const config = opts.config ?? {};
  const acc = new SessionAccumulator(new Classifier(config));
  const stats: ReadStats = { bad: 0 };
  for await (const r of readTranscript(transcriptPath, stats)) acc.add(r, false);
  const subs = subagentFiles(transcriptPath);
  acc.subagents = subs.length;
  for (const f of subs) for await (const r of readTranscript(f, stats)) acc.add(r, true);

  const sessionId = opts.hook?.session_id ?? basename(transcriptPath, ".jsonl");
  const existing = readRecord(sessionId);
  const mtime = transcriptMtime(transcriptPath);
  const part = acc.finish();

  let context;
  if (opts.hook) context = captureContext(opts.hook.cwd ?? acc.cwd, acc.version);
  else if (existing?.context && !existing.synced_from) {
    context = { ...existing.context, claude_version: acc.version };
    if (!context.repo) context.project = projectOf(null, context.cwd); // naming rules may have improved
  }
  else context = captureContext(acc.cwd, acc.version);
  if (!context.repo && existing?.context.repo) context = { ...context, repo: existing.context.repo, project: existing.context.project };
  if (!context.repo && !context.cwd) context.project = projectOf(null, acc.cwd);

  // A summary describes one transcript state; regenerate it when the session grew.
  const keepSummary = existing?.summary && existing.transcript_mtime === mtime;
  const corrections = keepSummary ? existing.corrections : [];
  const endReasons = [...(existing?.end_reasons ?? [])];
  if (opts.hook?.reason) endReasons.push(opts.hook.reason);

  const record: SessionRecord = {
    schema: 1,
    session_id: sessionId,
    transcript_path: transcriptPath,
    extracted_at: new Date().toISOString(),
    transcript_mtime: mtime,
    extractor_version: EXTRACTOR_VERSION,
    source: opts.hook ? "hook" : (existing?.source ?? "backfill"),
    synced_from: null,
    end_reasons: endReasons,
    context,
    summary: keepSummary ? existing.summary : null,
    corrections,
    interview: existing?.interview ?? null,
    ...part,
    friction: withCorrectionFriction(part.friction, corrections),
    bad_lines: stats.bad,
  };
  return { record, digest: acc.digest() };
}

export function summaryEnabled(config: MarpleConfig): boolean {
  return config.summary?.enabled !== false && process.env.MARPLE_NO_SUMMARY !== "1";
}

function worthSummarizing(rec: SessionRecord): boolean {
  return rec.is_interactive && rec.interaction.human_prompts > 0;
}

export async function addSummary(rec: SessionRecord, digest: Digest, config: MarpleConfig): Promise<SessionRecord> {
  try {
    const { summary, corrections } = await summarize(rec, digest, config);
    const fresh = readRecord(rec.session_id) ?? rec; // the record may have been rewritten meanwhile
    const updated = { ...fresh, summary, corrections, friction: withCorrectionFriction(fresh.friction, corrections) };
    writeRecord(updated);
    return updated;
  } catch (e) {
    log(`summary failed for ${rec.session_id}: ${(e as Error).message}`);
    return rec;
  }
}

export type TranscriptState = "new" | "stale" | "needs_summary" | "fresh";

// What --all would do with this transcript (DL#04): shared by backfill() and status.ts so their counts agree.
export function transcriptState(
  transcriptPath: string,
  existing: SessionRecord | null,
  o: { withSummary: boolean; forceSummary?: boolean },
): TranscriptState {
  if (!existing) return "new";
  if (existing.transcript_mtime < transcriptMtime(transcriptPath) || existing.extractor_version !== EXTRACTOR_VERSION || o.forceSummary) {
    return "stale";
  }
  if (o.withSummary && !existing.summary && worthSummarizing(existing)) return "needs_summary";
  return "fresh";
}

async function runHookInput(file: string, config: MarpleConfig, withSummary: boolean): Promise<void> {
  const hook = JSON.parse(readFileSync(file, "utf8")) as HookInput;
  if (!hook.transcript_path || !existsSync(hook.transcript_path)) {
    // No project dir either: a session that never persisted (e.g. headless `claude -p`), not worth a log line.
    if (hook.transcript_path && existsSync(dirname(hook.transcript_path))) {
      log(`hook input ${basename(file)}: transcript missing (${hook.transcript_path})`);
    }
    unlinkSync(file);
    return;
  }
  const { record, digest } = await extractSession(hook.transcript_path, { hook, config });
  writeRecord(record);
  unlinkSync(file);
  if (withSummary && !record.summary && worthSummarizing(record)) await addSummary(record, digest, config);
}

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

export async function backfill(opts: {
  config: MarpleConfig;
  withSummary: boolean;
  quiet: boolean;
  forceSummary?: boolean; // regenerate summaries (e.g. after the summary prompt changed); implies re-extraction
}): Promise<Record<string, number>> {
  ensureDirs();
  const stats = { hook_inputs: 0, extracted: 0, fresh: 0, summarized: 0, failed: 0 };
  // A terminal gets a live counter; anything else (a skill's Bash tool, a log) gets one line per stage.
  const tty = !!process.stderr.isTTY;
  const progress = (stage: string, i: number, n: number) => {
    if (opts.quiet) return;
    if (tty) process.stderr.write(`\rmarple: ${stage} ${i}/${n}${i === n ? "\n" : ""}`);
    else if (i === 1) process.stderr.write(`marple: ${stage} ${n} ${stage === "extracting" ? "transcripts" : "sessions"}\n`);
  };
  for (const f of readdirSync(hookInputsDir()).filter((x) => x.endsWith(".json")).sort()) {
    try {
      await runHookInput(join(hookInputsDir(), f), opts.config, false);
      stats.hook_inputs++;
    } catch (e) {
      stats.failed++;
      log(`hook input ${f} failed: ${(e as Error).message}`);
    }
  }
  const toSummarize: { record: SessionRecord; digest: Digest }[] = [];
  const all = listTranscripts(projectsDir());
  for (const [i, t] of all.entries()) {
    progress("extracting", i + 1, all.length);
    try {
      const state = transcriptState(t, readRecord(basename(t, ".jsonl")), opts);
      if (state === "fresh") {
        stats.fresh++;
        continue;
      }
      const { record: extracted, digest } = await extractSession(t, { config: opts.config });
      const record = opts.forceSummary ? { ...extracted, summary: null, corrections: [] } : extracted;
      writeRecord(record);
      if (state !== "needs_summary") stats.extracted++;
      if (opts.withSummary && !record.summary && worthSummarizing(record)) toSummarize.push({ record, digest });
    } catch (e) {
      stats.failed++;
      log(`extract ${t} failed: ${(e as Error).message}`);
    }
  }
  let done = 0;
  await pool(toSummarize, 3, async ({ record, digest }) => {
    const r = await addSummary(record, digest, opts.config);
    if (r.summary) stats.summarized++;
    progress("summarizing", ++done, toSummarize.length);
  });
  return stats;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "hook-input": { type: "string" },
      transcript: { type: "string" },
      all: { type: "boolean", default: false },
      "no-summary": { type: "boolean", default: false },
      quiet: { type: "boolean", default: false },
      print: { type: "boolean", default: false },
      "force-summary": { type: "boolean", default: false },
      interview: { type: "boolean", default: false },
      since: { type: "string" },
      project: { type: "string", multiple: true },
      "min-agent-min": { type: "string", default: "10" },
      max: { type: "string", default: "20" },
      yes: { type: "boolean", default: false },
      reinterview: { type: "boolean", default: false },
    },
  });
  const config = loadConfig();
  // Lets `sync.ts --backfill` find this install from another machine.
  try {
    ensureDirs();
    writeFileSync(join(marpleHome(), "plugin-root"), resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  } catch {
    // best effort
  }
  const withSummary = summaryEnabled(config) && !values["no-summary"];
  if (values["hook-input"]) {
    await runHookInput(values["hook-input"], config, withSummary);
  } else if (values.transcript) {
    const { record, digest } = await extractSession(values.transcript, { config });
    if (values.print) {
      process.stdout.write(JSON.stringify(record, null, 1) + "\n");
      return;
    }
    writeRecord(record);
    const final = withSummary && worthSummarizing(record) ? await addSummary(record, digest, config) : record;
    process.stdout.write(JSON.stringify({ session_id: final.session_id, summary: final.summary?.text ?? null }) + "\n");
  } else if (values.all) {
    const stats = await backfill({ config, withSummary, quiet: values.quiet, forceSummary: values["force-summary"] });
    process.stdout.write(JSON.stringify(stats) + "\n");
    if (values.interview || values.reinterview) {
      const res = await runInterviews({
        redo: values.reinterview,
        since: values.since,
        projects: values.project?.flatMap((p) => p.split(",")),
        minAgentMin: Number(values["min-agent-min"]),
        max: Number(values.max),
        yes: values.yes,
        config,
        quiet: values.quiet,
      });
      process.stdout.write(JSON.stringify(res) + "\n");
    }
  } else {
    process.stderr.write("usage: extract.ts --hook-input FILE | --transcript PATH [--print] | --all [--no-summary] [--force-summary] [--quiet] [--interview [--since D] [--project P] [--min-agent-min N] [--max N] [--reinterview] [--yes]]\n");
    process.exitCode = 2;
  }
}

if (isMain(import.meta.url)) {
  main().catch((e: Error) => {
    log(`extract fatal: ${e.stack ?? e.message}`);
    process.stderr.write(`marple: ${e.message}\n`);
    process.exitCode = 1;
  });
}

