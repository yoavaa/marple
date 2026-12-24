// Bash classification, signature normalization and friction-event rules (DL#02 "Friction events").
import type { BashClass, Category, FrictionKind, MarpleConfig } from "./types.ts";

const DEFAULT_CLASSIFY: Record<Exclude<BashClass, "other" | "explore">, RegExp[]> = {
  test: [/\b(vitest|jest|playwright|bazel test|yarn test|npm test|npm run test|node --test|yarn confirm|UPDATE_FIXTURES|pytest)\b/],
  build: [/\b(bazel build|tsc|yarn build|npm run build|vite build|build:)/],
  install: [/\b(npm (i|install|ci)|yarn install|pnpm install|install-all)\b/, /^yarn\s*$/],
  ci: [/\b(gh pr checks|gh run (watch|view|list)|statusCheckRollup)\b/, /\bsleep ([5-9]|\d{2,})\b/],
};
const NOISE =
  /^(cd|echo|printf|export|source|set|unset|true|false|:|#|for|while|until|if|fi|do|done|then|else|elif|case|esac|\[|\[\[|local|return|exit|break|continue|wait|mkdir|sleep\s+[0-4](\s|$))(\s|$)|^[A-Za-z_]\w*=/;
const FILTERS =
  /^(?:(?:cut|uniq|awk|tr|base64|xargs|tee|printf|sort|column|fold|nl|paste|jq)(?=\s|$)|python3? (?:-i )?-[ci]?(?=\s|$)|node -[ep](?=\s|$)|[{}\])<]|eof$)/;
const EXPLORE = /^\s*(grep|rg|find|ls|cat|sed -n|head|tail|wc|tree|git (log|show|diff|status|blame))\b/;

// Leading `cd x &&`, `export A=b;`, `A=b ` prefixes carry no signal and make every worktree unique.
export function stripPrefixes(cmd: string): string {
  let c = cmd.trim();
  for (;;) {
    const m = c.match(/^(cd\s+[^&;|]+|export\s+[^&;|]+|source\s+[^&;|]+|\.\s+[^&;|]+)\s*(&&|;)\s*/);
    if (!m) break;
    c = c.slice(m[0].length);
  }
  c = c.replace(/^([A-Z_][A-Z0-9_]*=\S*\s+)+/, "");
  // Wrappers that don't change what runs: timeout 600 bazel test … → bazel test …
  return c.replace(/^((timeout|gtimeout)\s+(-\S+\s+)*\d+[smh]?|time|nice|nohup|command)\s+/, "");
}

export class Classifier {
  extra: Partial<Record<BashClass, RegExp[]>> = {};

  constructor(config: MarpleConfig = {}) {
    for (const [k, pats] of Object.entries(config.classify ?? {})) {
      this.extra[k as BashClass] = (pats ?? []).map((p) => new RegExp(p));
    }
  }

  // test/build/install/ci anywhere in the script wins; otherwise judge the dominant segment.
  classifySegment(seg: string): BashClass | null {
    for (const [k, pats] of Object.entries(this.extra)) if (pats?.some((p) => p.test(seg))) return k as BashClass;
    for (const [k, pats] of Object.entries(DEFAULT_CLASSIFY)) if (pats.some((p) => p.test(seg))) return k as BashClass;
    return null;
  }

  classify(cmd: string): BashClass {
    const hit = this.classifySegment(stripPrefixes(cmd));
    if (hit) return hit;
    return EXPLORE.test(dominantSegment(cmd, this)) ? "explore" : "other";
  }
}

