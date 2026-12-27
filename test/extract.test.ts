import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { T, richSession, workspace } from "./fixtures.ts";
import { extractSession, backfill } from "../src/extract.ts";
import { normalizeCmd, normalizeError, Classifier, errorCategory, segments, segmentSignatures, wideSearchSegment } from "../src/friction.ts";
import { projectOf, repoFromRemote } from "../src/context.ts";
import type { SessionRecord } from "../src/types.ts";

function useWorkspace() {
  const ws = workspace();
  process.env.MARPLE_HOME = ws.home;
  process.env.MARPLE_CLAUDE_PROJECTS = ws.projects;
  return ws;
}

const fr = (r: SessionRecord, kind: string) => r.friction.filter((f) => f.kind === kind);

test("normalizeCmd groups the same papercut across worktrees", () => {
  assert.equal(
    normalizeCmd("cd /home/coder/.coderplex/sessions/jay-3f2a/worktree && yarn vitest run src/a.test.ts"),
    "yarn vitest run <path>",
  );
  assert.equal(normalizeCmd("cd /x && yarn vitest run src/b.test.ts 2>&1 | tail -20"), "yarn vitest run <path>");
  assert.equal(normalizeCmd("FOO=1 BAR=2 yarn install"), "yarn install");
  // scripts: noise segments (cd/echo/loops/assignments) are skipped, the build/test segment wins
  assert.equal(normalizeCmd('cd /r\necho "=== a ==="; bazel build //jay/jay-ci:all 2>&1 | tail -5'), "bazel build <path>");
  assert.equal(normalizeCmd("gh pr checks 35448 --watch"), "gh pr checks <n> --watch");
  assert.equal(normalizeCmd("timeout 600 bazel test //jay/...:all --test_output=errors"), "bazel test <path> --test_output=<v>");
  assert.equal(normalizeCmd("cd /w/fd3be959/worktree; timeout 1500 bazel build //jay/jay-ci/proto/... 2>&1 | tail -4"), "bazel build <path>");
});

test("heredoc bodies are not commands; wide-search signature is the find segment", () => {
  assert.deepEqual(segments("python3 - <<'EOF'\nimport re\nopen(p).write(s)\nEOF\nyarn build"), ["python3 - <<heredoc", "yarn build"]);
  assert.equal(normalizeCmd(wideSearchSegment("cd /w; ls node_modules/@wix | head; find / -maxdepth 6 -name x 2>/dev/null")!), "find <path> -maxdepth <n> -name x");
});

test("segments drops noise and keeps quoted pipes together", () => {
  assert.deepEqual(segments('cd /a && echo "x | y" && grep -rn "a\\|b" src | head'), ["grep -rn <str> src", "head"]);
});

test("classifier and error categories", () => {
  const c = new Classifier();
  assert.equal(c.classify("cd /w && yarn vitest run"), "test");
  assert.equal(c.classify("bazel build //x"), "build");
  assert.equal(c.classify("npm ci"), "install");
  assert.equal(c.classify("gh run watch 1"), "ci");
  assert.equal(c.classify("gh pr view 12 --json body"), "other", "reading a PR is not waiting on CI");
  assert.equal(c.classify("timeout 300 yarn vitest run"), "test");
  assert.equal(c.classify("cd /w\necho hi; grep -rn foo ."), "explore");
  assert.equal(c.classify("node scripts/x.js"), "other");
  assert.equal(new Classifier({ classify: { test: ["^make check"] } }).classify("make check"), "test");
  assert.equal(errorCategory(normalizeError("Error: 401 Unauthorized")), "J");
  assert.equal(errorCategory(normalizeError("npm ERR! 404 Not Found - PUT https://registry/@wix%2fpkg")), "B");
  assert.equal(errorCategory(normalizeError("cat: x.ts: No such file or directory")), "C");
});

