// CLI: SessionRecords → KPI, time, papercut, category and outlier tables (DL#02 "Report skill" step 2).
// Deterministic on purpose: the skill adds interpretation, this file owns the numbers.
import { parseArgs } from "node:util";
import { cleanupPeriodDays, isMain, listRecords, sessionsDir } from "./store.ts";
import type { BashClass, Category, FrictionKind, SessionRecord } from "./types.ts";

export interface ReportOptions {
  since?: string;
  until?: string;
  projects?: string[];
  envs?: string[];
  includeNonInteractive?: boolean;
  top?: number;
  baseline?: { since: string; until: string }; // DL#05: compare with this earlier window
}

// Kinds whose time is not agent time or overlaps other kinds: shown, never summed into totals.
const NOT_SUMMED = new Set<FrictionKind>(["cold_start", "ask_user"]);
const CLASSES: BashClass[] = ["test", "build", "install", "ci", "explore", "other"];

const deliverables = (r: SessionRecord): number => Math.max(r.output.prs.length, 1);
const inputTokens = (r: SessionRecord): number => r.tokens.input.fresh + r.tokens.input.cache_read + r.tokens.input.cache_write;
const median = (xs: number[]): number => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

export function selectRecords(all: SessionRecord[], o: ReportOptions): { included: SessionRecord[]; excluded: Record<string, number> } {
  const excluded: Record<string, number> = {};
  const skip = (why: string) => {
    excluded[why] = (excluded[why] ?? 0) + 1;
    return false;
  };
  const included = all.filter((r) => {
    if (!o.includeNonInteractive && !r.is_interactive) return skip(`non-interactive (${r.entrypoint ?? "unknown"})`);
    if (r.interaction.human_prompts === 0 && r.time.agent_s === 0) return skip("empty (no prompts, no agent time)");
    const day = (r.time.start ?? "").slice(0, 10);
    if (o.since && day < o.since) return skip("before --since");
    if (o.until && day > o.until) return skip("after --until");
    if (o.projects?.length && !o.projects.includes(r.context.project)) return skip("other project");
    if (o.envs?.length && !o.envs.includes(r.context.env)) return skip("other env");
    return true;
  });
  return { included, excluded };
}

export interface KpiRow {
  project: string;
  env: string;
  sessions: number;
  deliverables: number;
  unique_prs: number;
  agent_h: number;
  agent_h_per_pr: number;
  input_per_pr: number;
  output_per_pr: number;
  input_per_agent_h: number;
  output_per_agent_h: number;
  median_context: number;
  median_step_s: number;
  prompts_per_pr: number;
  compactions: number;
  time_share: Record<BashClass | "model_and_other", number>;
}

export interface Papercut {
  kind: FrictionKind;
  sig: string;
  cat: Category;
  total_s: number;
  n: number;
  sessions: number;
  projects: string[];
  examples: string[];
}

export interface Outlier {
  session_id: string;
  project: string;
  env: string;
  host: string;
  start: string | null;
  summary: string | null;
  agent_min: number;
  deliverables: number;
  input_m: number;
  friction_min: number;
  transcript_path: string;
  synced_from: string | null;
}

export interface Comparison {
  baseline: { since: string; until: string; sessions: number };
  current: { since: string; until: string };
  // [baseline, current]; comparable = both sides have MIN_SESSIONS
  kpis: { project: string; env: string; comparable: boolean; sessions: [number, number]; agent_h_per_pr: [number, number];
          input_per_pr: [number, number]; prompts_per_pr: [number, number] }[];
  papercuts: { kind: FrictionKind; sig: string; cat: Category; status: "new" | "persisting" | "gone" | "quiet";
               total_s: [number, number]; sessions: [number, number]; projects: string[] }[];
}

