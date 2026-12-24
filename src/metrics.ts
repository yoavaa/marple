// One pass over a session's transcript (main + subagents) → metrics, friction and an in-memory digest.
// Rules: DL#02 "Extraction rules" (♻️ DL#01 Method).
import type { TRecord } from "./transcript.ts";
import { textOf } from "./transcript.ts";
import type { BashClass, FrictionEvent, SessionRecord } from "./types.ts";
import {
  Classifier,
  CORRECTION_CUES,
  FrictionAccumulator,
  classCategory,
  errorCategory,
  isContention,
  isWideSearch,
  normalizeCmd,
  normalizeError,
  segmentSignatures,
  TOOL_TIMEOUT,
  wideSearchSegment,
  authSegment,
  isAuthError,
} from "./friction.ts";

export const USER_WAIT_S = 900;
const REJECTED = /user doesn'?t want to proceed|tool use was rejected|user rejected|permission for this command was denied/i;
const MAX_COMMAND_SIGS = 80; // a single tool call longer than this is a user/permission wait
const ACTIVE_GAP_CAP_S = 600;
const SLOW_CMD_S = 30;
const RERUN_WINDOW_S = 600;
const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const KNOWN_TYPES = new Set([
  "user", "assistant", "system", "summary", "ai-title", "custom-title", "pr-link", "cost-state",
  "file-history-snapshot", "queue-operation", "last-prompt", "attachment", "progress", "tag", "agent-name",
  "mode", "permission-mode", "atis-latch", "file-history-delta", "tools-used", "api-request", "api-request-shape",
  "api-request-blob", "continued-in",
]);

// Never persisted (Q1): only feeds the summary call.
export interface Digest {
  title: string | null;
  prompts: string[];
  correctionCandidates: { text: string; at: string | null }[];
  fileTypes: string[];
}

interface Pending {
  name: string;
  cmd: string;
  t: number | null;
  sub: boolean;
}

const MAX_CANDIDATES = 40;

// Keep cue-word prompts first, then spread the rest evenly over the session.
function sampleCandidates<T extends { text: string }>(xs: T[], max: number): T[] {
  if (xs.length <= max) return xs;
  const cued = xs.filter((x) => CORRECTION_CUES.test(x.text)).slice(0, max);
  const rest = xs.filter((x) => !CORRECTION_CUES.test(x.text));
  const room = max - cued.length;
  const spread = Array.from({ length: room }, (_, i) => rest[Math.floor((i * rest.length) / room)]);
  const keep = new Set([...cued, ...spread]);
  return xs.filter((x) => keep.has(x));
}

const ts = (s: string | undefined): number | null => {
  if (!s) return null;
  const v = Date.parse(s);
  return Number.isNaN(v) ? null : v / 1000;
};