test("project and repo naming", () => {
  assert.equal(repoFromRemote("git@github.com:wix-private/wix-vmr-repo.git"), "wix-private/wix-vmr-repo");
  assert.equal(repoFromRemote("https://github.com/jay-framework/jay"), "jay-framework/jay");
  assert.equal(projectOf("wix-private/wix-vmr-repo", "/x"), "wix-vmr-repo");
  assert.equal(projectOf(null, "/home/coder/.coderplex/sessions/jay-dev-machine/3f2a9c/worktree"), "jay-dev-machine");
  assert.equal(projectOf(null, "/home/coder/.coderplex/sessions/jay_dev_machine/3c83534c/worktree"), "jay-dev-machine");
  assert.equal(projectOf(null, "/home/coder/.coderplex/sessions/website-1a2b3c4d/worktree"), "website");
  assert.equal(projectOf(null, "/Users/y/.coderplex/local/sessions/generic/14d6123a/worktree"), "generic");
  assert.equal(projectOf(null, "/Users/y/work/jay/aiditor"), "aiditor");
});

test("rich session: every extraction rule", async () => {
  const ws = useWorkspace();
  const { main, sub } = richSession();
  const p = ws.write("-w-demo", "11111111-1111-4111-8111-111111111111", main, { truncated: true, subagents: [sub] });
  const { record: r, digest } = await extractSession(p);

  assert.equal(r.session_id, "11111111-1111-4111-8111-111111111111");
  assert.equal(r.is_interactive, true);
  assert.equal(r.bad_lines, 1, "truncated last line is counted, not fatal");
  // tokens: msg_dup once (main+sub), 12 tool messages, msg_sub
  assert.deepEqual(r.tokens.input, { fresh: 81, cache_read: 29500, cache_write: 100 });
  assert.equal(r.tokens.output, 337);
  assert.equal(r.time.agent_s, 660);
  assert.deepEqual(r.interaction, { human_prompts: 3, interrupts: 1, ask_user: 1, compactions: 1 });
  assert.deepEqual(r.output.prs, [{ repo: "wix-private/demo", number: 12 }, { repo: "wix-private/other", number: 3 }]);
  assert.equal(r.output.files_edited, 1);
  assert.equal(r.output.subagents, 1);
  assert.equal(r.tools.outliers_over_900s, 1, "241-minute sed is a user wait");
  assert.equal(r.tools.errors, 4);
  assert.deepEqual(r.tools.bash_s, { test: 120, build: 2, install: 120, ci: 300, explore: 238, other: 6 });
  assert.equal(r.context.project, "demo");

  assert.deepEqual(fr(r, "slow_cmd").map((f) => [f.sig, f.cat, f.s]).sort(), [
    ["yarn install", "A", 120],
    ["yarn vitest run <path>", "A", 80],
  ]);
  assert.deepEqual(fr(r, "rerun").map((f) => [f.sig, f.s]), [["yarn vitest run <path>", 40]]);
  assert.deepEqual(fr(r, "wide_search").map((f) => [f.sig, f.s]).sort(), [["find <path> -name <path>", 118], ["find <path> -name <str> (timed out)", 120]]);
  assert.equal(fr(r, "contention").length, 1, "only EADDRINUSE; a tool timeout is not contention");
  assert.ok(r.commands["ln -s $<path>"], `workaround recorded: ${JSON.stringify(r.commands)}`);
  assert.equal(r.commands["yarn vitest run <path>"], undefined, "timed classes are not repeated here");
  assert.deepEqual(segmentSignatures("python3 - <<'EOF'\nx=1\nEOF\ncut -c1-9 a | uniq -c; npx prettier --write a.ts", new Classifier()), ["npx prettier --write <path>"]);
  assert.deepEqual(fr(r, "ci_wait").map((f) => [f.sig, f.s]), [["gh pr checks <n> --watch", 300]]);
  assert.deepEqual(fr(r, "error").map((f) => f.cat).sort(), ["B", "E"], "registry error is B, a rejected tool use is E");
  assert.equal(fr(r, "contention")[0].cat, "K");
  assert.deepEqual(fr(r, "ask_user").map((f) => f.s), [900], "user wait capped");
  assert.equal(fr(r, "interrupt")[0].n, 1);
  assert.equal(fr(r, "compaction")[0].n, 1);
  assert.deepEqual(fr(r, "cold_start").map((f) => f.s), [120]);
  assert.equal(fr(r, "correction").length, 0, "corrections only exist once summarized");

  // digest (memory only) has what the summary needs
  assert.equal(digest.title, "Fix the loader cache");
  // every short follow-up prompt is a candidate; the summary call decides which are corrections
  assert.deepEqual(digest.correctionCandidates.map((c) => c.text.slice(0, 20)), ["no, you forgot again", "thanks, ship it"]);
});