// Scripts like "cd x\necho '== a =='; gh pr view 1 | head" → segments, noise (cd/echo/loops/assignments) dropped.
export function segments(cmd: string): string[] {
  // Heredoc bodies are data (python scripts, commit messages), not commands.
  let c = cmd.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, "<<heredoc");
  c = c.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, "<str>");
  for (let i = 0; i < 3; i++) c = c.replace(/\$\([^()]*\)|`[^`]*`/g, "<sub>");
  return c
    .split(/\n|&&|\|\||;|\|/)
    .map((x) => x.trim().replace(/^(do|then|else)\s+/, "").replace(/^\(+|\)+$/g, "").replace(/\\$/, "").trim())
    .map((x) => stripPrefixes(x))
    .filter((x) => x && !NOISE.test(x));
}

// The segment that costs: the first test/build/install/ci one, else the first meaningful one.
export function dominantSegment(cmd: string, classifier?: Classifier): string {
  const segs = segments(stripPrefixes(cmd));
  if (classifier) {
    const hit = segs.find((x) => classifier.classifySegment(x));
    if (hit) return hit;
  }
  return segs[0] ?? "";
}

function scrub(s: string): string {
  return s
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
    .replace(/\b[0-9a-f]{7,40}\b/gi, (m) => (/\d/.test(m) && /[a-f]/i.test(m) ? "<id>" : m))
    .replace(/(["'`])(?:(?!\1).){0,200}\1/g, "<str>")
    .replace(/(@[\w-]+)?\/\/[\w/.:\-@+*]*/g, "<path>") // bazel targets //a/b:c, @repo//x
    .replace(/\b[\w.\-@]+\/[\w.\-/@]+/g, "<path>")
    .replace(/(?:~|\.{1,2})?\/[\w.@+\-/<>]*/g, "<path>")
    .replace(/\b[\w\-]+\.(ts|tsx|js|jsx|mjs|json|md|java|scala|py|sh|yaml|yml|bzl|html|css)\b/g, "<path>")
    .replace(/\b\d+(\.\d+)*\b/g, "<n>")
    .replace(/(<path>\s*)+/g, "<path> ")
    .replace(/\s+/g, " ")
    .trim();
}

// "cd /w/jay-3f2a/worktree && yarn vitest run src/a.test.ts 2>&1 | tail -20" → "yarn vitest run <path>"
export function normalizeCmd(cmd: string, classifier: Classifier = new Classifier()): string {
  let c = dominantSegment(cmd, classifier);
  c = c.replace(/\s+\d?>&?\d?\s*\S*/g, " "); // redirections
  c = c.replace(/(--?[\w-]+)=\S+/g, "$1=<v>"); // keep flags, drop their values
  const toks = scrub(c.toLowerCase()).split(" ").filter(Boolean);
  return toks.slice(0, 6).join(" ") || "<empty>";
}

export function normalizeError(text: string): string {
  const line =
    text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l && !/^(exit code \d+|<\/?tool_use_error>|error:?)$/i.test(l)) ?? "";
  return scrub(line.replace(/<\/?tool_use_error>/g, "").toLowerCase()).slice(0, 100) || "<empty>";
}

export function errorCategory(sig: string): Category {
  if (/\b(401|403|unauthori[sz]ed|forbidden|expired|login|token|credential|permission denied)\b/.test(sig)) return "J";
  if (/\b(registry|e404|npm err|econnreset|etimedout|enotfound|network|socket hang up|50[234])\b/.test(sig)) return "B";
  if (/\b(not found|no such file|enoent|cannot find|does not exist|unknown command)\b/.test(sig)) return "C";
  return "B";
}

// Strong signals only: generic "timed out" / ".lock" text matched unrelated output on real data.
const CONTENTION =
  /eaddrinuse|address already in use|port \d+ (is )?(already )?(in use|taken)|(unable to|could not|failed to) (acquire|obtain|get) (the )?\S*\s?lock|another \S+ process (is )?(already )?running|database is locked/i;
export const TOOL_TIMEOUT = /^\s*command timed out after/im;
export function isContention(text: string): boolean {
  return CONTENTION.test(text);
}

const WIDE = (c: string) => /^find\s+(\/|~|\$HOME)(\s|$)/.test(c) || /^(grep|rg)\s+(-\w*r\w*\s+)?.*\s(\/|~|\$HOME)\/?$/.test(c);