export interface ReportData {
  generated_at: string;
  scope: { sessions: number; excluded: Record<string, number>; from: string | null; to: string | null; envs: string[]; hosts: string[] };
  warnings: string[];
  kpis: KpiRow[];
  papercuts_by_time: Papercut[];
  papercuts_by_sessions: Papercut[];
  corrections: { summary: string; cat: Category; n: number; sessions: number; projects: string[] }[];
  recurring_commands: { sig: string; sessions: number; runs: number; projects: string[]; examples: string[] }[];
  access: {
    friction: Papercut[];
    interview_issues: { tool: string; kind: string; sessions: number; user_resolved: number; unresolved: number; minutes: number; examples: string[] }[];
  };
  categories: { project: string; env: string; by_cat: Partial<Record<Category, { min: number; sessions: number }>> }[];
  outliers: { by_agent_h_per_pr: Outlier[]; by_input_per_pr: Outlier[]; by_friction: Outlier[] };
  interviews: { session_id: string; project: string; outcome: string; blockers: { summary: string; cat: Category; minutes_lost: number }[]; one_fix: string }[];
  summary_tokens: { input: number; output: number; sessions: number };
  comparison: Comparison | null;
}

function groupBy<T>(xs: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) {
    const k = key(x);
    const g = m.get(k);
    if (g) g.push(x);
    else m.set(k, [x]);
  }
  return m;
}

function kpiRow(project: string, env: string, rs: SessionRecord[]): KpiRow {
  const del = rs.reduce((n, r) => n + deliverables(r), 0);
  const agentS = rs.reduce((n, r) => n + r.time.agent_s, 0);
  const agentH = agentS / 3600;
  const inp = rs.reduce((n, r) => n + inputTokens(r), 0);
  const out = rs.reduce((n, r) => n + r.tokens.output, 0);
  const prs = new Set(rs.flatMap((r) => r.output.prs.map((p) => `${p.repo}#${p.number}`)));
  const bash = Object.fromEntries(CLASSES.map((c) => [c, rs.reduce((n, r) => n + (r.tools.bash_s[c] ?? 0), 0)])) as Record<BashClass, number>;
  const bashTotal = CLASSES.reduce((n, c) => n + bash[c], 0);
  // Some turns record no turn_duration (interrupted ones), so shell time can exceed agent time on tiny sessions.
  const denom = Math.max(agentS, bashTotal);
  const share = (s: number) => (denom > 0 ? Math.round((100 * s) / denom) : 0);
  return {
    project,
    env,
    sessions: rs.length,
    deliverables: del,
    unique_prs: prs.size,
    agent_h: Math.round(agentH * 10) / 10,
    agent_h_per_pr: Math.round((agentH / del) * 100) / 100,
    input_per_pr: inp / del,
    output_per_pr: out / del,
    input_per_agent_h: agentH > 0 ? inp / agentH : 0,
    output_per_agent_h: agentH > 0 ? out / agentH : 0,
    median_context: median(rs.map((r) => r.context_tokens.median).filter((x) => x > 0)),
    median_step_s: median(rs.map((r) => r.time.model_step_median_s).filter((x) => x > 0)),
    prompts_per_pr: Math.round((rs.reduce((n, r) => n + r.interaction.human_prompts, 0) / del) * 10) / 10,
    compactions: rs.reduce((n, r) => n + r.interaction.compactions, 0),
    time_share: {
      ...(Object.fromEntries(CLASSES.map((c) => [c, share(bash[c])])) as Record<BashClass, number>),
      model_and_other: share(Math.max(agentS - bashTotal, 0)),
    },
  };
}

