// Where a session ran: repo, project, branch, host, env. Read at hook time, while the worktree still exists.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { hostname, platform } from "node:os";
import { basename } from "node:path";
import type { SessionContext } from "./types.ts";

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

// git@github.com:wix-private/wix-vmr-repo.git | https://github.com/wix-private/wix-vmr-repo → wix-private/wix-vmr-repo
export function repoFromRemote(url: string): string | null {
  const m = url.trim().match(/[:/]([^/:]+\/[^/]+?)(\.git)?\/?$/);
  return m ? m[1] : null;
}

// coderplex worktrees: ~/.coderplex/sessions/<repo>/<hash>/worktree or …/sessions/<repo>-<hash8>/worktree
export function projectOf(repo: string | null, cwd: string | null, toplevel: string | null = null): string {
  if (repo) return repo.split("/").pop() ?? repo;
  if (cwd) {
    const m = cwd.match(/\/\.coderplex\/(?:local\/)?sessions\/([^/]+?)(?:-[0-9a-f]{8})?\/(?:[0-9a-f]+\/)?worktree/);
    if (m) return m[1].replace(/_/g, "-"); // coderplex folder names use _ for - (jay_dev_machine)
  }
  const base = toplevel ?? cwd;
  return base ? basename(base) : "unknown";
}

export function envName(): string {
  if (process.env.CODER_WORKSPACE_NAME || process.env.CODER_AGENT_URL) return "coder";
  return platform() === "darwin" ? "laptop" : "local";
}

export function captureContext(cwd: string | null, claudeVersion: string | null): SessionContext {
  let repo: string | null = null;
  let toplevel: string | null = null;
  let branch: string | null = null;
  if (cwd && existsSync(cwd)) {
    const url = git(cwd, ["remote", "get-url", "origin"]);
    repo = url ? repoFromRemote(url) : null;
    toplevel = git(cwd, ["rev-parse", "--show-toplevel"]);
    branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  }
  return {
    cwd,
    repo,
    project: projectOf(repo, cwd, toplevel),
    branch,
    host: hostname(),
    env: envName(),
    claude_version: claudeVersion,
  };
}