function quantile(xs: number[], q: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

export class SessionAccumulator {
  classifier: Classifier;
  friction = new FrictionAccumulator();
  first: number | null = null;
  last: number | null = null;
  prevMain: number | null = null;
  activeS = 0;
  agentS = 0;
  compactions = 0;
  humanPrompts = 0;
  interrupts = 0;
  askUser = 0;
  seen = new Set<string>();
  tokens = { fresh: 0, cache_read: 0, cache_write: 0, output: 0 };
  byModel: Record<string, { input: number; output: number }> = {};
  ctx: number[] = [];
  steps: number[] = [];
  lastUserMain: number | null = null;
  pending = new Map<string, Pending>();
  calls = 0;
  errors = 0;
  errorS = 0;
  bashS: Record<BashClass, number> = { test: 0, build: 0, install: 0, ci: 0, explore: 0, other: 0 };
  byName: Record<string, number> = {};
  outliers = 0;
  slowest: { class: BashClass; s: number; sig: string }[] = [];
  prs = new Map<string, { repo: string; number: number }>();
  files = new Set<string>();
  edits = 0;
  lastRun = new Map<string, { t: number; edits: number }>();
  coldStartS = 0;
  commands = new Map<string, number>();
  busyUntil = { main: 0, sub: 0 }; // wall-clock union per thread: parallel calls share one wait
  afterInterrupt = false;
  subagents = 0;
  unknownTypes: Record<string, number> = {};
  entrypoint: string | null = null;
  cwd: string | null = null;
  branch: string | null = null;
  version: string | null = null;
  aiTitle: string | null = null;
  customTitle: string | null = null;
  prompts: string[] = [];
  correctionCandidates: { text: string; at: string | null }[] = [];

  constructor(classifier: Classifier) {
    this.classifier = classifier;
  }

  add(r: TRecord, sub: boolean): void {
    const t = ts(r.timestamp);
    const type = r.type ?? "?";
    if (!KNOWN_TYPES.has(type)) this.unknownTypes[type] = (this.unknownTypes[type] ?? 0) + 1;
    if (!sub) {
      this.entrypoint ??= r.entrypoint ?? null;
      this.cwd ??= r.cwd ?? null;
      if (r.gitBranch) this.branch = r.gitBranch;
      if (r.version) this.version = r.version;
      if (t !== null) {
        if (this.first === null || t < this.first) this.first = t;
        if (this.last === null || t > this.last) this.last = t;
        if (this.prevMain !== null && t > this.prevMain) this.activeS += Math.min(t - this.prevMain, ACTIVE_GAP_CAP_S);
        this.prevMain = t;
      }
    }

    if (type === "ai-title" && r.aiTitle) this.aiTitle = r.aiTitle;
    if (type === "custom-title" && r.customTitle) this.customTitle = r.customTitle;
    if (type === "pr-link" && r.prRepository && typeof r.prNumber === "number") {
      this.prs.set(`${r.prRepository}#${r.prNumber}`, { repo: r.prRepository, number: r.prNumber });
    }
    if (type === "system") {
      if (!sub && r.subtype === "turn_duration" && typeof r.durationMs === "number") this.agentS += r.durationMs / 1000;
      if (r.subtype === "compact_boundary") {
        this.compactions++;
        this.friction.add("compaction", "context compacted", "H", 0);
      }
    }
    if (type === "user") this.onUser(r, t, sub);
    if (type === "assistant") this.onAssistant(r, t, sub);
  }

  private onUser(r: TRecord, t: number | null, sub: boolean): void {
    const c = r.message?.content;
    if (!sub) this.lastUserMain = t;
    if (!sub && !r.isMeta) {
      let text: string | null = null;
      if (typeof c === "string") text = c;
      else if (Array.isArray(c) && r.origin?.kind === "human") {
        const b = c.find((x) => x.type === "text" && typeof x.text === "string" && !x.text.startsWith("<"));
        if (b) text = b.text ?? null;
      }
      if (text !== null && text.startsWith("<bash-input>")) {
        // A `!` command the human ran: a login here means a human had to step in (DL#03).
        const cmd = text.replace(/^<bash-input>/, "").replace(/<\/bash-input>[\s\S]*$/, "");
        const seg = authSegment(cmd);
        if (seg) this.friction.add("auth", `user ran: ${normalizeCmd(seg, this.classifier)}`, "J", 0);
      } else if (text !== null) {
        if (text.includes("[Request interrupted")) {
          this.interrupts++;
          this.afterInterrupt = true;
          this.friction.add("interrupt", "user interrupted the agent", "E", 0);
        } else if (!text.startsWith("<")) {
          this.humanPrompts++;
          if (this.prompts.length < 5) this.prompts.push(text.slice(0, 300));
          // Corrections are often plain questions or imperatives ("did you run yarn confirm?"), so every short
          // follow-up prompt is a candidate and the summary call decides. Cue words only order the sample.
          if (this.humanPrompts > 1 && text.length < 400) {
            this.correctionCandidates.push({ text: text.slice(0, 300), at: r.timestamp ?? null });
          }
          this.afterInterrupt = false;
        }
      }
    }
    if (!Array.isArray(c)) return;
    for (const b of c) {
      if (b.type !== "tool_result" || !b.tool_use_id) continue;
      const p = this.pending.get(b.tool_use_id);
      if (!p) continue;
      this.pending.delete(b.tool_use_id);
      this.onToolResult(p, b.is_error === true, textOf(b.content), t);
    }
  }

  private onToolResult(p: Pending, isError: boolean, out: string, t: number | null): void {
    const raw = p.t !== null && t !== null ? Math.max(0, t - p.t) : 0;
    // Parallel tool calls from one message all report the full shared wait (✅ seen on real data:
    // three `cat`s at 96s each). Count only the part of [start, end] not already counted on this thread.
    const lane = p.sub ? "sub" : "main";
    let dur = raw;
    if (p.t !== null && t !== null) {
      dur = Math.max(0, t - Math.max(p.t, this.busyUntil[lane]));
      if (raw <= USER_WAIT_S) this.busyUntil[lane] = Math.max(this.busyUntil[lane], t);
    }
    if (raw > USER_WAIT_S) dur = raw; // outliers are judged on their own length below
    if (p.name === "AskUserQuestion") {
      this.friction.add("ask_user", "agent asked the user", "E", Math.min(dur, USER_WAIT_S));
      return;
    }
    if (dur > USER_WAIT_S) {
      this.outliers++;
      dur = 0;
    }
    // One friction kind per tool call, so friction time can be summed without double counting:
    // error > contention > wide_search > ci_wait > rerun > slow_cmd. (cold_start is an overlay, see finish()).
    if (isError) {
      this.errors++;
      this.errorS += dur;
    }
    const isBash = p.name === "Bash";
    const cls = isBash ? this.classifier.classify(p.cmd) : null;
    const wide = isBash ? wideSearchSegment(p.cmd) : null;
    const sig = isBash ? normalizeCmd(wide ?? p.cmd, this.classifier) : "";
    // Subagent shell time runs inside a main-thread Task call: counting it again would exceed agent time.
    if (isBash && cls && !p.sub) {
      this.bashS[cls] += dur;
      if (dur > 0) {
        this.slowest.push({ class: cls, s: Math.round(dur), sig });
        this.slowest.sort((a, b) => b.s - a.s);
        this.slowest.length = Math.min(this.slowest.length, 10);
      }
    }
    // A rerun is the exact same command again (not just the same signature: `vitest a.ts` then `vitest b.ts` is progress).
    let rerun = false;
    if (isBash && cls && cls !== "explore" && cls !== "ci" && p.t !== null) {
      const key = p.cmd.trim();
      const prev = this.lastRun.get(key);
      rerun = !!prev && p.t - prev.t < RERUN_WINDOW_S && prev.edits === this.edits;
      this.lastRun.set(key, { t: p.t, edits: this.edits });
    }
    const timedOut = isError && isBash && TOOL_TIMEOUT.test(out);
    if (timedOut && cls) {
      // The Bash tool's own timeout: the command was slow, not broken.
      if (isWideSearch(p.cmd) || cls === "explore") this.friction.add("wide_search", `${sig} (timed out)`, "C", dur);
      else this.friction.add("slow_cmd", `${sig} (timed out)`, classCategory(cls), dur);
    } else if (isError && REJECTED.test(out)) {
      this.friction.add("error", "tool use rejected by the user", "E", dur);
    } else if (isError && isAuthError(out)) {
      this.friction.add("auth", `${p.name.toLowerCase()}: ${normalizeError(out)}`, "J", dur);
    } else if (isError) {
      const esig = normalizeError(out);
      if (isContention(out)) this.friction.add("contention", esig, "K", dur);
      else this.friction.add("error", `${p.name.toLowerCase()}: ${esig}`, errorCategory(esig), dur);
    } else if ((p.name === "Grep" || p.name === "Glob") && dur > 60) {
      this.friction.add("wide_search", `${p.name.toLowerCase()} over 60s`, "C", dur);
    } else if (isBash && cls && authSegment(p.cmd)) {
      // A login or auth check (including waiting on a browser login): J, never a B rerun.
      this.friction.add("auth", normalizeCmd(authSegment(p.cmd)!, this.classifier), "J", dur);
    } else if (isBash && cls) {
      if (isWideSearch(p.cmd) || (cls === "explore" && dur > 60)) this.friction.add("wide_search", sig, "C", dur);
      else if (cls === "ci") this.friction.add("ci_wait", sig, "F", dur);
      else if (rerun) this.friction.add("rerun", sig, "B", dur);
      else if (dur > SLOW_CMD_S) this.friction.add("slow_cmd", sig, classCategory(cls), dur);
    }
    if (!isBash || !cls) return;
    if (!p.sub) for (const seg of segmentSignatures(p.cmd, this.classifier)) this.commands.set(seg, (this.commands.get(seg) ?? 0) + 1);
    if (this.edits === 0 && (cls === "install" || cls === "build")) this.coldStartS += dur;
  }

  private onAssistant(r: TRecord, t: number | null, sub: boolean): void {
    const m = r.message;
    if (!m) return;
    const id = m.id ?? `${r.timestamp}-${Math.random()}`;
    if (!this.seen.has(id)) {
      this.seen.add(id);
      const u = m.usage ?? {};
      const fresh = u.input_tokens ?? 0;
      const cr = u.cache_read_input_tokens ?? 0;
      const cw = u.cache_creation_input_tokens ?? 0;
      const out = u.output_tokens ?? 0;
      this.tokens.fresh += fresh;
      this.tokens.cache_read += cr;
      this.tokens.cache_write += cw;
      this.tokens.output += out;
      const model = m.model ?? "unknown";
      if (model !== "<synthetic>") {
        const bm = (this.byModel[model] ??= { input: 0, output: 0 });
        bm.input += fresh + cr + cw;
        bm.output += out;
      }
      if (!sub) {
        if (fresh + cr + cw > 0) this.ctx.push(fresh + cr + cw);
        if (this.lastUserMain !== null && t !== null) {
          const gap = t - this.lastUserMain;
          if (gap > 0 && gap < 600) this.steps.push(gap);
        }
      }
    }
    if (!Array.isArray(m.content)) return;
    for (const b of m.content) {
      if (b.type !== "tool_use" || !b.id || !b.name) continue;
      this.calls++;
      this.byName[b.name] = (this.byName[b.name] ?? 0) + 1;
      const input = b.input ?? {};
      if (b.name === "AskUserQuestion") this.askUser++;
      if (EDIT_TOOLS.has(b.name)) {
        this.edits++;
        const f = input.file_path ?? input.notebook_path;
        if (typeof f === "string") this.files.add(f);
      }
      this.pending.set(b.id, { name: b.name, cmd: typeof input.command === "string" ? input.command : "", t, sub });
    }
  }

  digest(): Digest {
    const types = new Set<string>();
    for (const f of this.files) {
      const m = f.match(/\.([\w]+)$/);
      if (m) types.add(m[1]);
    }
    return {
      title: this.customTitle ?? this.aiTitle,
      prompts: this.prompts,
      correctionCandidates: sampleCandidates(this.correctionCandidates, MAX_CANDIDATES),
      fileTypes: [...types].slice(0, 10),
    };
  }

  // The transcript-derived part of a SessionRecord.
  finish(): Omit<SessionRecord, "schema" | "session_id" | "transcript_path" | "extracted_at" | "transcript_mtime" | "extractor_version" |
    "source" | "synced_from" | "end_reasons" | "context" | "summary" | "corrections" | "interview" | "bad_lines"> {
    if (this.coldStartS > 0) this.friction.add("cold_start", "install/build before first edit", "A", this.coldStartS);
    const friction: FrictionEvent[] = this.friction.list();
    const r = (x: number) => Math.round(x);
    const ep = this.entrypoint;
    return {
      entrypoint: ep,
      is_interactive: ep === "cli" || ep === "claude-desktop",
      time: {
        start: this.first !== null ? new Date(this.first * 1000).toISOString() : null,
        end: this.last !== null ? new Date(this.last * 1000).toISOString() : null,
        wall_s: this.first !== null && this.last !== null ? r(this.last - this.first) : 0,
        active_s: r(this.activeS),
        agent_s: r(this.agentS),
        model_step_median_s: Math.round(quantile(this.steps, 0.5) * 10) / 10,
      },
      tokens: {
        input: { fresh: this.tokens.fresh, cache_read: this.tokens.cache_read, cache_write: this.tokens.cache_write },
        output: this.tokens.output,
        by_model: this.byModel,
      },
      context_tokens: { median: quantile(this.ctx, 0.5), p90: quantile(this.ctx, 0.9) },
      interaction: {
        human_prompts: this.humanPrompts,
        interrupts: this.interrupts,
        ask_user: this.askUser,
        compactions: this.compactions,
      },
      tools: {
        calls: this.calls,
        errors: this.errors,
        error_s: r(this.errorS),
        bash_s: Object.fromEntries(Object.entries(this.bashS).map(([k, v]) => [k, r(v)])) as Record<BashClass, number>,
        by_name: this.byName,
        outliers_over_900s: this.outliers,
        slowest: this.slowest,
      },
      output: { prs: [...this.prs.values()], files_edited: this.files.size, subagents: this.subagents },
      friction,
      commands: Object.fromEntries([...this.commands.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_COMMAND_SIGS)),
      unknown_types: this.unknownTypes,
    };
  }
}