function papercuts(rs: SessionRecord[]): Papercut[] {
  const m = new Map<string, Papercut & { _s: Set<string>; _p: Set<string> }>();
  for (const r of rs) {
    for (const f of r.friction) {
      const k = `${f.kind}\u0000${f.sig}`;
      let p = m.get(k);
      if (!p) {
        p = { kind: f.kind, sig: f.sig, cat: f.cat, total_s: 0, n: 0, sessions: 0, projects: [], examples: [], _s: new Set(), _p: new Set() };
        m.set(k, p);
      }
      p.total_s += f.s;
      p.n += f.n;
      p._s.add(r.session_id);
      p._p.add(r.context.project);
      if (p.examples.length < 3 && !p.examples.includes(r.session_id)) p.examples.push(r.session_id);
    }
  }
  return [...m.values()].map(({ _s, _p, ...p }) => ({ ...p, sessions: _s.size, projects: [..._p].sort() }));
}

function outlier(r: SessionRecord): Outlier {
  return {
    session_id: r.session_id,
    project: r.context.project,
    env: r.context.env,
    host: r.context.host,
    start: r.time.start,
    summary: r.summary?.text ?? null,
    agent_min: Math.round(r.time.agent_s / 60),
    deliverables: deliverables(r),
    input_m: Math.round(inputTokens(r) / 1e5) / 10,
    friction_min: Math.round(r.friction.filter((f) => !NOT_SUMMED.has(f.kind)).reduce((n, f) => n + f.s, 0) / 60),
    transcript_path: r.transcript_path,
    synced_from: r.synced_from,
  };
}

function retentionWarning(): string | null {
  if (cleanupPeriodDays()) return null;
  return "cleanupPeriodDays is not set in ~/.claude/settings.json: transcripts are deleted after 30 days, so backfill and deep dives can't reach older sessions.";
}

// Below this many sessions a project × env is an indication, not a finding (also the comparison gate, DL#05).
const MIN_SESSIONS = 5;
const DAY_MS = 86_400_000;
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// The window of the same length that ends the day before `since` (inclusive days).
export function previousWindow(since: string, until: string): { since: string; until: string } {
  const s = Date.parse(`${since}T00:00:00Z`);
  const days = Math.round((Date.parse(`${until}T00:00:00Z`) - s) / DAY_MS) + 1;
  return { since: isoDay(s - days * DAY_MS), until: isoDay(s - DAY_MS) };
}

const timed = (p: Papercut): boolean => p.total_s > 0 && !NOT_SUMMED.has(p.kind);

function kpiRows(rs: SessionRecord[]): KpiRow[] {
  return [...groupBy(rs, (r) => `${r.context.project}\u0000${r.context.env}`).entries()].map(([k, g]) => {
    const [project, env] = k.split("\u0000");
    return kpiRow(project, env, g);
  });
}

