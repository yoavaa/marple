// CLI: pull session records from configured remotes into the local sessions/ (DL#02 "Sync", Q8).
//   node src/sync.ts [--remote NAME] [--backfill] [--full]
// A remote is a command prefix that runs a shell over there, e.g. "~/.coderplex/bin/coder ssh yoav/jay --".
// Only records travel; transcripts stay on their machine.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ensureDirs, isMain, loadConfig, log, marpleHome, readRecord, recordPath, writeJsonAtomic } from "./store.ts";
import type { SessionRecord } from "./types.ts";

export interface Remote {
  name: string;
  exec: string;
}

const NODE_LOOKUP = `NODE=$(command -v node || ls -d "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.local/share/fnm/aliases/default/bin/node /opt/homebrew/bin/node /usr/local/bin/node 2>/dev/null | tail -1)`;

// plugin-root exists only after the extractor ran once there; a fresh install has only Claude Code's own record (DL#04).
const INSTALL_PATH_FALLBACK = `[ -z "$ROOT" ] && [ -x "$NODE" ] && ROOT=$("$NODE" -e 'try{const p=require(process.env.HOME+"/.claude/plugins/installed_plugins.json").plugins;const k=Object.keys(p).find(k=>k.startsWith("marple@"));process.stdout.write(p[k][0].installPath)}catch{}')`;

export const REMOTE_BACKFILL = `${NODE_LOOKUP}
ROOT=$(cat ~/.marple/plugin-root 2>/dev/null)
${INSTALL_PATH_FALLBACK}
if [ -z "$ROOT" ] || [ ! -x "$NODE" ]; then echo '{"error":"marple not installed or node missing on remote"}'; exit 0; fi
"$NODE" "$ROOT/src/extract.ts" --all --quiet`;

function expand(exec: string): string {
  return exec.replace(/^~(?=\/)/, homedir());
}

// Runs `script` with bash on the remote (fed over stdin) and returns stdout as a Buffer.
export function remoteRun(remote: Remote, script: string, timeoutMs = 600_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", ["-c", `${expand(remote.exec)} bash -l -s`], { stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`${remote.name}: timed out`));
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => chunks.push(d));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`${remote.name}: exit ${code}: ${err.trim().split("\n").slice(-3).join(" | ")}`));
    });
    child.stdin.end(script);
  });
}

function untar(buf: Buffer, dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", ["-xzf", "-", "-C", dir], { stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`tar: ${err.trim()}`))));
    child.stdin.end(buf);
  });
}

const stampPath = (name: string) => join(marpleHome(), "remotes", `${name}.stamp`);

export function isValidRecord(x: unknown, file: string): x is SessionRecord {
  const r = x as SessionRecord;
  return !!r && r.schema === 1 && typeof r.session_id === "string" && `${r.session_id}.json` === file && !!r.context && !!r.time;
}

export async function syncRemote(remote: Remote, opts: { backfill?: boolean; full?: boolean } = {}): Promise<Record<string, number | string>> {
  ensureDirs();
  const stats: Record<string, number | string> = { remote: remote.name, pulled: 0, updated: 0, skipped: 0, conflicts: 0, invalid: 0 };
  if (opts.backfill) {
    const out = await remoteRun(remote, REMOTE_BACKFILL);
    stats.remote_backfill = out.toString().trim().split("\n").pop() ?? "";
  }
  const since = !opts.full && existsSync(stampPath(remote.name)) ? Number(readFileSync(stampPath(remote.name), "utf8").trim()) : 0;
  const remoteNow = Number((await remoteRun(remote, "date +%s")).toString().trim());
  if (!Number.isFinite(remoteNow)) throw new Error(`${remote.name}: could not read remote clock`);
  // -newermt @epoch is GNU find; the margin covers clock skew and writes racing the stamp.
  const tgz = await remoteRun(
    remote,
    `cd ~/.marple/sessions 2>/dev/null || { tar -czf - -T /dev/null; exit 0; }
find . -maxdepth 1 -name '*.json' -newermt @${Math.max(0, since - 120)} -print0 | tar --null -T - -czf -`,
  );
  const tmp = mkdtempSync(join(tmpdir(), "marple-sync-"));
  try {
    await untar(tgz, tmp);
    for (const f of readdirSync(tmp)) {
      if (!f.endsWith(".json")) continue;
      let rec: unknown;
      try {
        rec = JSON.parse(readFileSync(join(tmp, f), "utf8"));
      } catch {
        stats.invalid = (stats.invalid as number) + 1;
        continue;
      }
      if (!isValidRecord(rec, f)) {
        stats.invalid = (stats.invalid as number) + 1;
        log(`sync ${remote.name}: invalid record ${f}`);
        continue;
      }
      const local = readRecord(rec.session_id);
      if (local && local.synced_from !== remote.name) {
        stats.conflicts = (stats.conflicts as number) + 1;
        log(`sync ${remote.name}: ${f} already exists locally (from ${local.synced_from ?? "this machine"}); kept local`);
        continue;
      }
      if (local && local.extracted_at === rec.extracted_at && JSON.stringify(local.summary) === JSON.stringify(rec.summary)) {
        stats.skipped = (stats.skipped as number) + 1;
        continue;
      }
      writeJsonAtomic(recordPath(rec.session_id), { ...rec, synced_from: remote.name });
      stats[local ? "updated" : "pulled"] = (stats[local ? "updated" : "pulled"] as number) + 1;
    }
    writeFileSync(stampPath(remote.name), String(remoteNow));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return stats;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      remote: { type: "string" },
      backfill: { type: "boolean", default: false },
      full: { type: "boolean", default: false },
    },
  });
  const remotes = (loadConfig().remotes ?? []).filter((r) => !values.remote || r.name === values.remote);
  if (!remotes.length) {
    process.stdout.write(JSON.stringify({ remotes: 0, note: "no remotes in ~/.marple/config.json" }) + "\n");
    return;
  }
  for (const r of remotes) {
    try {
      process.stdout.write(JSON.stringify(await syncRemote(r, values)) + "\n");
    } catch (e) {
      log(`sync ${r.name} failed: ${(e as Error).message}`);
      process.stdout.write(JSON.stringify({ remote: r.name, error: (e as Error).message }) + "\n");
    }
  }
}

if (isMain(import.meta.url)) {
  main().catch((e: Error) => {
    process.stderr.write(`marple sync: ${e.message}\n`);
    process.exitCode = 1;
  });
}
