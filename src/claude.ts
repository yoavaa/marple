// Spawning `claude -p` for marple's own model calls (summary, interview).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

// ✅ DL#02 phase 0: `claude` is not always on PATH (agentapi-launched sessions on Coder).
export function resolveClaude(): string | null {
  if (process.env.MARPLE_CLAUDE_BIN) return process.env.MARPLE_CLAUDE_BIN;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir && existsSync(join(dir, "claude"))) return join(dir, "claude");
  }
  for (const p of [join(homedir(), ".local", "bin", "claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude"]) {
    if (existsSync(p)) return p;
  }
  return null;
}

export interface ClaudeResult {
  structured: unknown;
  text: string;
  model: string;
  tokens: { input: number; output: number };
}

interface ClaudeJson {
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  modelUsage?: Record<string, unknown>;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
}

export function runClaude(args: string[], stdin: string, timeoutMs: number, cwd?: string): Promise<ClaudeResult> {
  const bin = resolveClaude();
  if (!bin) return Promise.reject(new Error("claude CLI not found"));
  return new Promise((resolve, reject) => {
    // MARPLE_DISABLE: this call's own SessionEnd must not record or summarize itself (✅ reaches the hook).
    const child = spawn(bin, ["-p", "--no-session-persistence", "--output-format", "json", ...args], {
      env: { ...process.env, MARPLE_DISABLE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
      cwd,
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`claude timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      let j: ClaudeJson;
      try {
        j = JSON.parse(out) as ClaudeJson;
      } catch {
        reject(new Error(`claude exit ${code}: ${(err || out).slice(0, 300)}`));
        return;
      }
      if (j.is_error) {
        reject(new Error(`claude error: ${String(j.result).slice(0, 300)}`));
        return;
      }
      const u = j.usage ?? {};
      resolve({
        structured: j.structured_output ?? null,
        text: j.result ?? "",
        model: Object.keys(j.modelUsage ?? {})[0] ?? "unknown",
        tokens: {
          input: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
          output: u.output_tokens ?? 0,
        },
      });
    });
    child.stdin.end(stdin);
  });
}

// ✅ phase 0: 707 input tokens with these flags vs ~27k with defaults.
export const MINIMAL_FLAGS = ["--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", ""];
