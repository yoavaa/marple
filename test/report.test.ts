import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregate, renderMarkdown } from "../src/report.ts";
import type { FrictionEvent, SessionRecord } from "../src/types.ts";

let n = 0;
function rec(o: {
  project?: string;
  env?: string;
  prs?: number;
  agentS?: number;
  input?: number;
  output?: number;
  interactive?: boolean;
  prompts?: number;
  friction?: FrictionEvent[];
  bash?: Partial<SessionRecord["tools"]["bash_s"]>;
  start?: string;
  summary?: string;
  commands?: Record<string, number>;
}): SessionRecord {
  const id = `${String(++n).padStart(8, "0")}-0000-4000-8000-000000000000`;
  return {
    schema: 1,
    session_id: id,
    transcript_path: `/t/${id}.jsonl`,
    extracted_at: "2026-12-24T00:00:00Z",
    transcript_mtime: 0,
    extractor_version: 10,
    source: "backfill",
    synced_from: null,
    end_reasons: [],
    context: { cwd: null, repo: null, project: o.project ?? "jay", branch: null, host: "h", env: o.env ?? "laptop", claude_version: null },
    entrypoint: o.interactive === false ? "sdk-ts" : "cli",
    is_interactive: o.interactive !== false,
    summary: o.summary ? { text: o.summary, model: "m", tokens: { input: 700, output: 60 }, at: "" } : null,
    corrections: [],
    interview: null,
    time: { start: o.start ?? "2026-12-10T10:00:00Z", end: null, wall_s: 0, active_s: 0, agent_s: o.agentS ?? 3600, model_step_median_s: 3 },
    tokens: { input: { fresh: 0, cache_read: o.input ?? 1e6, cache_write: 0 }, output: o.output ?? 1e4, by_model: {} },
    context_tokens: { median: 100_000, p90: 150_000 },
    interaction: { human_prompts: o.prompts ?? 5, interrupts: 0, ask_user: 0, compactions: 0 },
    tools: {
      calls: 0, errors: 0, error_s: 0,
      bash_s: { test: 0, build: 0, install: 0, ci: 0, explore: 0, other: 0, ...o.bash },
      by_name: {}, outliers_over_900s: 0, slowest: [],
    },
    output: { prs: Array.from({ length: o.prs ?? 0 }, (_, i) => ({ repo: "o/r", number: n * 100 + i })), files_edited: 0, subagents: 0 },
    friction: o.friction ?? [],
    commands: o.commands ?? {},
    unknown_types: {},
    bad_lines: 0,
  };
}

const f = (kind: FrictionEvent["kind"], sig: string, s: number, cat: FrictionEvent["cat"] = "A", nn = 1): FrictionEvent => ({ kind, sig, cat, n: nn, s });

test("KPIs: deliverables = max(PRs,1) per session; tokens per PR and per agent hour", () => {
  const d = aggregate([
    rec({ prs: 2, agentS: 3600, input: 4e6, output: 2e4, bash: { test: 1800 } }),
    rec({ prs: 0, agentS: 1800, input: 2e6, output: 1e4 }), // exploration: counts as one deliverable
    rec({ interactive: false, prs: 5 }), // excluded by default
    rec({ prompts: 0, agentS: 0 }), // empty: excluded
  ]);
  assert.equal(d.scope.sessions, 2);
  assert.deepEqual(d.scope.excluded, { "non-interactive (sdk-ts)": 1, "empty (no prompts, no agent time)": 1 });
  const k = d.kpis[0];
  assert.equal(k.deliverables, 3);
  assert.equal(k.unique_prs, 2);
  assert.equal(k.agent_h_per_pr, 0.5); // 1.5h / 3
  assert.equal(k.input_per_pr, 2e6);
  assert.equal(k.output_per_pr, 1e4);
  assert.equal(k.input_per_agent_h, 4e6);
  assert.equal(k.time_share.test, 33);
  assert.equal(k.time_share.model_and_other, 67);
});