// Both windows come from the same records and the same rules, so the baseline is recomputed, never stored (DL#05).
function compare(all: SessionRecord[], o: ReportOptions, rs: SessionRecord[], kpis: KpiRow[], cuts: Papercut[], top: number): Comparison {
  const b = o.baseline!;
  const brs = selectRecords(all, { ...o, since: b.since, until: b.until }).included;
  const key = (x: { project: string; env: string }) => `${x.project}\u0000${x.env}`;
  const before = new Map(kpiRows(brs).map((k) => [key(k), k]));
  const after = new Map(kpis.map((k) => [key(k), k]));
  const pair = (x: KpiRow | undefined, y: KpiRow | undefined, f: (k: KpiRow) => number): [number, number] => [x ? f(x) : 0, y ? f(y) : 0];
  const kpiPairs = [...new Set([...before.keys(), ...after.keys()])].map((k) => {
    const [x, y] = [before.get(k), after.get(k)];
    const [project, env] = k.split("\u0000");
    return {
      project, env,
      comparable: (x?.sessions ?? 0) >= MIN_SESSIONS && (y?.sessions ?? 0) >= MIN_SESSIONS,
      sessions: pair(x, y, (r) => r.sessions),
      agent_h_per_pr: pair(x, y, (r) => r.agent_h_per_pr),
      input_per_pr: pair(x, y, (r) => r.input_per_pr),
      prompts_per_pr: pair(x, y, (r) => r.prompts_per_pr),
    };
  }).sort((p, q) => q.sessions[0] + q.sessions[1] - (p.sessions[0] + p.sessions[1]));

  // A papercut that vanished only counts as gone when its project kept working in this window.
  const activity = new Map<string, number>();
  for (const r of rs) activity.set(r.context.project, (activity.get(r.context.project) ?? 0) + 1);
  const pkey = (p: Papercut) => `${p.kind}\u0000${p.sig}`;
  const pb = new Map(papercuts(brs).filter(timed).map((p) => [pkey(p), p]));
  const pc = new Map(cuts.filter(timed).map((p) => [pkey(p), p]));
  const cutPairs = [...new Set([...pb.keys(), ...pc.keys()])].map((k) => {
    const [x, y] = [pb.get(k), pc.get(k)];
    const p = (y ?? x)!;
    const status: Comparison["papercuts"][number]["status"] = x && y ? "persisting" : y ? "new"
      : x!.projects.some((pr) => (activity.get(pr) ?? 0) >= MIN_SESSIONS) ? "gone" : "quiet";
    return {
      kind: p.kind, sig: p.sig, cat: p.cat, status,
      total_s: [x?.total_s ?? 0, y?.total_s ?? 0] as [number, number],
      sessions: [x?.sessions ?? 0, y?.sessions ?? 0] as [number, number],
      projects: [...new Set([...(x?.projects ?? []), ...(y?.projects ?? [])])].sort(),
    };
  }).sort((p, q) => Math.max(...q.total_s) - Math.max(...p.total_s)).slice(0, top);

  return {
    baseline: { ...b, sessions: brs.length },
    current: { since: o.since ?? "", until: o.until ?? isoDay(Date.now()) },
    kpis: kpiPairs,
    papercuts: cutPairs,
  };
}

