import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { richSession, workspace } from "./fixtures.ts";
import { backfill, transcriptState, EXTRACTOR_VERSION } from "../src/extract.ts";
import { cleanupPeriodDays, readRecord, writeRecord } from "../src/store.ts";
import { status } from "../src/status.ts";
import type { SessionRecord } from "../src/types.ts";

function useWorkspace() {
  const ws = workspace();
  process.env.MARPLE_HOME = ws.home;
  process.env.MARPLE_CLAUDE_PROJECTS = ws.projects;
  process.env.MARPLE_CLAUDE_SETTINGS = join(ws.home, "..", "settings.json");
  return ws;
}

const ID = "77777777-7777-4777-8777-777777777777";

test("DL#04 transcriptState: new → fresh, needs_summary, stale by mtime / version / force", async () => {
  const ws = useWorkspace();
  const p = ws.write("-w-demo", ID, richSession().main);
  assert.equal(transcriptState(p, null, { withSummary: true }), "new");

  await backfill({ config: {}, withSummary: false, quiet: true });
  const r = readRecord(ID)!;
  assert.equal(transcriptState(p, r, { withSummary: false }), "fresh");
  assert.equal(transcriptState(p, r, { withSummary: true }), "needs_summary", "interactive record with no summary");
  assert.equal(transcriptState(p, r, { withSummary: false, forceSummary: true }), "stale");
  assert.equal(transcriptState(p, { ...r, extractor_version: EXTRACTOR_VERSION - 1 }, { withSummary: false }), "stale");

  const later = new Date(r.transcript_mtime + 60_000);
  utimesSync(p, later, later);
  assert.equal(transcriptState(p, r, { withSummary: false }), "stale", "the session grew");
});

test("DL#04 cleanupPeriodDays: unset, set, unreadable", () => {
  useWorkspace();
  const f = process.env.MARPLE_CLAUDE_SETTINGS!;
  assert.equal(cleanupPeriodDays(), null, "no settings file");
  writeFileSync(f, JSON.stringify({ model: "opus" }));
  assert.equal(cleanupPeriodDays(), null);
  writeFileSync(f, JSON.stringify({ cleanupPeriodDays: 365 }));
  assert.equal(cleanupPeriodDays(), 365);
  writeFileSync(f, "{ not json");
  assert.equal(cleanupPeriodDays(), null);
});

test("DL#04 status: hook health, transcript states, records, retention, remotes", async () => {
  const ws = useWorkspace();
  const p = ws.write("-w-demo", ID, richSession().main);
  const hourAgo = new Date(Date.now() - 3600_000);
  utimesSync(p, hourAgo, hourAgo); // older than the active window
  const fresh = status();
  assert.equal(fresh.transcripts.on_disk, 1);
  assert.equal(fresh.transcripts.new, 1);
  assert.equal(fresh.transcripts.summary_tokens_estimate, 1000);
  assert.equal(fresh.hook.last_hook_record, null);
  assert.equal(fresh.retention.ok, false);
  assert.equal(fresh.records.total, 0);
  assert.ok(fresh.warnings.some((w) => /hook has not recorded/.test(w)));
  assert.ok(fresh.warnings.some((w) => /cleanupPeriodDays/.test(w)));
  assert.equal(fresh.node.ok, true);

  // import, then mark the record as written by the hook; add a synced record and a remote
  process.env.MARPLE_NO_SUMMARY = "1";
  await backfill({ config: {}, withSummary: false, quiet: true });
  const r = readRecord(ID)!;
  writeRecord({ ...r, source: "hook" });
  const synced: SessionRecord = { ...r, session_id: "88888888-8888-4888-8888-888888888888", synced_from: "coder", source: "hook",
    context: { ...r.context, env: "coder" } };
  writeRecord(synced);
  writeFileSync(join(ws.home, "config.json"), JSON.stringify({ remotes: [{ name: "coder", exec: "ssh x --" }] }));
  mkdirSync(join(ws.home, "remotes"), { recursive: true });
  writeFileSync(join(ws.home, "remotes", "coder.stamp"), "1766800000");
  writeFileSync(process.env.MARPLE_CLAUDE_SETTINGS!, JSON.stringify({ cleanupPeriodDays: 365 }));

  const s = status();
  assert.equal(s.transcripts.new, 0);
  assert.equal(s.transcripts.fresh, 1, "summaries are off in this test, so the record is complete");
  assert.equal(s.records.total, 2);
  assert.equal(s.records.local, 1);
  assert.deepEqual(s.records.synced, { coder: 1 });
  assert.equal(s.hook.last_hook_record, r.time.end, "only local hook records count");
  assert.deepEqual(s.records.by_project_env.map((x) => [x.env, x.sessions]).sort(), [["coder", 1], ["laptop", 1]].sort());
  assert.equal(s.retention.ok, true);
  assert.deepEqual(s.remotes, [{ name: "coder", last_sync: new Date(1766800000 * 1000).toISOString() }]);
  assert.equal(s.warnings.length, 0, s.warnings.join("; "));

  // the hook's own failure signals
  mkdirSync(join(ws.home, "hook-inputs"), { recursive: true });
  writeFileSync(join(ws.home, "hook-inputs", "1-2.json"), "{}");
  appendFileSync(join(ws.home, "marple.log"), "2026-12-26T10:00:00Z hook: node not found; input kept for --all: x\n");
  const bad = status();
  assert.equal(bad.hook.pending_inputs, 1);
  assert.deepEqual(bad.hook.node_not_found, { count: 1, last: "2026-12-26T10:00:00Z" });
  assert.equal(bad.warnings.length, 2);
  delete process.env.MARPLE_NO_SUMMARY;
});

