// Synthetic transcripts built in code, so each case is readable next to the test that uses it.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Rec = Record<string, unknown>;

export class T {
  recs: Rec[] = [];
  clock: number;
  entrypoint: string;
  cwd: string;
  n = 0;

  constructor(opts: { start?: string; entrypoint?: string; cwd?: string } = {}) {
    this.clock = Date.parse(opts.start ?? "2026-12-01T10:00:00Z");
    this.entrypoint = opts.entrypoint ?? "cli";
    this.cwd = opts.cwd ?? "/nonexistent/work/demo";
  }

  private base(type: string): Rec {
    return {
      type,
      timestamp: new Date(this.clock).toISOString(),
      entrypoint: this.entrypoint,
      cwd: this.cwd,
      version: "2.1.311",
      gitBranch: "main",
      sessionId: "s",
    };
  }

  tick(seconds: number): this {
    this.clock += seconds * 1000;
    return this;
  }

  human(text: string): this {
    this.recs.push({ ...this.base("user"), message: { role: "user", content: text } });
    return this;
  }

  meta(text: string): this {
    this.recs.push({ ...this.base("user"), isMeta: true, message: { role: "user", content: text } });
    return this;
  }

  assistant(opts: { id?: string; text?: string; usage?: Rec; model?: string } = {}): this {
    const id = opts.id ?? `msg_${++this.n}`;
    this.recs.push({
      ...this.base("assistant"),
      message: {
        id,
        model: opts.model ?? "claude-opus-5-5",
        role: "assistant",
        content: [{ type: "text", text: opts.text ?? "ok" }],
        usage: opts.usage ?? { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100, output_tokens: 50 },
      },
    });
    return this;
  }

  // A tool call that takes `seconds` and returns `out`.
  tool(name: string, input: Rec, seconds: number, opts: { out?: string; error?: boolean; id?: string } = {}): this {
    const id = opts.id ?? `toolu_${++this.n}`;
    this.recs.push({
      ...this.base("assistant"),
      message: {
        id: `msg_${++this.n}`,
        model: "claude-opus-5-5",
        role: "assistant",
        content: [{ type: "tool_use", id, name, input }],
        usage: { input_tokens: 5, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0, output_tokens: 20 },
      },
    });
    this.tick(seconds);
    this.recs.push({
      ...this.base("user"),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: opts.error ?? false, content: opts.out ?? "" }] },
    });
    return this;
  }

  // Several tool calls issued in one message: all start now, results arrive after `seconds` each.
  parallel(commands: string[], seconds: number): this {
    const ids = commands.map(() => `toolu_${++this.n}`);
    this.recs.push({
      ...this.base("assistant"),
      message: {
        id: `msg_${++this.n}`, model: "claude-opus-5-5", role: "assistant",
        content: commands.map((command, i) => ({ type: "tool_use", id: ids[i], name: "Bash", input: { command } })),
        usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
      },
    });
    this.tick(seconds);
    for (const id of ids) {
      this.recs.push({ ...this.base("user"), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: false, content: "" }] } });
    }
    return this;
  }

  bash(command: string, seconds: number, opts: { out?: string; error?: boolean } = {}): this {
    return this.tool("Bash", { command }, seconds, opts);
  }

  turn(ms: number): this {
    this.recs.push({ ...this.base("system"), subtype: "turn_duration", durationMs: ms });
    return this;
  }

  compact(): this {
    this.recs.push({ ...this.base("system"), subtype: "compact_boundary", content: "Conversation compacted" });
    return this;
  }

  pr(repo: string, n: number): this {
    this.recs.push({ type: "pr-link", sessionId: "s", prRepository: repo, prNumber: n, prUrl: `https://github.com/${repo}/pull/${n}`, timestamp: new Date(this.clock).toISOString() });
    return this;
  }

  title(t: string): this {
    this.recs.push({ type: "ai-title", aiTitle: t, sessionId: "s" });
    return this;
  }

  raw(r: Rec): this {
    this.recs.push(r);
    return this;
  }

  jsonl(truncatedTail = false): string {
    const body = this.recs.map((r) => JSON.stringify(r)).join("\n") + "\n";
    return truncatedTail ? body + '{"type":"assistant","message":{"id":"cut' : body;
  }
}