export function aggregate(all: SessionRecord[], o: ReportOptions = {}): ReportData {
  const top = o.top ?? 25;
  const { included: rs, excluded } = selectRecords(all, o);
  const starts = rs.map((r) => r.time.start).filter((x): x is string => !!x).sort();
  const groups = groupBy(rs, (r) => `${r.context.project}\u0000${r.context.env}`);
  const kpis = kpiRows(rs).sort((a, b) => b.agent_h - a.agent_h);

  const cuts = papercuts(rs);
  const byTime = cuts.filter(timed).sort((a, b) => b.total_s - a.total_s).slice(0, top);
  const bySessions = cuts.filter((p) => p.kind !== "correction").sort((a, b) => b.sessions - a.sessions || b.total_s - a.total_s).slice(0, top);
  const corrections = cuts
    .filter((p) => p.kind === "correction")
    .map((p) => ({ summary: p.sig, cat: p.cat, n: p.n, sessions: p.sessions, projects: p.projects }))
    .sort((a, b) => b.sessions - a.sessions || b.n - a.n);

  // Commands that keep coming back across sessions: candidates for a script, a doc line or a fix
  // (e.g. a workaround every new worktree needs). Plain VCS/inspection commands are noise here.
  const common = /^(git|gh|ls|cat|echo|pwd|head|tail|grep|rg|find|sed|wc|sort|cd|cp|mv|rm|mkdir|touch|chmod|sleep|date|which|node -e|python3 -c|curl|jq|true)\b/;
  const rc = new Map<string, { sig: string; sessions: number; runs: number; projects: Set<string>; examples: string[] }>();
  for (const r of rs) {
    for (const [sig, runs] of Object.entries(r.commands ?? {})) {
      if (common.test(sig)) continue;
      const e = rc.get(sig) ?? { sig, sessions: 0, runs: 0, projects: new Set<string>(), examples: [] };
      e.sessions++;
      e.runs += runs;
      e.projects.add(r.context.project);
      if (e.examples.length < 3) e.examples.push(r.session_id);
      rc.set(sig, e);
    }
  }
  const recurring_commands = [...rc.values()]
    .filter((e) => e.sessions >= 3)
    .sort((a, b) => b.sessions - a.sessions || b.runs - a.runs)
    .slice(0, top)
    .map((e) => ({ ...e, projects: [...e.projects].sort() }));

  // DL#03: logins, credentials, permissions — deterministic friction plus what interviews reported.
  const issues = new Map<string, { tool: string; kind: string; sessions: number; user_resolved: number; unresolved: number; minutes: number; examples: string[] }>();
  for (const r of rs) {
    for (const a of r.interview?.access_issues ?? []) {
      const key = `${a.tool.toLowerCase()}\u0000${a.kind}`;
      const e = issues.get(key) ?? { tool: a.tool, kind: a.kind, sessions: 0, user_resolved: 0, unresolved: 0, minutes: 0, examples: [] };
      e.sessions++;
      if (a.resolved_by === "user") e.user_resolved++;
      if (a.resolved_by === "unresolved") e.unresolved++;
      e.minutes += a.minutes_lost;
      if (e.examples.length < 3) e.examples.push(r.session_id);
      issues.set(key, e);
    }
  }
  const access = {
    friction: cuts.filter((p) => p.kind === "auth").sort((a, b) => b.total_s - a.total_s || b.sessions - a.sessions).slice(0, top),
    interview_issues: [...issues.values()].sort((a, b) => b.minutes - a.minutes),
  };

  const categories = [...groups.entries()].map(([k, g]) => {
    const [project, env] = k.split("\u0000");
    const by: Partial<Record<Category, { min: number; sessions: number }>> = {};
    const seen = new Map<Category, Set<string>>();
    for (const r of g) {
      for (const f of r.friction) {
        if (NOT_SUMMED.has(f.kind)) continue;
        const c = (by[f.cat] ??= { min: 0, sessions: 0 });
        c.min += f.s / 60;
        (seen.get(f.cat) ?? seen.set(f.cat, new Set()).get(f.cat)!).add(r.session_id);
      }
    }
    for (const [cat, s] of seen) by[cat]!.sessions = s.size;
    for (const c of Object.values(by)) c.min = Math.round(c.min);
    return { project, env, by_cat: by };
  });

  const big = rs.filter((r) => r.time.agent_s >= 600);
  const ranked = (score: (r: SessionRecord) => number) => [...big].sort((a, b) => score(b) - score(a)).slice(0, 5).map(outlier);
  const warnings: string[] = [];
  const ret = retentionWarning();
  if (ret) warnings.push(ret);
  const unsummarized = rs.filter((r) => !r.summary).length;
  if (unsummarized) warnings.push(`${unsummarized} of ${rs.length} sessions have no summary yet (run extract.ts --all).`);
  const small = kpis.filter((k) => k.sessions < MIN_SESSIONS).map((k) => `${k.project}/${k.env}`);
  if (small.length) warnings.push(`Fewer than 5 sessions (indications, not findings): ${small.join(", ")}.`);

  return {
    generated_at: new Date().toISOString(),
    scope: {
      sessions: rs.length,
      excluded,
      from: starts[0] ?? null,
      to: starts[starts.length - 1] ?? null,
      envs: [...new Set(rs.map((r) => r.context.env))].sort(),
      hosts: [...new Set(rs.map((r) => r.context.host))].sort(),
    },
    warnings,
    kpis,
    papercuts_by_time: byTime,
    papercuts_by_sessions: bySessions,
    corrections,
    recurring_commands,
    access,
    categories,
    outliers: {
      by_agent_h_per_pr: ranked((r) => r.time.agent_s / deliverables(r)),
      by_input_per_pr: ranked((r) => inputTokens(r) / deliverables(r)),
      by_friction: ranked((r) => r.friction.filter((f) => !NOT_SUMMED.has(f.kind)).reduce((n, f) => n + f.s, 0)),
    },
    interviews: rs
      .filter((r) => r.interview)
      .map((r) => ({
        session_id: r.session_id,
        project: r.context.project,
        outcome: r.interview!.outcome,
        blockers: r.interview!.blockers.map((b) => ({ summary: b.summary, cat: b.cat, minutes_lost: b.minutes_lost })),
        one_fix: r.interview!.one_fix,
      })),
    summary_tokens: {
      input: rs.reduce((n, r) => n + (r.summary?.tokens.input ?? 0), 0),
      output: rs.reduce((n, r) => n + (r.summary?.tokens.output ?? 0), 0),
      sessions: rs.filter((r) => r.summary).length,
    },
    comparison: o.baseline ? compare(all, o, rs, kpis, cuts, top) : null,
  };
}