test("DL#04 status CLI prints one JSON object", async () => {
  const ws = useWorkspace();
  const { execFileSync } = await import("node:child_process");
  const out = execFileSync(process.execPath, ["src/status.ts"], { env: { ...process.env, MARPLE_HOME: ws.home } }).toString();
  const s = JSON.parse(out);
  assert.equal(typeof s.plugin_root, "string");
  assert.equal(s.transcripts.on_disk, 0);
  assert.equal(readFileSync(join(s.plugin_root, "package.json"), "utf8").includes('"name": "marple"'), true);
});

test("DL#04 remote backfill on a fresh install: no plugin-root, found through installed_plugins.json", async () => {
  const { REMOTE_BACKFILL, remoteRun } = await import("../src/sync.ts");
  const { mkdtempSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const home = mkdtempSync(join(tmpdir(), "marple-remote-"));
  // a "remote" is any command prefix; this one is a shell on this machine with its own empty HOME
  const remote = { name: "fake", exec: `env -u MARPLE_HOME -u MARPLE_CLAUDE_PROJECTS -u MARPLE_CLAUDE_SETTINGS HOME=${home}` };
  const run = async () => JSON.parse((await remoteRun(remote, REMOTE_BACKFILL, 60_000)).toString().trim().split("\n").pop()!);

  assert.deepEqual(await run(), { error: "marple not installed or node missing on remote" });

  mkdirSync(join(home, ".claude", "plugins"), { recursive: true });
  writeFileSync(join(home, ".claude", "plugins", "installed_plugins.json"),
    JSON.stringify({ version: 2, plugins: { "marple@marple": [{ scope: "user", installPath: process.cwd() }] } }));
  const out = await run();
  assert.equal(out.failed, 0, JSON.stringify(out));
  assert.equal(typeof out.fresh, "number");
  assert.equal(readFileSync(join(home, ".marple", "plugin-root"), "utf8"), process.cwd(), "the first run writes plugin-root");
  assert.equal(existsSync(join(home, ".marple", "sessions")), true);
});

test("DL#04 status: transcripts written in the last minutes are active, not work to do", async () => {
  const ws = useWorkspace();
  process.env.MARPLE_NO_SUMMARY = "1";
  const p = ws.write("-w-demo", ID, richSession().main); // mtime = now: a running session
  const s1 = status();
  assert.equal(s1.transcripts.new, 0);
  assert.equal(s1.transcripts.active, 1);
  assert.equal(s1.transcripts.summary_tokens_estimate, 0);

  await backfill({ config: {}, withSummary: false, quiet: true });
  const later = new Date(Date.now() + 1000);
  utimesSync(p, later, later); // the running session grew after its import
  const s2 = status();
  assert.deepEqual([s2.transcripts.stale, s2.transcripts.active, s2.transcripts.fresh], [0, 1, 0]);

  const old = new Date(Date.now() - 3600_000);
  utimesSync(p, old, old);
  assert.equal(status().transcripts.fresh, 1, "an old, imported transcript is fresh");
  delete process.env.MARPLE_NO_SUMMARY;
});

test("DL#04 backfill progress: no carriage-return spam when stderr is not a terminal", async () => {
  const ws = useWorkspace();
  for (const id of ["99999999-9999-4999-8999-999999999991", "99999999-9999-4999-8999-999999999992"]) {
    ws.write("-w-demo", id, richSession().main);
  }
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(process.execPath, ["src/extract.ts", "--all"], {
    env: { ...process.env, MARPLE_HOME: ws.home, MARPLE_CLAUDE_PROJECTS: ws.projects, MARPLE_NO_SUMMARY: "1" },
  });
  const err = r.stderr.toString();
  assert.equal(err.includes("\r"), false, JSON.stringify(err));
  assert.equal(err.trim(), "marple: extracting 2 transcripts");
});