test("papercuts group across sessions; overlay kinds are not summed; corrections listed", () => {
  const d = aggregate([
    rec({ project: "jay", friction: [f("rerun", "yarn vitest run", 100, "B", 3), f("cold_start", "install/build before first edit", 200), f("correction", "run yarn confirm before pushing", 0, "L")] }),
    rec({ project: "jay", friction: [f("rerun", "yarn vitest run", 50, "B", 2), f("correction", "run yarn confirm before pushing", 0, "L")] }),
    rec({ project: "wix", friction: [f("slow_cmd", "yarn build", 400), f("ask_user", "agent asked the user", 900, "E")] }),
  ]);
  const rerun = d.papercuts_by_time.find((p) => p.kind === "rerun")!;
  assert.deepEqual([rerun.total_s, rerun.n, rerun.sessions, rerun.projects], [150, 5, 2, ["jay"]]);
  assert.equal(d.papercuts_by_time[0].sig, "yarn build");
  assert.equal(d.papercuts_by_time.some((p) => p.kind === "cold_start" || p.kind === "ask_user"), false);
  assert.equal(d.papercuts_by_sessions.some((p) => p.kind === "cold_start"), true, "overlays still rank by sessions");
  assert.deepEqual(d.corrections, [{ summary: "run yarn confirm before pushing", cat: "L", n: 2, sessions: 2, projects: ["jay"] }]);
  const jay = d.categories.find((c) => c.project === "jay")!;
  assert.deepEqual(jay.by_cat.B, { min: 3, sessions: 2 });
  assert.equal(jay.by_cat.A, undefined, "cold_start excluded from category totals");
});

test("filters and markdown", () => {
  const all = [
    rec({ project: "jay", env: "laptop", start: "2026-11-01T00:00:00Z" }),
    rec({ project: "jay", env: "coder", summary: "Did a thing." }),
    rec({ project: "wix", env: "coder" }),
  ];
  assert.equal(aggregate(all, { since: "2026-12-01" }).scope.sessions, 2);
  assert.equal(aggregate(all, { projects: ["jay"] }).scope.sessions, 2);
  assert.equal(aggregate(all, { envs: ["coder"] }).scope.sessions, 2);
  const md = renderMarkdown(aggregate(all));
  assert.match(md, /## KPIs/);
  assert.match(md, /\| jay \| coder \|/);
  assert.match(md, /summaries for 1 sessions used 1k input/);
});

test("recurring commands: same workaround in 3+ sessions surfaces; plain git is ignored", () => {
  const ws = { "ln -s $<path> <path>": 1, "git status": 5 };
  const d = aggregate([rec({ commands: ws }), rec({ commands: ws }), rec({ commands: ws, project: "dm" }), rec({ commands: { "yarn build": 1 } })]);
  assert.deepEqual(d.recurring_commands.map((c) => [c.sig, c.sessions, c.projects]), [["ln -s $<path> <path>", 3, ["dm", "jay"]]]);
});

test("DL#03 access section: auth friction and interview access issues", () => {
  const withIv = rec({ friction: [f("auth", "coderplex-ctl setup ask browser --title <str>", 500, "J", 2)] });
  withIv.interview = {
    outcome: "shipped", blockers: [], one_fix: "", missing_knowledge: "", repeated_rules: [], model: "m", tokens: { input: 0, output: 0 }, at: "",
    access_issues: [{ tool: "Wix CLI", kind: "missing_credential", resolved_by: "user", minutes_lost: 150, summary: "site token" }],
  };
  const d = aggregate([withIv, rec({ friction: [f("auth", "mcp-s-cli check-auth", 2, "J")] })]);
  assert.deepEqual(d.access.friction.map((p) => p.sig), ["coderplex-ctl setup ask browser --title <str>", "mcp-s-cli check-auth"]);
  assert.deepEqual(d.access.interview_issues.map((i) => [i.tool, i.sessions, i.user_resolved, i.minutes]), [["Wix CLI", 1, 1, 150]]);
  assert.match(renderMarkdown(d), /## Access: logins, credentials, permissions/);
});

test("html: report markdown renders tables, lists, quotes and escapes", async () => {
  const { markdownToHtml, page } = await import("../src/html.ts");
  const md = "# Marple report: x\n> *Named after Miss Marple*\n\n## KPIs\n| a | b |\n|---|---|\n| `x\\|y` | **2** <script> |\n\n- one\n  more\n- two\n";
  const { title, body } = markdownToHtml(md);
  assert.equal(title, "Marple report: x");
  assert.match(body, /<table>.*<th>a<\/th>.*<code>x\|y<\/code>.*<strong>2<\/strong> &lt;script&gt;/s);
  assert.match(body, /<blockquote><em>Named after Miss Marple<\/em><\/blockquote>/);
  assert.match(body, /<ul><li>one<br>more<\/li><li>two<\/li><\/ul>/);
  assert.match(page(md), /<!doctype html>/);
});