const M = (x: number) => (x >= 1e6 ? `${(x / 1e6).toFixed(1)}M` : `${Math.round(x / 1e3)}k`);
const min = (s: number) => `${Math.round(s / 60)}m`;
const short = (id: string) => id.slice(0, 8);
const cell = (s: string) => s.replace(/\|/g, "\\|");

function delta([b, c]: [number, number]): string {
  if (!b) return "";
  const pct = Math.round(((c - b) / b) * 100);
  return ` (${pct < 0 ? "−" : "+"}${Math.abs(pct)}%)`;
}

function renderComparison(L: string[], c: Comparison): void {
  L.push("", `## Since the previous window (${c.baseline.since} → ${c.baseline.until} vs ${c.current.since} → ${c.current.until})`, "");
  if (!c.baseline.sessions) {
    L.push("No sessions in the baseline window, so there's nothing to compare yet.");
    return;
  }
  L.push("Both windows are computed from the same records with the current rules. Changes are shown only for rows with 5+ sessions on both sides.", "");
  L.push("| project | env | sessions | agent h/PR | input/PR | prompts/PR |", "|---|---|---|---|---|---|");
  for (const k of c.kpis) {
    const d = (p: [number, number]) => (k.comparable ? delta(p) : "");
    L.push(`| ${k.project} | ${k.env} | ${k.sessions[0]} → ${k.sessions[1]}${k.comparable ? "" : " (small)"} | ` +
      `${k.agent_h_per_pr[0].toFixed(2)} → ${k.agent_h_per_pr[1].toFixed(2)}${d(k.agent_h_per_pr)} | ` +
      `${M(k.input_per_pr[0])} → ${M(k.input_per_pr[1])}${d(k.input_per_pr)} | ${k.prompts_per_pr[0]} → ${k.prompts_per_pr[1]}${d(k.prompts_per_pr)} |`);
  }
  L.push("", "Papercuts: gone = vanished while its project kept working (5+ sessions); quiet = vanished, but too little activity to tell.", "");
  L.push("| status | papercut | cat | time before → after | sessions | projects |", "|---|---|---|---|---|---|");
  for (const p of c.papercuts) {
    L.push(`| ${p.status} | ${p.kind} \`${cell(p.sig)}\` | ${p.cat} | ${min(p.total_s[0])} → ${min(p.total_s[1])} | ${p.sessions[0]} → ${p.sessions[1]} | ${p.projects.join(", ")} |`);
  }
}

