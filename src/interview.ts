// Optional one-off agent interview over old sessions (DL#02 Q2 "Interview").
// Resumes a fork of each session with no tools and asks for a structured retro. Answers are
// generated summaries (never quotes) and are hypotheses, not measurements.
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { runClaude } from "./claude.ts";
import { listRecords, log, readRecord, writeRecord } from "./store.ts";
import type { Interview, MarpleConfig, SessionRecord } from "./types.ts";

export const INTERVIEW_SCHEMA = {
  type: "object",
  properties: {
    outcome: { type: "string", enum: ["shipped", "partial", "abandoned", "exploration"] },
    blockers: {
      type: "array",
      maxItems: 3,
      items: {
        type: "object",
        properties: {
          summary: { type: "string" },
          cat: { type: "string", enum: ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L"] },
          minutes_lost: { type: "number" },
          evidence: { type: "string" },
        },
        required: ["summary", "cat", "minutes_lost", "evidence"],
      },
    },
    one_fix: { type: "string" },
    missing_knowledge: { type: "string" },
    repeated_rules: { type: "array", items: { type: "string" } },
    access_issues: {
      type: "array",
      items: {
        type: "object",
        properties: {
          tool: { type: "string" },
          kind: { type: "string", enum: ["missing_login", "expired", "missing_credential", "missing_permission", "network_or_vpn"] },
          resolved_by: { type: "string", enum: ["agent", "user", "unresolved"] },
          minutes_lost: { type: "number" },
          summary: { type: "string" },
        },
        required: ["tool", "kind", "resolved_by", "minutes_lost", "summary"],
      },
    },
  },
  required: ["outcome", "blockers", "one_fix", "missing_knowledge", "repeated_rules", "access_issues"],
};

const PROMPT = `Session retrospective for a velocity metrics tool. Answer only from what happened in this
session. Summarize; never quote; no personal names, secrets, URLs or file paths (commands and tool
names are fine). Do not continue the original task.
- outcome: shipped | partial | abandoned | exploration
- blockers: the top 3 things that slowed this session or wasted time, each with a category
  (A slow verify loop, B broken/flaky env or tooling, C discoverability, D wrong approach/rework,
  E spec/steering, F external waits, G cross-repo, H context loss, J auth/access,
  K parallel-session contention, L a process rule the human had to repeat, I other),
  an honest estimate of minutes lost, and short evidence (≤20 words: which command or moment).
- one_fix: the one change to the repo, environment or docs that would have saved the most time (≤25 words).
- missing_knowledge: what you had to discover that should have been written down (≤25 words).
- repeated_rules: rules the human had to tell you more than once (≤15 words each), or [].
- access_issues: every time a tool or service needed a login, token, credential, permission or VPN
  that was missing, expired or wrong — including ones that surfaced indirectly (a 404 or empty result
  that turned out to be missing access). For each: tool, kind (missing_login | expired |
  missing_credential | missing_permission | network_or_vpn), resolved_by (agent | user | unresolved:
  "user" when the human had to log in, grant or provide something), minutes_lost, and a ≤20-word
  summary with no secrets. [] if none.`;

export interface InterviewOptions {
  redo?: boolean; // --reinterview: ask again even if the session already has an interview
  since?: string;
  projects?: string[];
  minAgentMin: number;
  max: number;
  yes: boolean;
  config: MarpleConfig;
  quiet?: boolean;
}

export function selectForInterview(all: SessionRecord[], o: Omit<InterviewOptions, "yes" | "config">): SessionRecord[] {
  return all
    .filter(
      (r) =>
        !r.synced_from &&
        (o.redo || !r.interview) &&
        r.is_interactive &&
        r.time.agent_s >= o.minAgentMin * 60 &&
        (!o.since || (r.time.start ?? "") >= o.since) &&
        (!o.projects?.length || o.projects.includes(r.context.project)) &&
        existsSync(r.transcript_path),
    )
    .sort((a, b) => b.time.agent_s - a.time.agent_s)
    .slice(0, o.max);
}

// Cold cache: each interview re-reads roughly the session's late context once, plus ~1.5k output.
export const estimateTokens = (r: SessionRecord): number => Math.max(r.context_tokens.p90, r.context_tokens.median) + 3000;

export async function runInterviews(o: InterviewOptions): Promise<Record<string, unknown>> {
  const picked = selectForInterview(listRecords(), o);
  const byProject: Record<string, { sessions: number; est_input_tokens: number }> = {};
  for (const r of picked) {
    const p = (byProject[r.context.project] ??= { sessions: 0, est_input_tokens: 0 });
    p.sessions++;
    p.est_input_tokens += estimateTokens(r);
  }
  const estimate = { sessions: picked.length, est_input_tokens: picked.reduce((n, r) => n + estimateTokens(r), 0), by_project: byProject };
  if (!o.yes || picked.length === 0) return { dry_run: true, ...estimate, note: "re-run with --yes to interview these sessions" };

  const model = o.config.interview?.model ?? "sonnet";
  let done = 0;
  let failed = 0;
  const used = { input: 0, output: 0 };
  for (const r of picked) {
    try {
      const res = await runClaude(
        ["--resume", r.session_id, "--fork-session", "--model", model, "--tools", "", "--strict-mcp-config",
          "--disable-slash-commands", "--json-schema", JSON.stringify(INTERVIEW_SCHEMA), PROMPT],
        "",
        300_000,
        r.context.cwd && existsSync(r.context.cwd) ? r.context.cwd : tmpdir(),
      );
      const a = res.structured as Omit<Interview, "model" | "tokens" | "at"> | null;
      if (!a || !Array.isArray(a.blockers)) throw new Error("no structured interview answer");
      const fresh = readRecord(r.session_id) ?? r;
      writeRecord({
        ...fresh,
        interview: {
          ...a,
          blockers: a.blockers.slice(0, 3),
          access_issues: a.access_issues ?? [],
          model: res.model,
          tokens: res.tokens,
          at: new Date().toISOString(),
        },
      });
      used.input += res.tokens.input;
      used.output += res.tokens.output;
      done++;
    } catch (e) {
      failed++;
      log(`interview ${r.session_id} failed: ${(e as Error).message}`);
    }
    if (!o.quiet) process.stderr.write(`\rmarple: interviewed ${done + failed}/${picked.length}`);
  }
  if (!o.quiet) process.stderr.write("\n");
  return { ...estimate, interviewed: done, failed, tokens_used: used };
}
