// Streaming reader for Claude Code JSONL transcripts. Transcripts can exceed 100 MB, so
// records are yielded one at a time and never collected.
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { basename, dirname, join } from "node:path";

// Loose view of a transcript record: only the fields marple reads. Unknown shapes are tolerated.
export interface TRecord {
  type?: string;
  subtype?: string;
  timestamp?: string;
  sessionId?: string;
  entrypoint?: string;
  cwd?: string;
  gitBranch?: string;
  version?: string;
  isMeta?: boolean;
  durationMs?: number;
  aiTitle?: string;
  customTitle?: string;
  prRepository?: string;
  prNumber?: number;
  origin?: { kind?: string };
  message?: {
    id?: string;
    model?: string;
    role?: string;
    content?: string | ContentBlock[];
    usage?: Usage;
  };
}

export interface ContentBlock {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  is_error?: boolean;
  content?: string | { type?: string; text?: string }[];
}

export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface ReadStats {
  bad: number;
}

export async function* readTranscript(path: string, stats: ReadStats): AsyncGenerator<TRecord> {
  const rl = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as unknown;
      if (rec && typeof rec === "object") yield rec as TRecord;
      else stats.bad++;
    } catch {
      stats.bad++; // typically a truncated last line of a session killed mid-write
    }
  }
}

// `<dir>/<id>.jsonl` keeps subagent transcripts in `<dir>/<id>/subagents/*.jsonl`.
export function subagentFiles(transcriptPath: string): string[] {
  const dir = join(dirname(transcriptPath), basename(transcriptPath, ".jsonl"), "subagents");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .sort()
    .map((f) => join(dir, f));
}

// Newest mtime across the transcript and its subagents; a record older than this is stale.
export function transcriptMtime(transcriptPath: string): number {
  let m = statSync(transcriptPath).mtimeMs;
  for (const f of subagentFiles(transcriptPath)) m = Math.max(m, statSync(f).mtimeMs);
  return Math.floor(m);
}

export function listTranscripts(projectsDir: string): string[] {
  if (!existsSync(projectsDir)) return [];
  const out: string[] = [];
  for (const d of readdirSync(projectsDir)) {
    const dir = join(projectsDir, d);
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of entries) if (f.endsWith(".jsonl")) out.push(join(dir, f));
  }
  return out.sort();
}

export function textOf(content: ContentBlock["content"] | string | undefined): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n");
  return "";
}