// The filesystem-wide find/grep segment of a script, if any (its signature names the papercut).
export function wideSearchSegment(cmd: string): string | null {
  return segments(stripPrefixes(cmd)).find(WIDE) ?? null;
}

export function isWideSearch(cmd: string): boolean {
  return wideSearchSegment(cmd) !== null;
}

export const CORRECTION_CUES =
  /\b(no|nope|don'?t|do not|stop|wrong|again|always|never|forgot|you forgot|i told you|instead|not what|why did you|please don'?t|revert|undo)\b/i;

export function classCategory(cls: BashClass): Category {
  return cls === "ci" ? "F" : cls === "explore" ? "C" : "A";
}

export class FrictionAccumulator {
  private groups = new Map<string, { kind: FrictionKind; sig: string; cat: Category; n: number; s: number }>();

  add(kind: FrictionKind, sig: string, cat: Category, s: number): void {
    const key = `${kind}\u0000${sig}`;
    const g = this.groups.get(key);
    if (g) {
      g.n++;
      g.s += s;
    } else this.groups.set(key, { kind, sig, cat, n: 1, s });
  }

  list() {
    return [...this.groups.values()]
      .map((g) => ({ ...g, s: Math.round(g.s) }))
      .sort((a, b) => b.s - a.s || b.n - a.n);
  }
}

// Every meaningful segment of a command, normalized: feeds the cross-session "recurring commands" view,
// which surfaces fast workarounds agents keep rediscovering (no time cost, so no friction event).
export function segmentSignatures(cmd: string, classifier: Classifier): string[] {
  return segments(stripPrefixes(cmd))
    // test/build/install/ci already surface as timed friction; this view is for everything else.
    .filter((seg) => classifier.classifySegment(seg) === null && !EXPLORE.test(seg) && !FILTERS.test(seg))
    .map((seg) => normalizeCmd(seg, classifier))
    .filter((sig) => sig !== "<empty>");
}

// DL#03: access and login friction (category J).
const AUTH_CMD =
  /(^|[\s/])([\w.-]*login\b|[\w-]*check-auth\b|gh auth\b|npm (login|whoami|adduser)\b|gcloud auth\b|az login\b|aws sso\b|coderplex-ctl setup ask browser\b|op signin\b|vault login\b|docker login\b|kubectl auth\b)/i;
const AUTH_STRONG =
  /\b(401|unauthori[sz]ed|not logged in|login required|please (log|sign) ?in|token (has )?expired|expired token|session (has )?expired|invalid (api )?(key|token|credentials)|missing (token|credentials?|api key)|no credentials|authentication (failed|required))\b/i;
const AUTH_PERMISSION = /\b(403|forbidden|permission denied|access denied|not authori[sz]ed)\b/i;
const AUTH_CONTEXT = /\b(token|login|log in|credentials?|role|scope|oauth|auth|authenticat\w*|authori[sz]\w*|api key|sso|grant)\b/i;

// Only the command head counts: `grep -n "login" f` or `gh api user -q .login` mention login but aren't one.
const NOT_AUTH_HEAD = /^(grep|rg|sed|awk|cat|echo|printf|find|head|tail|ls|less|jq|git|gh api|node|python3?|npx \S+ --help)\b/;
export function authSegment(cmd: string): string | null {
  return (
    segments(stripPrefixes(cmd)).find((s) => !NOT_AUTH_HEAD.test(s) && AUTH_CMD.test(s.split(/\s+/).slice(0, 4).join(" "))) ?? null
  );
}

export function isAuthCommand(cmd: string): boolean {
  return authSegment(cmd) !== null;
}

// Permission phrases need an auth word nearby: a sandbox "permission denied" on a file is not a login problem.
export function isAuthError(text: string): boolean {
  return AUTH_STRONG.test(text) || (AUTH_PERMISSION.test(text) && AUTH_CONTEXT.test(text));
}
