// ~/.marple layout: sessions/<id>.json, hook-inputs/, reports/, remotes/, config.json, marple.log.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync, appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MarpleConfig, SessionRecord } from "./types.ts";

export const marpleHome = (): string => process.env.MARPLE_HOME ?? join(homedir(), ".marple");
export const projectsDir = (): string => process.env.MARPLE_CLAUDE_PROJECTS ?? join(homedir(), ".claude", "projects");
export const claudeSettingsPath = (): string => process.env.MARPLE_CLAUDE_SETTINGS ?? join(homedir(), ".claude", "settings.json");
export const sessionsDir = (): string => join(marpleHome(), "sessions");
export const hookInputsDir = (): string => join(marpleHome(), "hook-inputs");

export function ensureDirs(): void {
  for (const d of [sessionsDir(), hookInputsDir(), join(marpleHome(), "reports"), join(marpleHome(), "remotes")]) {
    mkdirSync(d, { recursive: true });
  }
}

export function log(msg: string): void {
  try {
    mkdirSync(marpleHome(), { recursive: true });
    appendFileSync(join(marpleHome(), "marple.log"), `${new Date().toISOString()} ${msg}\n`);
  } catch {
    // logging must never break extraction
  }
}

export function loadConfig(): MarpleConfig {
  const f = join(marpleHome(), "config.json");
  if (!existsSync(f)) return {};
  try {
    return JSON.parse(readFileSync(f, "utf8")) as MarpleConfig;
  } catch (e) {
    log(`config.json unreadable: ${(e as Error).message}`);
    return {};
  }
}

// Claude Code deletes transcripts older than this (default 30 when unset); null when unset or unreadable.
export function cleanupPeriodDays(): number | null {
  try {
    const f = claudeSettingsPath();
    if (!existsSync(f)) return null;
    const v = (JSON.parse(readFileSync(f, "utf8")) as { cleanupPeriodDays?: unknown }).cleanupPeriodDays;
    return typeof v === "number" ? v : null;
  } catch {
    return null;
  }
}

export function recordPath(sessionId: string): string {
  return join(sessionsDir(), `${sessionId}.json`);
}

export function readRecord(sessionId: string): SessionRecord | null {
  const f = recordPath(sessionId);
  if (!existsSync(f)) return null;
  try {
    return JSON.parse(readFileSync(f, "utf8")) as SessionRecord;
  } catch {
    return null;
  }
}

// Atomic: parallel sessions and a concurrent report never see a half-written file.
export function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 1));
  renameSync(tmp, path);
}

export function writeRecord(rec: SessionRecord): void {
  ensureDirs();
  writeJsonAtomic(recordPath(rec.session_id), rec);
}

export function listRecords(dir = sessionsDir()): SessionRecord[] {
  if (!existsSync(dir)) return [];
  const out: SessionRecord[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    try {
      out.push(JSON.parse(readFileSync(join(dir, f), "utf8")) as SessionRecord);
    } catch {
      log(`unreadable record ${f}`);
    }
  }
  return out;
}

// True when the module at `url` is the script node was started with (import.meta.main needs Node ≥ 24.2).
export const isMain = (url: string): boolean =>
  !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url));