test("non-interactive and empty sessions", async () => {
  const ws = useWorkspace();
  const sdk = new T({ entrypoint: "sdk-ts" }).human("generate seo").assistant().turn(1000);
  const r1 = (await extractSession(ws.write("-w-seo", "22222222-2222-4222-8222-222222222222", sdk))).record;
  assert.equal(r1.is_interactive, false);
  const empty = new T().raw({ type: "custom-title", customTitle: "x", sessionId: "s" });
  const r2 = (await extractSession(ws.write("-w-x", "33333333-3333-4333-8333-333333333333", empty))).record;
  assert.equal(r2.interaction.human_prompts, 0);
  assert.equal(r2.time.agent_s, 0);
  assert.deepEqual(r2.unknown_types, {});
});

function fakeClaude(dir: string): string {
  const bin = join(dir, "claude");
  writeFileSync(
    bin,
    `#!/bin/bash
cat > "${dir}/stdin.txt"
echo "MARPLE_DISABLE=$MARPLE_DISABLE" > "${dir}/env.txt"
echo "$@" > "${dir}/args.txt"
cat <<'JSON'
{"is_error":false,"result":"","modelUsage":{"claude-haiku-5-5":{}},"usage":{"input_tokens":700,"output_tokens":60},
 "structured_output":{"summary":"Added loader caching and fixed a test; PR opened.",
  "corrections":[{"index":0,"is_correction":true,"summary":"Run yarn confirm before pushing","cat":"L"}]}}
JSON
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

test("summary: generated text only, corrections become friction, recursion guard set", async () => {
  const ws = useWorkspace();
  mkdirSync(ws.home, { recursive: true });
  process.env.MARPLE_CLAUDE_BIN = fakeClaude(ws.home);
  delete process.env.MARPLE_NO_SUMMARY;
  const { main, sub } = richSession();
  ws.write("-w-demo", "44444444-4444-4444-8444-444444444444", main, { subagents: [sub] });
  const stats = await backfill({ config: {}, withSummary: true, quiet: true });
  assert.equal(stats.extracted, 1);
  assert.equal(stats.summarized, 1);

  const file = join(ws.home, "sessions", "44444444-4444-4444-8444-444444444444.json");
  const raw = readFileSync(file, "utf8");
  const r = JSON.parse(raw) as SessionRecord;
  assert.equal(r.summary?.text, "Added loader caching and fixed a test; PR opened.");
  assert.equal(r.summary?.model, "claude-haiku-5-5");
  assert.deepEqual(r.summary?.tokens, { input: 700, output: 60 });
  assert.deepEqual(r.corrections.map((c) => [c.summary, c.cat]), [["Run yarn confirm before pushing", "L"]]);
  assert.deepEqual(fr(r, "correction").map((f) => [f.sig, f.cat]), [["run yarn confirm before pushing", "L"]]);
  // Q1: nothing the user typed is stored
  for (const s of ["add caching to the loader", "you forgot again", "Fix the loader cache", "thanks, ship it", "settings.json"]) {
    assert.equal(raw.includes(s), false, `raw text leaked: ${s}`);
  }
  // the digest went to the model, with the guard set
  assert.match(readFileSync(join(ws.home, "stdin.txt"), "utf8"), /you forgot again/);
  assert.equal(readFileSync(join(ws.home, "env.txt"), "utf8").trim(), "MARPLE_DISABLE=1");
  assert.match(readFileSync(join(ws.home, "args.txt"), "utf8"), /--json-schema/);

  // second backfill: nothing to do
  const again = await backfill({ config: {}, withSummary: true, quiet: true });
  assert.equal(again.extracted, 0);
  assert.equal(again.fresh, 1);
  delete process.env.MARPLE_CLAUDE_BIN;
});

test("hook input via the CLI: context captured, input consumed, end reasons appended", () => {
  const ws = useWorkspace();
  const { main } = richSession();
  const p = ws.write("-w-demo", "55555555-5555-4555-8555-555555555555", main);
  const inputs = join(ws.home, "hook-inputs");
  mkdirSync(inputs, { recursive: true });
  const env = { ...process.env, MARPLE_HOME: ws.home, MARPLE_NO_SUMMARY: "1" };
  for (const reason of ["prompt_input_exit", "other"]) {
    const f = join(inputs, `${reason}.json`);
    writeFileSync(f, JSON.stringify({ session_id: "55555555-5555-4555-8555-555555555555", transcript_path: p, cwd: process.cwd(), reason }));
    execFileSync(process.execPath, ["src/extract.ts", "--hook-input", f], { env });
    assert.equal(existsSync(f), false);
  }
  const r = JSON.parse(readFileSync(join(ws.home, "sessions", "55555555-5555-4555-8555-555555555555.json"), "utf8")) as SessionRecord;
  assert.deepEqual(r.end_reasons, ["prompt_input_exit", "other"]);
  assert.equal(r.source, "hook");
  assert.equal(r.context.project, "marple", "git toplevel of the hook cwd (this repo has no remote)");
  assert.ok(r.context.host);
});

test("hook input without a transcript: silent when nothing was persisted, logged when the file alone is missing", () => {
  const ws = useWorkspace();
  const inputs = join(ws.home, "hook-inputs");
  mkdirSync(inputs, { recursive: true });
  const env = { ...process.env, MARPLE_HOME: ws.home, MARPLE_NO_SUMMARY: "1" };
  const logFile = join(ws.home, "marple.log");
  const send = (name: string, transcript: string) => {
    const f = join(inputs, `${name}.json`);
    writeFileSync(f, JSON.stringify({ session_id: name, transcript_path: transcript, cwd: process.cwd(), reason: "other" }));
    execFileSync(process.execPath, ["src/extract.ts", "--hook-input", f], { env });
    assert.equal(existsSync(f), false, "input consumed either way");
  };
  send("headless", join(ws.home, "no-such-project", "x.jsonl")); // e.g. claude -p with persistence off
  assert.equal(existsSync(logFile) ? readFileSync(logFile, "utf8") : "", "");
  send("lost", join(ws.home, "hook-inputs", "gone.jsonl")); // directory exists, file doesn't: worth a line
  assert.match(readFileSync(logFile, "utf8"), /lost\.json: transcript missing/);
});

test("interview: dry run by default; --yes stores a structured retro with no tools", async () => {
  const ws = useWorkspace();
  mkdirSync(ws.home, { recursive: true });
  const bin = join(ws.home, "claude");
  writeFileSync(
    bin,
    `#!/bin/bash
echo "$@" > "${ws.home}/iargs.txt"
cat > /dev/null
cat <<'JSON'
{"is_error":false,"result":"","modelUsage":{"claude-sonnet-5-5":{}},"usage":{"input_tokens":5,"cache_creation_input_tokens":120000,"output_tokens":900},
 "structured_output":{"outcome":"shipped","blockers":[{"summary":"vitest suite slow on every change","cat":"A","minutes_lost":25,"evidence":"yarn vitest run, 40s x 12"}],
  "one_fix":"add a fast targeted test script","missing_knowledge":"which tests cover the loader","repeated_rules":["run yarn confirm before pushing"],
  "access_issues":[{"tool":"wix cli","kind":"missing_credential","resolved_by":"user","minutes_lost":30,"summary":"site token missing until the user provided one"}]}}
JSON
`,
  );
  chmodSync(bin, 0o755);
  process.env.MARPLE_CLAUDE_BIN = bin;
  const { main } = richSession();
  ws.write("-w-demo", "66666666-6666-4666-8666-666666666666", main);
  await backfill({ config: {}, withSummary: false, quiet: true });
  const { runInterviews } = await import("../src/interview.ts");

  const dry = await runInterviews({ minAgentMin: 1, max: 5, yes: false, config: {}, quiet: true });
  assert.equal(dry.dry_run, true);
  assert.equal(dry.sessions, 1);
  assert.equal(existsSync(join(ws.home, "iargs.txt")), false, "dry run calls nothing");

  const res = await runInterviews({ minAgentMin: 1, max: 5, yes: true, config: {}, quiet: true });
  assert.equal(res.interviewed, 1);
  const r = JSON.parse(readFileSync(join(ws.home, "sessions", "66666666-6666-4666-8666-666666666666.json"), "utf8")) as SessionRecord;
  assert.equal(r.interview?.outcome, "shipped");
  assert.equal(r.interview?.blockers[0].cat, "A");
  assert.deepEqual(r.interview?.tokens, { input: 120005, output: 900 });
  const args = readFileSync(join(ws.home, "iargs.txt"), "utf8");
  assert.match(args, /--resume 66666666-6666-4666-8666-666666666666 --fork-session/);
  assert.match(args, /--tools  --strict-mcp-config/, "no tools for the interview");
  assert.deepEqual(r.interview?.access_issues.map((a) => [a.tool, a.resolved_by]), [["wix cli", "user"]]);
  const again = await runInterviews({ minAgentMin: 1, max: 5, yes: true, config: {}, quiet: true });
  assert.equal(again.sessions, 0, "already interviewed");
  const redo = await runInterviews({ minAgentMin: 1, max: 5, yes: false, config: {}, quiet: true, redo: true });
  assert.equal(redo.sessions, 1, "--reinterview selects it again");
  delete process.env.MARPLE_CLAUDE_BIN;
});

test("parallel tool calls share one wall-clock wait (counted once)", async () => {
  const ws = useWorkspace();
  const t = new T().human("look around").parallel(["cat a.java", "cat b.java", "cat c.java"], 96).turn(100_000);
  const { record: r } = await extractSession(ws.write("-w-par", "77777777-7777-4777-8777-777777777777", t));
  assert.equal(r.tools.bash_s.explore, 96, "not 3 x 96");
  assert.equal(fr(r, "wide_search").reduce((n, f) => n + f.s, 0), 96);
});

test("DL#03 auth friction: login commands, auth errors, user ! logins; sandbox denials are not auth", async () => {
  const ws = useWorkspace();
  const t = new T()
    .human("publish the page")
    .bash("mcp-s-cli check-auth", 2)
    .bash("coderplex-ctl setup ask browser --title 'Log in to Wix'", 300)
    .bash("coderplex-ctl setup ask browser --title 'Log in to Wix'", 200) // a rerun of a login wait: still auth, not B
    .bash("npx wix publish", 4, { error: true, out: "Error: 401 Unauthorized - token expired, run wix login" })
    .bash("cat /etc/shadow", 1, { error: true, out: "cat: /etc/shadow: Permission denied" }) // no auth context
    .bash('grep -n "login" src/auth.ts', 1) // mentions login, is not one
    .bash("gh api user -q .login", 1)
    .human("<bash-input>wix login</bash-input>")
    .turn(600_000);
  const { record: r } = await extractSession(ws.write("-w-auth", "88888888-8888-4888-8888-888888888888", t));
  const auth = fr(r, "auth").map((f) => [f.sig, f.n, f.s]);
  assert.deepEqual(auth.sort(), [
    ["bash: error: <n> unauthorized - token expired, run wix login", 1, 4],
    ["coderplex-ctl setup ask browser --title <str>", 2, 500],
    ["mcp-s-cli check-auth", 1, 2],
    ["user ran: wix login", 1, 0],
  ]);
  assert.equal(fr(r, "rerun").length, 0);
  assert.equal(fr(r, "error").length, 1, "the sandbox permission denial stays a plain error");
  assert.equal(r.interaction.human_prompts, 1, "a ! command is not a prompt");
});