export interface Workspace {
  home: string;
  projects: string;
  write(dir: string, id: string, t: T, opts?: { truncated?: boolean; subagents?: T[] }): string;
}

export function workspace(): Workspace {
  const root = mkdtempSync(join(tmpdir(), "marple-test-"));
  const home = join(root, "marple");
  const projects = join(root, "projects");
  mkdirSync(projects, { recursive: true });
  return {
    home,
    projects,
    write(dir, id, t, opts = {}) {
      const d = join(projects, dir);
      mkdirSync(d, { recursive: true });
      const p = join(d, `${id}.jsonl`);
      writeFileSync(p, t.jsonl(opts.truncated));
      (opts.subagents ?? []).forEach((s, i) => {
        const sd = join(d, id, "subagents");
        mkdirSync(sd, { recursive: true });
        writeFileSync(join(sd, `agent-${i}.jsonl`), s.jsonl());
      });
      return p;
    },
  };
}

// The "everything" session: one instance of each rule DL#02 cares about.
export function richSession(): { main: T; sub: T } {
  const t = new T();
  t.title("Fix the loader cache")
    .human("add caching to the loader")
    .meta("<system-reminder>ignored</system-reminder>")
    .tick(2)
    .assistant({ id: "msg_dup" })
    .assistant({ id: "msg_dup" }) // streamed duplicate: counted once
    .bash("cd /w/demo-1a2b3c4d/worktree && yarn install", 120) // cold start + slow install
    .bash("cd /w/demo && yarn vitest run src/a.test.ts 2>&1 | tail -20", 45) // slow test
    .bash("cd /w/demo && yarn vitest run src/a.test.ts 2>&1 | tail -20", 40) // rerun: same command, no edit in between
    .bash("yarn vitest run src/b.test.ts", 35) // same signature, different file: progress, not a rerun
    .tool("Edit", { file_path: "/w/demo/src/loader.ts", old_string: "a", new_string: "b" }, 1)
    .bash("find / -name settings.json 2>/dev/null", 118) // wide search
    .bash("gh pr checks 12 --watch", 300) // CI wait
    .bash("npm publish", 3, { error: true, out: "npm ERR! 404 Not Found - PUT https://registry/@wix%2fpkg" })
    .bash("yarn dev", 2, { error: true, out: "Error: listen EADDRINUSE: address already in use :::4000" })
    .bash("rm -rf dist", 1, { error: true, out: "The user doesn't want to proceed with this tool use. The tool use was rejected" })
    .bash("sed -n 1,5p big.log", 241 * 60) // user away: outlier, excluded from time
    .bash("find / -name '*.pem'", 120, { error: true, out: "Command timed out after 2m 0.0s" }) // tool timeout: slow, not broken
    .bash("R=$PWD\nln -s $R/node_modules sub/node_modules && yarn tsc", 2) // fast workaround: recorded in commands
    .tool("AskUserQuestion", { questions: [] }, 2000)
    .human("[Request interrupted by user]")
    .human("no, you forgot again: run yarn confirm before you push")
    .turn(600_000)
    .compact()
    .pr("wix-private/demo", 12)
    .pr("wix-private/demo", 12) // repeated pr-link: counted once
    .pr("wix-private/other", 3)
    .tick(30)
    .human("thanks, ship it")
    .turn(60_000);
  const sub = new T();
  sub.assistant({ id: "msg_sub", usage: { input_tokens: 1, cache_read_input_tokens: 500, cache_creation_input_tokens: 0, output_tokens: 7 } })
    .assistant({ id: "msg_dup" }); // same id as the main transcript: still counted once
  return { main: t, sub };
}
