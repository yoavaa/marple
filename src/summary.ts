// Session summary + correction summaries from one small model call (DL#02 Q1, Q10).
// The digest lives only in memory and in the child's stdin; only generated text is stored.
import type { Digest } from "./metrics.ts";
import type { Category, Correction, FrictionEvent, MarpleConfig, SessionRecord, Summary } from "./types.ts";
import { MINIMAL_FLAGS, runClaude } from "./claude.ts";

const SYSTEM =
  "You write short, factual metadata about coding-agent sessions for a velocity metrics tool. " +
  "Never include personal names, secrets, tokens, URLs or file paths. Commands and tool names are fine.";

const INSTRUCTION = `From the session digest on stdin:
1. "summary": one sentence, at most 25 words, saying what the session was about and its outcome.
2. "corrections": for each numbered candidate, decide whether the human was correcting or redirecting the agent.
   If yes, summarize the rule or redirection abstractly in at most 15 words, keeping concrete commands
   (e.g. "run yarn confirm before pushing"), and set "cat":
   L = a process rule or convention the agent should already follow; E = scope or steering change;
   D = the agent's approach or theory was wrong.`;

export const SUMMARY_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    corrections: {
      type: "array",
      items: {
        type: "object",
        properties: {
          index: { type: "integer" },
          is_correction: { type: "boolean" },
          summary: { type: "string" },
          cat: { type: "string", enum: ["L", "E", "D"] },
        },
        required: ["index", "is_correction", "summary", "cat"],
      },
    },
  },
  required: ["summary", "corrections"],
};

export function buildDigest(rec: SessionRecord, d: Digest): string {
  const top = rec.friction.filter((f) => f.kind !== "correction").slice(0, 8).map((f) => `${f.kind} ${f.sig} (x${f.n}, ${f.s}s)`);
  const lines = [
    `project: ${rec.context.project}`,
    `title: ${d.title ?? "-"}`,
    `PRs: ${rec.output.prs.length}; files edited: ${rec.output.files_edited} (${d.fileTypes.join(", ") || "-"})`,
    `agent minutes: ${Math.round(rec.time.agent_s / 60)}`,
    "first prompts:",
    ...d.prompts.map((p, i) => `${i + 1}. ${p.replace(/\s+/g, " ")}`),
    "top friction:",
    ...top,
    "candidate corrections:",
    ...(d.correctionCandidates.length ? d.correctionCandidates.map((c, i) => `[${i}] ${c.text.replace(/\s+/g, " ")}`) : ["(none)"]),
  ];
  return lines.join("\n");
}

interface SummaryOut {
  summary: string;
  corrections: { index: number; is_correction: boolean; summary: string; cat: "L" | "E" | "D" }[];
}

export async function summarize(
  rec: SessionRecord,
  d: Digest,
  config: MarpleConfig,
): Promise<{ summary: Summary; corrections: Correction[] }> {
  const model = config.summary?.model ?? "haiku";
  const res = await runClaude(
    ["--model", model, "--system-prompt", SYSTEM, ...MINIMAL_FLAGS, "--json-schema", JSON.stringify(SUMMARY_SCHEMA), INSTRUCTION],
    buildDigest(rec, d),
    90_000,
  );
  const out = res.structured as SummaryOut | null;
  if (!out || typeof out.summary !== "string") throw new Error("summary: no structured output");
  const corrections: Correction[] = (out.corrections ?? [])
    .filter((c) => c.is_correction && d.correctionCandidates[c.index])
    .map((c) => ({ summary: c.summary.trim(), cat: c.cat as Category, at: d.correctionCandidates[c.index].at }));
  return {
    summary: { text: out.summary.trim(), model: res.model, tokens: res.tokens, at: new Date().toISOString() },
    corrections,
  };
}

// Correction friction events are derived from the stored summaries, so they survive re-extraction.
export function withCorrectionFriction(friction: FrictionEvent[], corrections: Correction[]): FrictionEvent[] {
  const rest = friction.filter((f) => f.kind !== "correction");
  const byKey = new Map<string, FrictionEvent>();
  for (const c of corrections) {
    const k = `${c.cat}\u0000${c.summary.toLowerCase()}`;
    const e = byKey.get(k);
    if (e) e.n++;
    else byKey.set(k, { kind: "correction", sig: c.summary.toLowerCase(), cat: c.cat, n: 1, s: 0 });
  }
  return [...rest, ...byKey.values()];
}