export function renderMarkdown(d: ReportData): string {
  const L: string[] = [];
  L.push(`# marple data: ${d.scope.from?.slice(0, 10) ?? "?"} → ${d.scope.to?.slice(0, 10) ?? "?"}`);
  L.push("");
  L.push(`Sessions: ${d.scope.sessions} · envs: ${d.scope.envs.join(", ")} · hosts: ${d.scope.hosts.join(", ")}`);
  const ex = Object.entries(d.scope.excluded);
  if (ex.length) L.push(`Excluded: ${ex.map(([k, v]) => `${v} ${k}`).join("; ")}`);
  for (const w of d.warnings) L.push(`> ⚠️ ${w}`);
  L.push("", "## KPIs (deliverables = max(PRs,1) per session; tokens input · output)", "");
  L.push("| project | env | sessions | deliv. | agent h | agent h/PR | tokens/PR (in · out) | tokens/agent h (in · out) | median ctx | step s | prompts/PR | compactions |");
  L.push("|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const k of d.kpis) {
    L.push(`| ${k.project} | ${k.env} | ${k.sessions} | ${k.deliverables} | ${k.agent_h} | ${k.agent_h_per_pr.toFixed(2)} | ${M(k.input_per_pr)} · ${M(k.output_per_pr)} | ${M(k.input_per_agent_h)} · ${M(k.output_per_agent_h)} | ${M(k.median_context)} | ${k.median_step_s} | ${k.prompts_per_pr} | ${k.compactions} |`);
  }
  if (d.comparison) renderComparison(L, d.comparison);
  L.push("", "## Where agent time goes (% of agent time)", "");
  L.push("| project | env | model+other | test | build | install | ci | explore | other shell |");
  L.push("|---|---|---|---|---|---|---|---|---|");
  for (const k of d.kpis) {
    const t = k.time_share;
    L.push(`| ${k.project} | ${k.env} | ${t.model_and_other} | ${t.test} | ${t.build} | ${t.install} | ${t.ci} | ${t.explore} | ${t.other} |`);
  }
  const cutTable = (title: string, cuts: Papercut[]) => {
    L.push("", `## ${title}`, "");
    L.push("| # | kind | cat | signature | total | n | sessions | projects | examples |");
    L.push("|---|---|---|---|---|---|---|---|---|");
    cuts.forEach((p, i) =>
      L.push(`| ${i + 1} | ${p.kind} | ${p.cat} | \`${cell(p.sig)}\` | ${min(p.total_s)} | ${p.n} | ${p.sessions} | ${p.projects.join(", ")} | ${p.examples.map(short).join(" ")} |`),
    );
  };
  cutTable("Papercuts by total time", d.papercuts_by_time);
  cutTable("Papercuts by sessions affected", d.papercuts_by_sessions);
  L.push("", "## Human corrections (generated summaries; cluster these)", "");
  if (!d.corrections.length) L.push("(none recorded)");
  for (const c of d.corrections) L.push(`- [${c.cat}] ${c.summary} (×${c.n}, ${c.sessions} sessions: ${c.projects.join(", ")})`);
  L.push("", "## Recurring commands (≥ 3 sessions; scripts, docs or fixes waiting to happen)", "");
  if (!d.recurring_commands.length) L.push("(none)");
  for (const c of d.recurring_commands) L.push(`- \`${cell(c.sig)}\`: ${c.sessions} sessions, ${c.runs} runs (${c.projects.join(", ")}) e.g. ${c.examples.map(short).join(" ")}`);
  L.push("", "## Access: logins, credentials, permissions (J)", "");
  if (!d.access.friction.length && !d.access.interview_issues.length) L.push("(none recorded)");
  for (const p of d.access.friction) L.push(`- \`${cell(p.sig)}\`: ${min(p.total_s)}, ×${p.n}, ${p.sessions} sessions (${p.projects.join(", ")}) e.g. ${p.examples.map(short).join(" ")}`);
  if (d.access.interview_issues.length) {
    L.push("", "From interviews (self-reported):", "");
    for (const i of d.access.interview_issues) {
      L.push(`- ${i.tool} [${i.kind}]: ${i.sessions} sessions, ~${i.minutes}m; a human stepped in ${i.user_resolved}×, unresolved ${i.unresolved}× e.g. ${i.examples.map(short).join(" ")}`);
    }
  }
  L.push("", "## Friction by category (minutes · sessions; excludes cold_start and ask_user)", "");
  const cats: Category[] = ["A", "B", "C", "D", "E", "F", "G", "H", "J", "K", "L", "I"];
  L.push(`| project | env | ${cats.join(" | ")} |`);
  L.push(`|---|---|${cats.map(() => "---").join("|")}|`);
  for (const c of d.categories) L.push(`| ${c.project} | ${c.env} | ${cats.map((k) => (c.by_cat[k] ? `${c.by_cat[k]!.min}·${c.by_cat[k]!.sessions}` : "")).join(" | ")} |`);
  const outTable = (title: string, os: Outlier[]) => {
    L.push("", `### ${title}`, "");
    for (const o of os) {
      L.push(`- \`${short(o.session_id)}\` ${o.project}/${o.env} ${o.start?.slice(0, 10) ?? ""}: ${o.agent_min} agent min, ${o.deliverables} deliv., ${o.input_m}M input, ${o.friction_min}m friction. ${o.summary ?? "(no summary)"}`);
      L.push(`  transcript: ${o.synced_from ? `[on ${o.synced_from}] ` : ""}${o.transcript_path}`);
    }
  };
  L.push("", "## Outlier sessions (agent time ≥ 10 min)");
  outTable("By agent hours per PR", d.outliers.by_agent_h_per_pr);
  outTable("By input tokens per PR", d.outliers.by_input_per_pr);
  outTable("By friction time", d.outliers.by_friction);
  if (d.interviews.length) {
    L.push("", "## Interviews (uncalibrated agent self-reports: hypotheses, not measurements)", "");
    L.push("> Calibration (DL#02, 2026-12-24): the top blocker matched hand coding in 4/10 sessions, and any of the 3 blockers matched in 6/10.");
    L.push("> Interviews mostly add what measurement can't see (D wrong theories, B flaky tooling, J auth). Minutes are the agent's own estimates.", "");
    for (const i of d.interviews) {
      L.push(`- \`${short(i.session_id)}\` ${i.project} [${i.outcome}]: ${i.blockers.map((b) => `${b.cat} ${b.summary} (~${b.minutes_lost}m)`).join("; ")}. Fix: ${i.one_fix}`);
    }
  }
  L.push("", `marple overhead: summaries for ${d.summary_tokens.sessions} sessions used ${M(d.summary_tokens.input)} input · ${M(d.summary_tokens.output)} output tokens.`);
  return L.join("\n") + "\n";
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      since: { type: "string" },
      until: { type: "string" },
      project: { type: "string", multiple: true },
      env: { type: "string", multiple: true },
      "include-noninteractive": { type: "boolean", default: false },
      top: { type: "string" },
      format: { type: "string", default: "md" },
      compare: { type: "boolean", default: false },
      "baseline-since": { type: "string" },
      "baseline-until": { type: "string" },
      dir: { type: "string" },
    },
  });
  let baseline: ReportOptions["baseline"];
  if (values["baseline-since"] || values["baseline-until"]) {
    if (!values["baseline-since"] || !values["baseline-until"]) throw new Error("--baseline-since and --baseline-until go together");
    baseline = { since: values["baseline-since"], until: values["baseline-until"] };
  } else if (values.compare) {
    if (!values.since) throw new Error("--compare needs --since");
    baseline = previousWindow(values.since, values.until ?? isoDay(Date.now()));
  }
  const data = aggregate(listRecords(values.dir ?? sessionsDir()), {
    baseline,
    since: values.since,
    until: values.until,
    projects: values.project?.flatMap((p) => p.split(",")),
    envs: values.env?.flatMap((p) => p.split(",")),
    includeNonInteractive: values["include-noninteractive"],
    top: values.top ? Number(values.top) : undefined,
  });
  process.stdout.write(values.format === "json" ? JSON.stringify(data, null, 1) + "\n" : renderMarkdown(data));
}

if (isMain(import.meta.url)) {
  main().catch((e: Error) => {
    process.stderr.write(`marple report: ${e.message}\n`);
    process.exitCode = 1;
  });
}
