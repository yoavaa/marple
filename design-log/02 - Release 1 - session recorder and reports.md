# DL#02: Release 1, the session recorder and reports

Status: **Implemented** (phases 0–8). Criterion 10 failed as written, so interviews ship labeled uncalibrated. Builds on DL#01.

## Decisions for the Implementer (TL;DR)

- **Release 1 has these parts:**
  1. A `SessionEnd` hook that writes **one JSON file per session** to `~/.marple/sessions/<session-id>.json`.
  2. **Backfill** (`extract.ts --all`) for missed and historical sessions, with an **optional one-off agent interview** (`--interview`) (Q2).
  3. **Sync** (`sync.ts`), which pulls records from remote machines (such as the Coder workspace) into the local `sessions/` folder (Q8).
  4. A **`report` skill** (`/marple:report`) that syncs, then turns the records into a report: KPIs, papercuts across all sessions (including clustered human corrections), and outlier villains.
- **Not in release 1:** the live per-session interview from the hook, a sweeper, dashboards, and any network access other than the configured remotes.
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

   **A (user): yes.** Also, the backfill may run the **agent interview** (DL#01 Q&A) as an optional one-off, with `--all --interview` (see Interview).
   - It's off by default, because it re-reads each old session's context with a cold cache.
   - It always shows a token estimate and asks before running.
   - The live, per-session interview from the hook stays in release 2.
3. **Q: Python or Node?**
   ~~A: Python. It is present on both target machines.~~
   **A (user decision): TypeScript**, run by Node's built-in type stripping, so there is no build step. ✅ Node ≥ 24 is on both machines, but only through a version manager. Claude Code's native binary does not bundle Node (✅ `claude` is a native binary on both machines), so the hook resolves `node` explicitly (see Hook).
4. **Q: How is the project identified?**
   **A:** At hook time, `git -C <cwd> remote get-url origin` becomes `repo` (for example `wix-private/wix-vmr-repo`). If there is no remote, use the git top-level directory name, and if that fails, the `cwd` basename. Backfill can't do this, so it falls back to the project directory name with worktree suffixes stripped.
5. **Q: How are Bash commands classified?**
   **A:** Use the default regexes from DL#01 (`test`, `build`, `install`, `ci`, `explore`, `other`). Users can extend them in `~/.marple/config.json` (`{"classify": {"test": ["my-test-cmd"]}}`).
6. **Q: What about `claude -p` and SDK sessions?**
   **A:** Record them with `entrypoint` and `is_interactive`. The report excludes them by default.
7. **Q: Where does the report go?**
   **A:** To `~/.marple/reports/<YYYY-MM-DD>-<scope>.md`, plus a short summary in chat. HTML or Stash publishing is out of scope.
8. **Q: What about laptop + Coder in one report?**
   ~~A: Deferred. Release 1 reports the local `~/.marple`. A user can copy another machine's `sessions/` into `~/.marple/imported/<host>/`, and the aggregator reads both. That's a directory convention, not a feature.~~
   **A (user): in scope.** The plugin runs on both machines, and each one records its own sessions. When the skill runs on the laptop, it **pulls the remote records and keeps them locally** (see Sync).
   - Remotes are configured as command prefixes that run a shell on the other machine, for example `~/.coderplex/bin/coder ssh yoav/jay --`.
   - Session ids are UUIDs, and every record carries `context.host` and `context.env`, so records from different machines can share one `sessions/` folder.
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

    **A (user): keep a summary of each human correction.**
    - The extractor picks candidate corrections deterministically:
      - prompts that match correction cues
      - prompts that follow an interrupt
      - short prompts right after an agent action that change direction
    - The same Haiku call that writes the session summary returns one entry per candidate: `{ "summary": "≤15 words, abstract (e.g. 'run yarn confirm before pushing')", "cat": "L|E|D", "is_correction": true|false }`.
    - Non-corrections are dropped. Only the summaries are stored (`corrections[]`), and each one also becomes a `correction` friction event whose `sig` is the summary.
    - Matching identical summaries is not enough for grouping across sessions, because the same rule gets phrased differently. So `report.ts` lists every correction summary with its counts, and the skill clusters them semantically in the papercuts lens (for example, "run yarn confirm before push" ×5 across jay sessions).

## Design

```mermaid
flowchart LR
  CC[Claude Code exits] -->|SessionEnd stdin JSON| H[hooks/session-end.sh]
  H -->|detached| X[src/extract.ts]
  X --> T[(transcript + subagents)]
  X --> R[(~/.marple/sessions/ID.json)]
  U[/marple:report/] --> S[skills/report/SKILL.md]
  S -->|1. pull| Y[src/sync.ts]
  Y -->|remote cmd: coder ssh …| RM[(remote ~/.marple/sessions)]
  Y --> R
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
  src/summary.ts               # in-memory digest → claude -p haiku → summary + correction summaries
  src/interview.ts             # optional backfill interview (resume + fork, JSON schema)
  src/interview.schema.json    # structured answer the interview must return
  src/sync.ts                  # CLI: pull records from configured remotes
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
- **Correction summaries come from the same call** (Q10). The digest also carries each candidate correction prompt in memory. The call returns `{ "summary": "...", "corrections": [{ "summary", "cat", "is_correction" }] }`, checked with `--json-schema`.

### Interview (optional, backfill only)

`extract.ts --all --interview [--since D] [--project P] [--min-agent-min 10] [--max N] [--yes]`

1. **Select sessions** that have a transcript and no `interview` yet, and that are interactive and above the agent-time threshold.
2. **Estimate the cost.** For each session, it's about the last context size from the transcript, read with a cold cache, plus ~1k output. Print the total and the per-project totals, and ask for confirmation unless `--yes` is given. (For example, laptop vmr sessions run 150–320k input tokens each.)
3. **Run each interview one at a time:**
   ```bash
   MARPLE_DISABLE=1 claude -p --resume <id> --fork-session --no-session-persistence \
     --output-format json --json-schema "$(cat interview.schema.json)" "<fixed retro prompt>"
   ```
   ✅ `--resume <id>` works from a different directory (tested 2026-12-24, from the scratchpad), so a deleted worktree `cwd` doesn't block it. ⚠️ Confirmed only for a short `-p` session so far. Phase 0 re-checks an interactive session.
4. **Store** the result in `interview`, plus the interview's own tokens.

The answer schema, where every field is a generated summary, never a quote:

```jsonc
{ "outcome": "shipped|partial|abandoned|exploration",
  "blockers": [ { "summary": "≤20 words", "cat": "A–L", "minutes_lost": 0, "evidence": "≤20 words" } ],  // max 3
  "one_fix": "≤25 words",
  "missing_knowledge": "≤25 words",
  "repeated_rules": [ "≤15 words" ] }
```

Interview answers are hypotheses (DL#01). The report shows them next to the measured friction, never instead of it.

### Sync (Q8)

`~/.marple/config.json`:

```json
{ "remotes": [ { "name": "coder-jay", "exec": "~/.coderplex/bin/coder ssh yoav/jay --" } ] }
```

`node src/sync.ts [--remote NAME] [--backfill]`:

1. **Optionally backfill on the remote first.** With `--backfill`, run `<exec> marple-backfill`, a small script the plugin installs as `~/.marple/bin/marple-backfill`, which locates the plugin's `extract.ts` on that machine and runs `--all`.
2. **Find what changed.** Run `<exec> sh -c 'cd ~/.marple/sessions && find . -name "*.json" -newer <stamp-or-epoch>'` to list records changed since the last sync.
3. **Fetch** them as one stream, `<exec> tar -C ~/.marple/sessions -czf - <files>`, and unpack into a temporary folder.
4. **Validate each record** (schema, and that `session_id` matches the filename). Then move it into the local `~/.marple/sessions/`, adding `"synced_from": "coder-jay"`. If a session id already exists locally with a different host, keep both and log a conflict. That shouldn't happen, since ids are UUIDs.
5. **Write** `~/.marple/remotes/<name>.stamp` with the remote's time.

- **Only records travel.** Transcripts stay on their machine, so villain and papercut deep dives into Coder sessions run on Coder: the skill runs `<exec> claude -p …` or asks the user. Release 1 reports the gap and doesn't fetch transcripts.
- ⚠️ This assumes `coder ssh` without `-t` gives clean binary stdin and stdout. ✅ It ran non-interactive heredoc scripts throughout DL#01, but binary tar output hasn't been verified yet (phase 0).

### Record (schema v1)

```jsonc
{
  "schema": 1,
  "session_id": "58452b0b-…",
  "transcript_path": "/Users/yoav/.claude/projects/…/58452b0b-….jsonl",
  "extracted_at": "2026-12-24T09:12:03Z",
  "source": "hook",                  // hook | backfill
  "synced_from": null,               // remote name when pulled by sync
  "end_reasons": ["prompt_input_exit"],  // appended each time the hook fires
  "context": { "cwd": "…", "repo": "wix-private/wix-vmr-repo", "branch": "fix-x",
               "host": "coder-yoav-jay", "env": "coder", "claude_version": "2.1.358" },
  "entrypoint": "cli", "is_interactive": true,
  "summary": { "text": "Fixed a Bazel build broken by stale second-party pins and opened a PR.",
               "model": "claude-haiku-5-5", "tokens": { "input": 4100, "output": 40 },
               "at": "2026-12-24T09:12:09Z" },   // null until generated
  "corrections": [ { "summary": "run yarn confirm before pushing", "cat": "L", "at": "…" } ],
  "interview": null,                 // optional backfill interview result (see Interview)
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
| `correction` | A candidate correction prompt (Q10) confirmed by the summary call. `sig` = its generated summary | L / E / D, from the call | 0 |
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

0. Run `node ${CLAUDE_PLUGIN_ROOT}/src/sync.ts` to pull records from every configured remote. Report any remote that couldn't be reached, and continue.
1. Run `node ${CLAUDE_PLUGIN_ROOT}/src/extract.ts --all --quiet` to refresh stale or missing records. This never runs the interview; the user asks for that separately.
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
   - **Cluster the correction summaries** across sessions, so differently-phrased versions of one rule group together. A rule the human repeated in 3 or more sessions is a papercut, and the fix is usually a hook, a check or a CLAUDE.md line.
   - Where interviews exist, compare their blockers with the measured friction, and note where they agree and where they don't.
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
7c. **Corrections.** On the Dec 2026 data, the clustered correction summaries include "run yarn confirm before push" (jay, Coder) at 5 or more occurrences. No raw correction text is stored.
9. **Sync.**
   - `sync.ts` against `yoav/jay` pulls every Coder record into the laptop's `sessions/`. A second run with no changes transfers nothing.
   - A laptop report shows `env = coder` rows next to the laptop rows.
   - An unreachable remote doesn't fail the report.
10. **Interview.**
    - `--interview` shows an estimate and asks before running.
    - On 10 sessions that DL#01 coded by hand, it stores schema-valid answers.
    - The top interview blocker matches the hand-coded top blocker in at least 6 of 10. This is the calibration from DL#01; if it fails, the interview is labeled "uncalibrated" in reports.
8. **Type safety.** `npx tsc --noEmit` passes, and `node --test` runs all tests directly on the `.ts` sources.

## Scope Pre-mortem (not handled in release 1)

| Gap | Decision |
|---|---|
| The live post-session interview, run by the hook at every session end | Own DL (release 2). The backfill interview (Q2) proves the prompt, the schema and the calibration first. |
| Fetching transcripts from remotes, for deep dives into remote sessions | Deferred. Records only; deep dives on remote sessions run on the remote. |
| Sweeper for idle, killed or disconnected sessions | Own DL. `--all` covers it by hand until then. |
| CI-gated fix cycles, wall-clock to green PR | Own DL. Needs `gh` and PR timelines. |
| Merging across machines | In scope: Sync (Q8). |
| Team-wide aggregation and a central store | Deferred. |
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
   - Resuming an interactive session by id from another directory, for the interview.
   - Whether `coder ssh` without `-t` passes binary tar streams cleanly, for sync.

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
6. **Coder install** (criterion 6).
7. **`sync.ts` and `marple-backfill`** (criterion 9), then a combined laptop + Coder report.
8. **`interview.ts`** and its schema (criterion 10), calibrated on the DL#01 sessions. Then append Implementation Results.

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
❌ Count unique PRs per project. Exploration sessions disappear, and a project with no PRs divides by zero.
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
✅ Store a correction as its summary: `{ "summary": "run yarn confirm before pushing", "cat": "L" }`
❌ Store the prompt: `"no!! you forgot again, run yarn confirm before you push"`

## Trade-offs

- **One file per session rather than a single JSONL log.** Writes are idempotent and atomic, and there are no locks across parallel sessions (K-type contention, DL#01 §5). The cost is many small files, which is fine for thousands of sessions a year.
- **TypeScript on Node's built-in type stripping, rather than a compiled bundle or Python.** It's the user's language, with types and no build. The costs: it needs Node ≥ 22.18 at a path the hook can find, and it limits us to erasable syntax. The hook logs and skips, rather than failing, when no suitable Node is found.
- **Deterministic friction events plus Claude sampling, rather than Claude reading every session.** It scales to thousands of sessions and is reproducible, and Claude's attention goes where the numbers point. It misses friction that has no textual signal, until the self-report arrives in release 2.
- **Sync over a remote-exec command, rather than shared storage or a server.** It works with whatever already reaches the machine (`coder ssh`, `ssh`), and needs no new infrastructure or credentials. The costs: it's pull-only, it needs the laptop to run, and transcripts stay remote.
- **The interview as an opt-in backfill, rather than in the hook.** It's calibrated once on known sessions before it becomes automatic, and its token cost is shown up front. The cost is that backfill interviews run with a cold cache, so they're the most expensive way to ask.
- **Deterministic aggregator plus a Claude skill, rather than Claude computing the KPIs.** Numbers stay reproducible and testable. Claude adds interpretation and evidence.
- **A generated summary, rather than raw titles or prompts, or no text at all.** Reports can still say "what was this session" without storing anything the user typed. The costs: one small model call per session (its tokens are recorded), a dependency on the `claude` CLI, and summaries that can be vague or wrong. Hence the 25-word cap and the fixed instruction.

## Implementation Results

### Phase 0: assumptions resolved (2026-12-24)

| Claim | Result | How |
|---|---|---|
| Plugin layout: `.claude-plugin/plugin.json`, `hooks/hooks.json`, `skills/<name>/SKILL.md` | ✅ | A probe plugin loaded with `claude --plugin-dir`. Its skill is listed as `<plugin>:report`, and its `SessionEnd` hook ran. |
| `${CLAUDE_PLUGIN_ROOT}` is expanded in hook commands and set in the hook's env | ✅ | Probe hook logged it |
| A plugin `SessionEnd` hook gets the same stdin as a settings hook | ✅ | The probe log has `session_id`, `transcript_path`, `cwd` and `reason` |
| `node` / `claude` on the hook's `PATH` | ⚠️ Partly | Present in a laptop shell session and in coderplex (tmux) sessions on Coder. **Missing** for the `agentapi`-launched Claude on Coder, whose PATH has `~/.local/bin` but no fnm. So the fallback list in `session-end.sh` is required, and `claude` resolves through `~/.local/bin/claude`. |
| The summary call can stay under 5k input tokens | ✅ | `--system-prompt … --tools "" --strict-mcp-config --disable-slash-commands --setting-sources ""` gave **707 input, 67 output** tokens in 3s, against ~27k with defaults. `--bare` isn't usable, because it requires `ANTHROPIC_API_KEY` auth. |
| Resuming an interactive session by id from another directory | ✅ | `claude -p --resume 3af3e1b7… --fork-session --no-session-persistence` (an `entrypoint: cli` session), run from the scratchpad |
| `coder ssh` without `-t` passes binary tar streams | ✅ | A 200 KB random file through `coder ssh … tar -czf - | tar -xzf -` came through with a matching sha256 |

**Findings:**
- `claude -p` without stdin waits 3s and warns ("no stdin data received"). Every spawned call must redirect stdin (`< /dev/null` or the digest).
- `claude -p` sessions are recorded with `entrypoint: "sdk-cli"`, interactive sessions with `"cli"`, SDK jobs with `"sdk-ts"`, and the desktop app with `"claude-desktop"`. So `is_interactive` = entrypoint is `cli` or `claude-desktop`.

**Claims falsified:** none. The PATH claim was ⚠️ assumed, and it turned out to need its fallback.

### Phases 1–3: extractor, summary, hook (2026-12-24)

- **Tests: 8/8 passing** (`npm test`), and `tsc --noEmit` is clean. The fixture builder (`test/fixtures.ts`) covers:
  - every friction kind
  - repeated PR links
  - a subagent transcript
  - a streamed duplicate message id
  - a 241-minute outlier
  - a truncated last line
  - sdk-ts and empty sessions
  - the Q1 no-raw-text check, using a fake `claude` binary
- **Criterion 3 (correctness):** passed for every project not hit by retention. A backfill of all 276 laptop transcripts (23s, `--no-summary`), grouped by DL#01's folder map, reproduces the DL#01 laptop numbers exactly for vmr (0.48 agent-hours/PR, 29.7M input/PR), dev-machine (0.27, 11.0M), wix (0.10, 4.1M) and aiditor (0.05, 2.3M).
  - jay comes out at 0.22 / 16.8M against 0.21 / 16.0M, and website at 0.25 against 0.16. Both have fewer sessions than DL#01 saw: the transcripts were deleted by the 30-day retention between the two runs. The oldest jay transcript is now 11-25, against DL#01's start on 11-24.
- **Performance:** the largest transcript (45 MB) extracts in 0.46s with 115 MB peak memory.
- **Criterion 1 (invisible hook):** `session-end.sh` takes 20 ms (5 runs).
- **Criterion 2 (coverage), with the plugin loaded through `--plugin-dir`:** the hook fired on `/exit` (`prompt_input_exit`), `/clear`, Ctrl+D, SIGHUP, SIGTERM and `claude -p` (`other`).
  - Sessions that never got a message have **no transcript file at all**, so no record is written. This is expected; the log notes it.
  - The interactive session got a summary. The `-p` session (`sdk-cli`) got none, as designed (Q6).

**Deviations:**
- **Friction kinds are mutually exclusive per tool call**, in priority order error > contention > wide_search > ci_wait > rerun > slow_cmd, so friction time can be summed. `cold_start` stays an overlay, and the report must not add it to totals. The design table implied one event per trigger, which double-counted a slow `find` as both `slow_cmd` and `wide_search`.
- **Command signatures come from the dominant segment of multi-line scripts**: quotes and `$(…)` are collapsed first; `cd`, `echo`, loops and assignments are dropped; and a test, build, install or CI segment wins. Agents write `cd x\necho "== a =="; bazel test …` scripts, so taking the first segment produced `cd <path>` and `echo <str>` papercuts on real data.
- **`ask_user` time is capped at 900s**, the same as other user waits. Raw waits (64,542s in one vmr session) swamped the papercut ranking.
- **`sleep N` counts as CI only for N ≥ 5.** Errors mentioning registry or network go to B before the C (not found) check, so a registry 404 is B, as DL#01 coded it.
- **Coderplex worktree paths on the laptop** are `~/.coderplex/local/sessions/<repo>/<hash>/worktree`. `projectOf` handles both forms.
- **Summary call:** `--setting-sources ""` plus the minimal flags. Correction summaries are instructed to keep concrete commands, because a first trial produced "pre-push confirmation step" instead of "run yarn confirm".

**Claims falsified:** none.

### Phases 4–8: report, skill, Coder install, sync, interview (2026-12-24)

- **Tests: 14/14 passing**, and `tsc --noEmit` is clean. New since phase 3: `report.ts` KPIs, papercut grouping, overlay exclusion, filters, recurring commands, and the interview (dry run, storage, no tools).
- **Criterion 6 (Coder):** installed through the local marketplace (`claude plugin marketplace add ~/src/marple && claude plugin install marple@marple-local`). A session in a git checkout on Coder produced a record with `repo: jay-framework/website`, `env: coder`, `host: coder-yoav-jay` and a summary.
- **Criterion 9 (sync):** `sync.ts --backfill` ran the remote backfill (84 sessions extracted and summarized on Coder in ~2 min) and pulled 85 records. A repeat sync wrote nothing. The combined report shows `coder` rows next to `laptop` rows.
- **Combined data: 170 interactive sessions** (laptop + Coder). Coder KPIs now: jay 0.23 agent-hours/PR (7.7M input/PR), dev-machine 0.16 (7.2M), vmr 0.30 (11.5M), wix 0.08 (2.9M). These match DL#01's Coder numbers (0.24, 0.17, 0.30, 0.08) within retention drift.
- **Criterion 7c (corrections), passed:** with summaries regenerated, the correction list contains "run yarn confirm before pushing / finishing / proceeding", phrased several ways, across 6+ jay sessions and 1 wix session. It also surfaced a second repeated rule that DL#01 hadn't flagged: **"don't commit until I review"** (wix-vmr-repo ×4, jay ×2, dev-machine).
- **Criterion 3b (papercuts found), partly met:**
  - ✅ **Cold-worktree installs and builds:** `cold_start` is #1 by sessions affected (61 sessions).
  - ✅ **`yarn install`:** #5 by time (31m, 9 sessions).
  - ✅ **"Run yarn confirm":** found as corrections (7c), and `yarn confirm` as a slow command.
  - ⚠️ **`find /` scans:** they exist (118s and 120s, 2 sessions), but at ~4 minutes total they rank around #22–26 by time. Reading digests made them look bigger than they are.
  - ⚠️ **The node_modules symlink workaround:** it costs no time, so no friction kind sees it. The new **recurring commands** view finds it (`ln -sfn <path>`, 4 sessions), below the top 25. The same view surfaced papercuts DL#01 missed: `npx prettier --write` (30 sessions), `npm config get registry` (15), `pkill -f` (14, dev-server contention), `mcp-s-cli check-auth` (11, auth).
  - ⚠️ **Laptop registry errors:** only one network error remains in the data (`npm error network … proxy`). The rest of DL#01's registry pain is older than the current retention window.
- **Interview dry run:** the top 10 laptop sessions over 20 agent-minutes are estimated at ~5.1M input tokens. **Criterion 10 (calibration) has not run yet:** it needs the user's go-ahead on token spend.

**Deviations:**
- **`commands` record field** (new; extractor v4–5): normalized signatures of every unclassified command segment. It catches fast, repeated workarounds that have no time cost. It's needed for criterion 3b and wasn't in the schema.
- **`extractor_version`** (new): records made by older rules are re-extracted automatically by `--all`, keeping their summaries. Six rule changes happened during implementation; without it, each would have needed a manual re-run.
- **`--force-summary`** (new): regenerates summaries after a change to the summary prompt.
- **Correction candidates are every short follow-up prompt** (sampled to 40), not cue-word matches. Real corrections are often plain questions ("did you run yarn confirm?"), and cue words found none of the 5 known ones.
- **Contention needs strong signals.** A Bash tool timeout ("Command timed out after 2m") counts as a slow command or wide search, and safety-check denials count as rejections (E). Generic "timed out" and ".lock" matched unrelated output.
- **Heredoc bodies are collapsed** before segmenting, and a wide search is named after its `find` segment.
- **Remote backfill uses `~/.marple/plugin-root`**, written by the extractor, instead of an installed `marple-backfill` script. It's simpler, and it follows the plugin wherever it's installed.
- **`src/show.ts`** (new): a condensed session timeline with `--grep` windows for the skill's deep dives. Reading raw transcripts of up to 45 MB isn't practical.
- **Interview without `--yes` is a dry run**, not an interactive prompt. The skill relays the estimate to the user and reruns with `--yes`.
- **The interview model defaults to `sonnet`** (`config.interview.model`), with no tools.

**Claims falsified:**
- "Corrections can be found by cue words" (DL#02 Q10, first proposal): ✅ falsified on real data. Fixed as above.
- "Signatures from the first command of a pipeline": falsified. Agents write multi-line scripts. Fixed by dominant-segment selection.

### Criterion 7: first real report (2026-12-24)

- **The skill's process ran end to end** on 168 sessions (laptop + Coder, 11-24 → 12-24): sync → refresh → `report.ts` → papercuts lens → villains. Output: `~/.marple/reports/2026-12-24-all-projects.md`, which has the name note, the KPI table with tokens per PR and per agent-hour, confirmed papercuts, clustered corrections, recurring commands and villains.
- **Deep dives used `show.ts`,** locally and on Coder through the remote's `exec` prefix. They confirmed:
  - jay's build→test chains (100–230s per iteration; one `hydration.test.ts` run took 99s)
  - CI polling with fixed `sleep`s and `sleep; cat <task>.output` loops
  - parallel `cat` calls each reporting a shared 96s wait
- **Deviations found while writing it,** fixed in extractor v7–v8:
  - parallel tool calls are counted once (a wall-clock union per thread)
  - `timeout`/`time`/`nice` wrappers are stripped in every segment
  - `gh pr view` is no longer a CI wait

  The skill now explains remote deep dives, and says that long plain reads are waits.

**Open:** criterion 10 (interview calibration) is waiting for the user's go-ahead on ~5M input tokens. The laptop install of the hook also needs the user's go-ahead. The laptop data so far comes from backfill only.

### Criterion 10: interview calibration (2026-12-24)

- **The run:** 10 laptop sessions (vmr ×3, jay ×4, dev-machine ×2, agentboard) were interviewed with `sonnet` and no tools. All 10 returned schema-valid answers, using **2.25M input and 6.7k output tokens** (the estimate was 4.9M, which is conservative).
- **The reference** was DL#01's per-project hand coding: vmr A/F, jay A, dev-machine B, agentboard E.

| Metric | Result |
|---|---|
| First-listed blocker matches the reference | 3/10 |
| Blocker with the most minutes matches the reference | 4/10 |
| Any of the 3 blockers matches the reference | **6/10** |
| Any of the 3 blockers matches the measured top friction category | 4/10 |

- **Verdict: criterion 10 fails as written** (it needed ≥6/10 on the top blocker). As designed, interviews are labeled **uncalibrated** in reports (`report.ts`) and in the skill.
- **Finding: interviews complement measurement; they don't replace it.** In the same sessions, self-reported minutes by category were D 455, B 405, A 275, J 165. Measured friction was A 178, F 44, C 34, B 14, and zero for D and J. Wrong theories and rework (D) is the largest self-reported cost, and no tool timing can see it.
- **Finding: cause and effect land in different categories.** In `7398fdbe`, the interview names "B: no local build, the Bazel pin is broken". DL#01 coded the same problem as A, the slow CI loop it caused. The taxonomy needs a rule here: code the cause, and note the effect. This goes into the release 2 DL.
- **Finding: the model's blocker order isn't sorted by minutes.** Use the blocker with the most minutes.
- **Release 2 input:** keep the interview opt-in. Revisit the live per-session interview only with a cause/effect rule in the prompt and a re-calibration.

**Claims falsified:** "the interview's top blocker matches hand coding in ≥6/10" (criterion 10). It's 4/10 under the fairest single-blocker reading.

> ⚠️ Correction (DL#03, 2026-12-24): a second interview run on the same 10 sessions scored 3/10 and 4/10. Interview categories vary between runs, so the 4/10 and 6/10 above are a single noisy sample. The "uncalibrated" label stands.

### Addendum: HTML reports (user feedback, 2026-12-24)

- **`src/html.ts`:** a dependency-free markdown → standalone HTML renderer for reports. It handles headings, tables, lists, quotes, code and emphasis, has light and dark themes, and escapes HTML. The skill's step 7 now writes `<report>.html` next to the `.md`.
- 18/18 tests passing.
