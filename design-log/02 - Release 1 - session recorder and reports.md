# DL#02: Release 1, the session recorder and reports

Status: **Design**, awaiting approval. Builds on DL#01.

## Decisions for the Implementer (TL;DR)

- **Two parts only:**
  1. A `SessionEnd` hook that writes **one JSON file per session** to `~/.marple/sessions/<session-id>.json`.
  2. A **`report` skill** (`/marple:report`) that tells Claude how to turn those files into a report, with KPIs, papercuts across all sessions, and outlier villains.
- **No interview, no sweeper, no dashboard, no network** in release 1.
- **TypeScript, run directly by Node (≥ 22.18).** No build step, no runtime dependencies, Node built-ins only.
  - ✅ Node runs `.ts` files natively on both machines: v24.22.2 on the laptop and v26.13.1 on Coder (`node t.ts`, 2026-12-24).
  - So the code uses **erasable syntax only**: no `enum`, no `namespace`, no parameter properties, and `import type` for types.
  - `tsc --noEmit` is a dev-only type check.
- **The hook must find `node` itself.** ✅ `node` is not on a bare `PATH` on either machine (nvm on the laptop, fnm on Coder). `session-end.sh` tries `command -v node`, then the known nvm, fnm and Homebrew locations. If it finds none, it logs and exits 0.
- **The hook must never slow down or break an exit.**
  - `hooks/session-end.sh` reads stdin, starts the extractor **detached**, and exits at once.
  - ✅ A detached child survives every exit path that fires the hook (DL#01 §6).
- **One extractor, three callers:** the hook (one transcript), backfill (`--all`), and the report skill (to refresh stale records).
- **A record is a pure function of the transcript, plus context captured at hook time** (git remote, branch, host).
  - Re-running overwrites the record (idempotent), so a resumed session that ends again gets a full re-extraction.
  - Context captured at hook time is kept when a record is overwritten.
- **Aggregation is deterministic code, not Claude.** `src/report.ts` computes the KPI tables and the papercut table. The skill uses Claude for interpretation and for digging into transcripts.
- **Two lenses on blockers:**
  - **Villains:** deep dives into the outlier sessions.
  - **Papercuts:** every session's friction events, grouped by normalized signature across all sessions and ranked by total time and by how many sessions they hit.

  Many small, recurring costs ("killed by a thousand papercuts") are invisible in any one session. Finding them is the Marple method.
- **KPI definitions are fixed by DL#01.**
  - deliverables = max(unique PRs, 1) per session
  - tokens reported as input · output, never dollars
  - agent-hours = Σ `turn_duration`
- **Store numbers, normalized signatures and a short generated summary. Never raw titles, prompts or commands** (Q1).
  - The summary is one sentence of up to 25 words, written by a detached `claude -p --model haiku --no-session-persistence` call from an in-memory digest. The digest is never written to disk.
  - The call runs with `MARPLE_DISABLE=1`, so its own `SessionEnd` is skipped. ✅ The variable reaches the hook (`log2.jsonl` test, 2026-12-24).

## Background

DL#01 measured velocity once, by hand, with throwaway scripts. Transcripts expire after 30 days, coderplex worktrees disappear when their task ends, and re-parsing 100+ MB of JSONL is slow. Marple makes the measurement continuous and turns the report into a single command.

## Problem

1. Capture each session's metrics when it ends, cheaply and reliably, without the user noticing.
2. Let a user, or Claude on their behalf, produce a velocity report at any time from what was captured.

## Prior Art / Adjacent Mechanisms

| Mechanism | Solves / constrains |
|---|---|
| DL#01 scripts (`research/2026-12-agent-velocity/*.py`) | ♻️ The parsing rules, classifiers and KPI math. They get ported into the extractor. They are not reusable as-is: they read every transcript at once and use hard-coded project maps. |
| Claude Code transcripts (`~/.claude/projects/<dir>/<id>.jsonl` + `<id>/subagents/*.jsonl`) | The only input. ✅ The record shapes used are listed in DL#01 Method. |
| `SessionEnd` hook | ✅ The trigger (DL#01 §6). It constrains us to a 1.5-second budget and misses `kill -9`, idle sessions and SSH drops. |
| `cleanupPeriodDays` | Constrains backfill depth. The report should warn when it isn't set. |
| Plugin skills | The null hypothesis for "a tool for Claude". A `SKILL.md` plus a script that Claude runs needs no MCP server, which is new surface we don't need. |

Null hypothesis for the hook: can the report skill alone parse transcripts on demand, with no hook? No. Transcripts expire, worktree `cwd` and git remote are gone after the session ends, and parsing everything each time takes minutes. The hook is the minimum new surface.

## Questions and Answers

1. **Q: What text may a record contain?** Prompts and commands can hold secrets and private content.
   **Proposed:**
   - Keep the session title (`ai-title` / `custom-title`), the first prompt truncated to 200 characters, and the 10 slowest Bash commands truncated to 120 characters, with `KEY=value`, `--token …` and URL credentials redacted.
   - No assistant text and no tool outputs.
   - Open: is the first prompt OK, or titles only?

   **A (user decision): neither. Record a short summary of what the session was about, not raw titles or text.**
   - The extractor builds a digest in memory only. It holds the repo, the `ai-title`, the first 5 human prompts (each cut to 300 characters), the top friction signatures, the PR count, and the file types edited.
   - It sends the digest to `claude -p --model haiku --no-session-persistence` and asks for one sentence of up to 25 words saying what the session was about, with no names, secrets or paths.
   - Only that sentence is stored (`summary.text`).
   - Slow commands are stored as normalized signatures only (`friction[].sig`), never as raw command lines.
   - ✅ Tested on 2026-12-24: 5s, and the result was "Bazel build fix for missing second-party pins, followed by a rerun of the `//jay/...` build and a PR opened in wix-private/wix-vmr-repo."
   - The call cost ~27k input tokens, almost all of it Claude Code's own system prompt, plus 57 output tokens. Phase 0 tries `--system-prompt` and a tool-less setup to get under 5k.
2. **Q: Backfill in release 1?**
   **Proposed: yes.** `node src/extract.ts --all` runs the same code over every transcript that has no record or a stale one. It covers the hook's gaps (`kill -9`, SSH drops) and imports existing history on install. The cost is one loop.
3. **Q: Python or Node?**
   ~~A: Python. It is present on both target machines.~~
   **A (user decision): TypeScript**, run by Node's built-in type stripping, so there is no build step. ✅ Node ≥ 24 is on both machines, but only through a version manager. Claude Code's native binary does not bundle Node (✅ `claude` is a native binary on both machines), so the hook resolves `node` explicitly (see Hook).
9. **Q: Why dig into only the top 3 outlier sessions?**
   **A (user):** That's not enough. Also aggregate blockers and slow factors across **all** sessions, to find what kills velocity by a thousand papercuts.
   - The extractor records **friction events** per session (see Friction events).
   - `report.ts` groups them by signature across sessions.
   - The skill reviews the top papercuts by total time and by sessions affected, samples a few occurrences of each to confirm the cause, and assigns the taxonomy.
   - Outlier deep dives remain as the second lens.
10. **Q: Can repeated human corrections (category L, for example "run yarn confirm before push" repeated 5×) be detected without storing prompts?**
    **Proposed:** keep a normalized fingerprint of each short correction-like prompt: lowercased, numbers and paths stripped, cut to 80 characters, and only for prompts under 200 characters that match correction cues ("no,", "don't", "always", "you forgot", "again", "I told you"). That's enough to group repeats across sessions.
    Open: acceptable alongside Q1?
    Note after Q1's answer: a fingerprint is derived text, so it doesn't sit well with "no raw text". An alternative is to let the summarizer also return up to 3 normalized "rules the human had to repeat", as short abstract phrases like "run lint before push". Cross-session grouping then works on those phrases.
4. **Q: How is the project identified?**
   **A:** At hook time, `git -C <cwd> remote get-url origin` becomes `repo` (for example `wix-private/wix-vmr-repo`). If there is no remote, use the git top-level directory name, and if that fails, the `cwd` basename. Backfill can't do this, so it falls back to the project directory name with worktree suffixes stripped.
5. **Q: How are Bash commands classified?**
   **A:** Use the default regexes from DL#01 (`test`, `build`, `install`, `ci`, `explore`, `other`). Users can extend them in `~/.marple/config.json` (`{"classify": {"test": ["my-test-cmd"]}}`).
6. **Q: What about `claude -p` and SDK sessions?**
   **A:** Record them with `entrypoint` and `is_interactive`. The report excludes them by default.
7. **Q: Where does the report go?**
   **A:** To `~/.marple/reports/<YYYY-MM-DD>-<scope>.md`, plus a short summary in chat. HTML or Stash publishing is out of scope.
8. **Q: What about laptop + Coder in one report?**
   **A:** Deferred. Release 1 reports the local `~/.marple`. A user can copy another machine's `sessions/` into `~/.marple/imported/<host>/`, and the aggregator reads both. That's a directory convention, not a feature.

## Design

```mermaid
flowchart LR
  CC[Claude Code exits] -->|SessionEnd stdin JSON| H[hooks/session-end.sh]
  H -->|detached| X[src/extract.ts]
  X --> T[(transcript + subagents)]
  X --> R[(~/.marple/sessions/ID.json)]
  U[/marple:report/] --> S[skills/report/SKILL.md]
  S --> A[src/report.ts]
  A --> R
  A -->|KPIs + papercut table| S
  S -->|sample papercuts, dig into outliers| T
  S --> O[(~/.marple/reports/*.md)]
```

### Files

```
marple/
  .claude-plugin/plugin.json
  hooks/hooks.json             # registers SessionEnd → session-end.sh
  hooks/session-end.sh         # read stdin, resolve node, detach extractor, exit 0
  src/extract.ts               # CLI: transcript → record (--hook-input F | --transcript P | --all)
  src/transcript.ts            # streaming JSONL reader, record types
  src/metrics.ts               # time, tokens, tools, PRs, interaction
  src/friction.ts              # friction events + signature normalization
  src/report.ts                # CLI: records → KPI + papercut tables (md | json)
  src/summary.ts               # in-memory digest → claude -p haiku → summary.text
  src/types.ts                 # SessionRecord v1, FrictionEvent
  skills/report/SKILL.md       # how Claude builds the report
  test/fixtures/*.jsonl        # synthetic transcripts
  test/*.test.ts               # node --test
  package.json, tsconfig.json  # dev only: typescript + @types/node for tsc --noEmit
```

- **Runtime:** `node src/extract.ts`. No compile step, and no `node_modules` needed at runtime.
- **Large transcripts are read line by line,** with `readline` over a stream. Laptop vmr transcripts reach 100+ MB.

### Hook

`hooks/hooks.json` (⚠️ assumed plugin hook format; verify in phase 0):

```json
{"hooks": {"SessionEnd": [{"hooks": [{"type": "command",
  "command": "${CLAUDE_PLUGIN_ROOT}/hooks/session-end.sh"}]}]}}
```

`hooks/session-end.sh`:

```bash
#!/bin/bash
[ -n "$MARPLE_DISABLE" ] && exit 0
in=$(cat)
mkdir -p "$HOME/.marple/hook-inputs"
f="$HOME/.marple/hook-inputs/$(date +%s)-$$.json"
printf '%s' "$in" > "$f"
NODE=$(command -v node || ls -d "$HOME"/.nvm/versions/node/*/bin/node \
  "$HOME"/.local/share/fnm/aliases/default/bin/node /opt/homebrew/bin/node \
  /usr/local/bin/node 2>/dev/null | tail -1)
[ -x "$NODE" ] || { echo "$(date) marple: node not found" >>"$HOME/.marple/marple.log"; exit 0; }
# git context must be read now; the worktree may be deleted soon
( nohup "$NODE" "${CLAUDE_PLUGIN_ROOT}/src/extract.ts" --hook-input "$f" \
    >>"$HOME/.marple/marple.log" 2>&1 & )
exit 0
```

- **Stdin is saved to a file before detaching**, so the detached child doesn't depend on the parent's pipe.
- **The extractor captures git context first**, then parses, writes the record atomically (temp file + rename), and deletes the input file.
- **Leftover input files are retried by `--all`.**

### Summary

After the record is written, `extract.ts` (`src/summary.ts`) does the following:

1. Builds the digest (Q1) in memory.
2. Resolves `claude` the same way the hook resolves `node`: `command -v claude`, then `~/.local/bin/claude`, then `/opt/homebrew/bin/claude`.
3. Spawns the summary call and waits up to 60s:
   ```bash
   MARPLE_DISABLE=1 claude -p --model haiku --no-session-persistence --output-format json \
     "<fixed instruction>" < digest
   ```
4. Re-reads the record, sets `summary`, and writes it atomically.

- **If the call fails**, it leaves `summary: null` and logs the error. `--all` retries any record whose summary is null, as long as the transcript still exists.
- **The summary call's own tokens** are kept in `summary.tokens`, so the overhead marple adds is visible in the reports.
- **Config:** `~/.marple/config.json` `{"summary": {"enabled": true, "model": "haiku"}}`.

### Record (schema v1)

```jsonc
{
  "schema": 1,
  "session_id": "58452b0b-…",
  "transcript_path": "/Users/yoav/.claude/projects/…/58452b0b-….jsonl",
  "extracted_at": "2026-12-24T09:12:03Z",
  "source": "hook",                  // hook | backfill
  "end_reasons": ["prompt_input_exit"],  // appended each time the hook fires
  "context": { "cwd": "…", "repo": "wix-private/wix-vmr-repo", "branch": "fix-x",
               "host": "coder-yoav-jay", "env": "coder", "claude_version": "2.1.358" },
  "entrypoint": "cli", "is_interactive": true,
  "summary": { "text": "Fixed a Bazel build broken by stale second-party pins and opened a PR.",
               "model": "claude-haiku-5-5", "tokens": { "input": 4100, "output": 40 },
               "at": "2026-12-24T09:12:09Z" },   // null until generated
  "time": { "start": "…", "end": "…", "wall_s": 0, "active_s": 0, "agent_s": 0,
            "model_step_median_s": 0 },
  "tokens": { "input": { "fresh": 0, "cache_read": 0, "cache_write": 0 }, "output": 0,
              "by_model": { "claude-opus-5-5": { "input": 0, "output": 0 } } },
  "context_tokens": { "median": 0, "p90": 0 },
  "interaction": { "human_prompts": 0, "interrupts": 0, "ask_user": 0, "compactions": 0 },
  "tools": { "calls": 0, "errors": 0, "error_s": 0,
             "bash_s": { "test": 0, "build": 0, "install": 0, "ci": 0, "explore": 0, "other": 0 },
             "by_name": { "Bash": 0, "Edit": 0 }, "outliers_over_900s": 1,
             "slowest": [ { "class": "build", "s": 305, "sig": "bazel build //jay/<path>" } ] },
  "output": { "prs": [ { "repo": "wix-private/wix-vmr-repo", "number": 1234 } ],
              "files_edited": 0, "subagents": 0 },
  "friction": [   // one entry per signature in this session (see Friction events)
    { "kind": "slow_cmd", "sig": "yarn install", "cat": "A", "n": 3, "s": 412 },
    { "kind": "error", "sig": "registry 404 @wix/<pkg>", "cat": "B", "n": 2, "s": 95 },
    { "kind": "rerun", "sig": "yarn vitest run <path>", "cat": "A", "n": 4, "s": 180 },
    { "kind": "correction", "sig": "run yarn confirm before push", "cat": "L", "n": 1, "s": 0 }
  ]
}
```

### Friction events

The extractor emits these deterministically, per session, grouped by `(kind, sig)`. Signatures are normalized so the same papercut matches across sessions:
- lowercased
- absolute paths reduced to their last segment, or `<path>`
- hex, UUIDs, numbers, ports and PR numbers replaced with `<id>` / `<n>`
- command flags kept, arguments trimmed

| kind | Trigger | Default category | `s` (time cost) |
|---|---|---|---|
| `slow_cmd` | A Bash call over 30s, signature = normalized command | from the class: test/build → A, install → A, ci → F | the call's duration |
| `error` | A tool result with `is_error`, signature = the first normalized line of the error | B, or J if it matches `401|403|expired|login|token`, or C for not found / no such file | the failed call's duration |
| `rerun` | The same command signature run again within 10 minutes, with no edit in between (flaky or "try again") | B | duration of the repeats |
| `wide_search` | `find /`, `grep -r` from `/` or `$HOME`, or a search over 60s | C | duration |
| `cold_start` | Install and build time before the first edit of the session | A | that time |
| `ci_wait` | `gh pr checks`, `gh run watch`, or `sleep` in a CI-poll loop | F | duration |
| `compaction` | A `compact_boundary` record | H | 0 (it's counted) |
| `interrupt` | `[Request interrupted` | E | 0 |
| `correction` | A short human prompt matching correction cues (Q10) | L / E | 0 |
| `ask_user` | An AskUserQuestion call | E | the wait |
| `contention` | `EADDRINUSE`, a port already in use, lock files, test timeouts | K | duration |

- **The categories are first guesses.** The report skill confirms them or re-assigns them.
- **Classifier and cue lists are data**, in `src/friction.ts`, extendable through `~/.marple/config.json`.

### Extraction rules

♻️ These come from DL#01 Method, and each one gets a fixture test.

- **Assistant messages:** deduplicate by `message.id`, across the main transcript and `subagents/*.jsonl`.
- **Agent time:** `agent_s` = Σ `system/turn_duration.durationMs`, main transcript only.
- **Active time:** `active_s` sums the gaps between consecutive records, with each gap capped at 600s.
- **Tokens:** input = `input_tokens` + `cache_read_input_tokens` + `cache_creation_input_tokens`; output = `output_tokens`.
- **Tool durations:** pair `tool_use.id` with its `tool_result`. Calls over 900s are counted in `outliers_over_900s` and left out of `bash_s` (user waits). AskUserQuestion time is excluded.
- **PRs:** from `pr-link` records, unique by `(prRepository, prNumber)`.
- **Human prompts:** user records with string content not starting with `<`, or with `origin.kind == "human"`.
- **Missing fields:** never crash on a missing field. Count unknown record types into `"unknown_types"`, so schema drift is visible.

### Report skill

`skills/report/SKILL.md`, in outline:

1. Run `node ${CLAUDE_PLUGIN_ROOT}/src/extract.ts --all --quiet` to refresh stale or missing records.
2. Run `node ${CLAUDE_PLUGIN_ROOT}/src/report.ts --since <date> [--project X] --format md`. It returns:
   - **KPI table** per project × environment: sessions, deliverables, agent-hours/PR, input and output tokens per PR, input and output tokens per agent-hour, median context.
   - **Time breakdown:** model, test, build, install, ci, explore, other.
   - **Papercut table:** friction grouped by `(kind, sig)` across all sessions, with total time, occurrences, sessions affected, projects affected, and a few example session ids. It comes ranked twice: by total time, and by sessions affected.
   - **Category totals:** time and sessions per taxonomy code A–L, per project.
   - **Outlier sessions:** worst agent-hours/PR, most input tokens/PR, most friction time.
3. **Papercuts lens:**
   - Go through the top ~20 signatures from each ranking.
   - Merge signatures that are the same problem.
   - For each surviving papercut, open 2–3 example sessions near the event, confirm the cause, and fix its category.
   - Estimate its share of agent time, and say what would remove it: a validation, a doc, or a tool, in the order the design-log rule prefers.
4. **Villains lens:** for the top 3 outlier sessions, read the transcripts around their slow commands and errors, and name each blocker with evidence.
5. Write the report using the template, opening with the name note.
6. Save it to `~/.marple/reports/` and give a 5-line summary in chat.

Report template:

```markdown
# Marple report: <scope>, <date range>
> *Named after Agatha Christie's Miss Marple, who solved cases by noticing that small,
> ordinary details repeat ("that reminds me of…"). Marple does the same with your agent
> sessions: it records every one and looks for the delays that keep coming back.*

## Headline            ← one sentence: what's slowest and why
## KPIs                ← project × env table (deliverables = max(PRs,1)/session; tokens in · out)
## Where the time goes ← model / test / build / install / ci / explore
## Papercuts           ← recurring friction across sessions: signature, total time, sessions hit,
                         category, confirmed cause, fix (validation → doc → tool)
## Category totals     ← A–L time share per project
## Villains            ← outlier sessions: what went wrong, evidence (session, time, command)
## Recommendations     ← each with the KPI it should move
## Caveats             ← sessions excluded, small samples, retention warning
```

## Verification Criteria

1. **The hook is invisible.** `claude` exit time grows by less than 100 ms (median of 10 exits with and without the plugin), and nothing is printed on exit.
2. **Coverage.** The DL#01 §6 matrix, re-run with the plugin installed, gives a record for every path marked ✅. After `--all`, the ❌ paths have records too.
3. **Correctness.** On the Dec 2026 transcripts, `report.ts` reproduces the DL#01 numbers: agent-hours per PR exactly (same rounding), and tokens per PR within 1%.
3b. **Papercuts are found.** On the Dec 2026 transcripts, the papercut table surfaces the recurring problems that DL#01's reviewers found by hand:
   - the dev-machine `node_modules` symlink workaround (8+ sessions)
   - "run yarn confirm before push" repeated (5×)
   - `find /` scans of 115–120s
   - cold-worktree installs and builds in jay
   - registry and network errors on the laptop

   Each should land in the top 20 of at least one ranking.
4. **Idempotence.** Resume a session, add a turn and exit. The record has a later `end` and larger tokens, and `end_reasons` has two entries.
5. **Robustness.** A truncated last line, an unknown record type or a missing `usage` produces a record and a log line, not a crash.
6. **Coder.** Release 1 installed on `yoav/jay` produces records for coderplex sessions, with `repo` read from the worktree's git remote.
7. **Report.** `/marple:report` writes a report that has the name note, the KPI table with tokens per PR and tokens per agent-hour, a papercuts section with confirmed causes, and at least one villain cited with evidence.
7b. **Summary.**
   - 95% of interactive sessions on the test data get a summary of up to 25 words.
   - No record contains a raw prompt, title or command line. A test greps the records for the fixtures' prompt strings.
   - The summary call adds no transcript and does not trigger another summary.
   - Its input is under 5k tokens.
8. **Type safety.** `npx tsc --noEmit` passes, and `node --test` runs all tests directly on the `.ts` sources.

## Scope Pre-mortem (not handled in release 1)

| Gap | Decision |
|---|---|
| Agent self-report and the post-session interview | Own DL (release 2). Needs the recursion guard and calibration. |
| Sweeper for idle, killed or disconnected sessions | Own DL. `--all` covers it by hand until then. |
| CI-gated fix cycles, wall-clock to green PR | Own DL. Needs `gh` and PR timelines. |
| Merging machines and teams, central store | Deferred. The `imported/<host>/` convention only. |
| Reading every transcript in full (digests of all sessions) | Deferred. Papercuts come from deterministic friction events over all sessions, and Claude samples only examples of each. |
| Semantic friction that has no deterministic signal (wrong theories, design churn: categories D and E) | Partly covered by `correction` and `interrupt` events. Full coverage comes with the self-report (release 2). |
| HTML or Stash publishing, dashboards | Deferred. |
| Transcripts from other agents (Codex, Cursor) | Out of scope. |
| Retention management (`cleanupPeriodDays`) | The report warns only. It never edits settings. |

## Implementation Plan

0. **Resolve assumptions.**
   - The plugin layout (`.claude-plugin/plugin.json`, `hooks/hooks.json`, `skills/<name>/SKILL.md`).
   - `${CLAUDE_PLUGIN_ROOT}` in hook commands.
   - Whether plugin `SessionEnd` hooks get the same stdin and budget.
   - Which `PATH` a hook gets in an interactive session and in a coderplex-launched session, and whether a detached child can find `claude`.
   - The smallest setup for the summary call (a minimal `--system-prompt`, no tools) that gets its input under 5k tokens.
   - Local install with `claude --plugin-dir`.

   Check each with a minimal plugin and the DL#01 test hook.
1. **Fixtures first.** Synthetic transcripts covering:
   - PRs that repeat
   - subagents
   - compaction
   - a 241-minute outlier
   - a truncated line
   - sdk-ts
   - no prompts
   - each friction kind
2. **`extract.ts`,** with `transcript.ts`, `metrics.ts` and `friction.ts`. Single mode and `--all`, with `node --test` unit tests. Then run it on the real transcripts and compare against DL#01 (criterion 3).
3. **The hook,** `session-end.sh` + `hooks.json`. Re-run the exit matrix (criteria 1, 2, 4).
3b. **`summary.ts`.** The digest, the summary call and the retry in `--all`. Includes the no-raw-text test (criterion 7b).
4. **`report.ts`.** KPI, papercut and category tables in markdown and JSON, with tests. Check criterion 3b on the real data.
5. **`skills/report/SKILL.md`,** then a live report on the laptop data (criterion 7).
6. **Coder install** (criterion 6), then append Implementation Results.

## Examples

✅ The hook detaches, and stdin is saved before the fork:
```bash
printf '%s' "$in" > "$f"; ( nohup "$NODE" src/extract.ts --hook-input "$f" >>log 2>&1 & ); exit 0
```
❌ Parsing inline in the hook. It gets killed at 1.5 seconds on large transcripts (laptop vmr transcripts reach 100+ MB):
```bash
node src/extract.ts --transcript "$transcript_path"   # blocks exit, may be cut off
```
✅ Count deliverables per session:
```ts
const deliverables = records.reduce((n, r) => n + Math.max(r.output.prs.length, 1), 0);
```
✅ Papercut signatures that match across sessions:
```ts
normalizeCmd("cd /home/coder/.coderplex/sessions/jay-3f2a/worktree && yarn vitest run src/a.test.ts")
// → "yarn vitest run <path>"
```
❌ Raw command text as the key. Every worktree path is unique, so nothing ever groups.
✅ Erasable TypeScript only, so Node can run it without a build:
```ts
export type FrictionKind = "slow_cmd" | "error" | "rerun" | "wide_search" | "cold_start";
```
❌ `enum FrictionKind { … }`. Node's type stripping rejects it.
❌ Count unique PRs per project. Exploration sessions disappear, and a project with no PRs divides by zero.

## Trade-offs

- **One file per session rather than a single JSONL log.** Writes are idempotent and atomic, and there are no locks across parallel sessions (K-type contention, DL#01 §5). The cost is many small files, which is fine for thousands of sessions a year.
- **TypeScript on Node's built-in type stripping, rather than a compiled bundle or Python.** It's the user's language, with types and no build. The costs: it needs Node ≥ 22.18 at a path the hook can find, and it limits us to erasable syntax. The hook logs and skips, rather than failing, when no suitable Node is found.
- **Deterministic friction events plus Claude sampling, rather than Claude reading every session.** It scales to thousands of sessions and is reproducible, and Claude's attention goes where the numbers point. It misses friction that has no textual signal, until the self-report arrives in release 2.
- **Deterministic aggregator plus a Claude skill, rather than Claude computing the KPIs.** Numbers stay reproducible and testable. Claude adds interpretation and evidence.
- **A generated summary, rather than raw titles or prompts, or no text at all.** Reports can still say "what was this session" without storing anything the user typed. The costs: one small model call per session (its tokens are recorded), a dependency on the `claude` CLI, and summaries that can be vague or wrong. Hence the 25-word cap and the fixed instruction.
