# DL#01: Agent velocity research (Dec 2026)

Type: research / retrospective. Period analyzed: 2026-11-24 → 2026-12-24. Author: Yoav, with Claude.

Published write-ups, with local copies in `research/2026-12-agent-velocity/`:
- Report: https://bo.wix.com/stash/agent-coding-velocity/ (`report.html`)
- Methodology: https://bo.wix.com/stash/agent-velocity-methodology/ (`methodology.html`)

## Decisions for the Implementer (TL;DR)

- **Velocity is mostly a property of the verify loop.** Fast repos have a local check of a minute or less. The slowest (vmr on the laptop) had only CI: 91 CI-gated fix cycles with a 36-minute median.
- **North-star KPIs.**
  - **Agent-hours per PR**: total `turn_duration` ÷ deliverables.
  - **Tokens per PR**, reported as input · output.
  - **Tokens per agent-hour**, reported as input · output.
- **Deliverables are counted per session**: max(unique PRs in the session, 1). A session with no PR counts as one deliverable.
- **Report tokens, never dollars.** Keep input (fresh + cache read + cache write) and output separate. Input is over 99% of all tokens, so a single total hides output.
- **Everything needed can be extracted from the Claude Code JSONL transcripts.** Deduplicate assistant messages by `message.id`, deduplicate PR links by `(repo, number)`, and include `subagents/*.jsonl`.
- **Clean before counting.**
  - Drop `entrypoint: sdk-ts` sessions and sessions with no human prompt.
  - Treat single tool calls over 15 minutes as user waits.
  - Don't use the `cost-state` record as a session total: it resets when a session is resumed.
- **`SessionEnd` fires on clean exits, but not on every exit.** It is verified to fire on `/clear`, `/exit`, Ctrl+D, Ctrl+C twice, SIGHUP, SIGTERM and `claude -p`. It does not fire on `kill -9`, idle, a closed Coder SSH connection, or a dead SSH client. So a recorder needs a backfill path as well.
- **The hook has a 1.5-second default budget.** A child process detached with `( nohup … >/dev/null 2>&1 & )` survives every exit path that runs the hook.
- **Numbers show where a project is slow; reading transcripts shows why.** Keep both, plus a live check of the top hypothesis.

## Background

There was a feeling that agent coding is much slower on some Jay projects than on others. We analyzed every local Claude Code transcript on the laptop (`~/.claude/projects`) and on the Coder workspace `yoav/jay` (coderplex sessions, one task per worktree) to measure velocity per project and environment, and to find the blockers.

## Problem (research questions)

1. Which projects and environments are fast or slow, normalized for how much was shipped?
2. Where does agent time go: model, tests, builds, installs, CI waits, exploration?
3. What blocks the agent, how often, and at what cost?
4. Would working local Bazel make `wix-vmr-repo` faster, and by how much?
5. What should be measured continuously, and how?

## Prior Art / Adjacent Mechanisms

| Mechanism | Solves? |
|---|---|
| Claude Code JSONL transcripts | ✅ The source of all metrics. Retention is 30 days unless `cleanupPeriodDays` is set. On the laptop, everything older than 29 days was already gone. |
| `cost-state` records in the transcripts | ❌ Resets when a session is resumed. Usable only as a cross-check on sessions that were never resumed. |
| `/cost`, `/stats`, OpenTelemetry export | ⚠️ Not evaluated. OTel needs a backend and has no per-PR or blocker view. |
| `SessionEnd` hook | ✅ The right trigger for continuous collection, with gaps (see Findings §6). |
| Design-log methodology | Used for this repo. |

## Method

1. **Inventory.**
   - Laptop: 271 transcripts. 177 of them were SEO SDK batch jobs (`entrypoint: sdk-ts`), so 94 coding sessions remained.
   - Coder: 89 transcripts, 82 coding sessions.
2. **Extract per-session metrics.** Scripts are in `research/2026-12-agent-velocity/`:
   - `both.py`: metrics for both machines.
   - `waste.py`: time breakdown.
   - `bashbreak.py`: shell time by command.
   - `tokens.py`: token KPIs.
3. **Clean.** Remove SDK jobs and sessions with no prompt, deduplicate PR links (1,699 raw against 46 unique on the laptop), and cap tool calls at 15 minutes (one 241-minute `sed` was a user away from the keyboard).
4. **Compute KPIs** per project × environment, with covariates: model, session size, context size.
5. **Build digests** with `digest.py`: transcripts condensed to timestamped prompt, text, tool, duration and error lines. Then send 7 independent reviewers through the digests to code blockers into a taxonomy.
6. **Verify the top hypothesis live**: build vmr with local Bazel on the laptop and on Coder.
7. **Publish** the report and the methodology to Stash.

## Findings

### 1. Ranking (agent-hours per PR)

| Project | Laptop: unique PRs per project | Laptop: max(PR,1) per session | Coder: unique PRs per project | Coder: max(PR,1) per session |
|---|---|---|---|---|
| aiditor | 0.10 | 0.05 | 0.38 (1 session) | 0.38 |
| wix | 0.16 | 0.10 | 0.08 | 0.08 |
| jay | 0.29 | 0.21 | 0.29 | 0.24 |
| dev-machine | 0.40 | 0.27 | 0.21 | 0.17 |
| vmr | 0.50 | 0.48 | 0.36 | 0.30 |

✅ Computed with `both.py` and `tokens.py` over the transcripts.

### 2. Why the slow projects are slow

- **Verify loop.**
  - vmr on the laptop: local Bazel was broken, so CI was the only test. That meant 91 CI-gated cycles with a 36-minute median.
  - vmr on Coder: 4 CI cycles and 102 local Bazel runs averaging 48s.
- **Session size.**
  - Multi-week laptop sessions ran at a median 317k context and 6.3s per model step, with 79% of agent time in the model.
  - One-task coderplex sessions ran at 148k and 2.7s.
- **Other causes.**
  - Registry and network flakiness (laptop).
  - Discoverability of generated code and infra facts.
  - Churn in generated files.
  - Cross-repo waits.
  - Design churn (agentboard).
- **Some slowness is the repo itself.** jay is about 0.29 agent-hours per PR on both machines, with 53% of Coder agent time in tests and builds.

### 3. Tokens

The token KPIs use the max(PR,1)-per-session denominator.

| Project | Laptop input/PR | Coder input/PR | Laptop input/agent-hour | Coder input/agent-hour |
|---|---|---|---|---|
| aiditor | 2.3M | — | 43M | — |
| wix | 4.1M | 2.9M | 42M | 39M |
| jay | 16.0M | 8.0M | 76M | 34M |
| vmr | 29.7M | 11.0M | 61M | 36M |

- **Output is 12–99k per PR,** and a flat 150–300k per agent-hour in every project. Agents write at the same rate everywhere. What differs is how much context they re-read.
- **Cache reads are 94–98% of all tokens.**

### 4. Local Bazel on vmr

- **The laptop build was fixed** by refreshing 2nd-party pins that had been frozen since Oct 25. The refresh wrapper had been swallowing its own failures.
- **Coder needed one more fix:** its sparse checkout was missing `tools/` and `toolchains/`.
- **Coder timings:** 305s cold (5,793 of 10,041 actions from the remote cache), 8s warm no-op, 3s one-file incremental.
- **Prediction against measurement:** we predicted vmr would go from 0.50 to ~0.35 agent-hours per PR, and Coder measured 0.36. That gain also includes smaller sessions and a newer model.

### 5. Blocker taxonomy (as coded)

| Code | Category |
|---|---|
| A | Slow verify loop |
| B | Broken or flaky environment |
| C | Discoverability |
| D | Rework / wrong approach |
| E | Spec and steering |
| F | External waits |
| G | Cross-repo coordination |
| H | Context loss |
| J | Auth and access |
| K | Parallel-session contention |
| L | Process-rule repetition |
| I | Other |

J, K and L were added during the Coder pass.

The main Coder blockers:
- **Cold worktrees:** 2–5 minutes of install and build in jay.
- **Contention between parallel sessions:** timeouts on an 8-CPU box, clashes on port 4000, DL-number collisions.
- **Logins that need a browser:** a preview blocked for 3.7 hours.
- **Blocked public internet.**
- **A rule repeated by hand:** "run yarn confirm before pushing", 5 times.

About 30–35% of jay test and build time looked avoidable.

### 6. `SessionEnd` behavior

✅ Tested on 2026-12-24 with Claude Code 2.1.311 (laptop) and 2.1.358 (Coder), using `research/2026-12-agent-velocity/sessionend-test-hook.sh`.

| Exit path | Fires? | `reason` |
|---|---|---|
| `/clear` (the next session gets a new id) | ✅ | `clear` |
| `/exit`, Ctrl+D, Ctrl+C twice | ✅ | `prompt_input_exit` |
| SIGHUP (closing the window), SIGTERM, on the laptop and on Coder | ✅ | `other` |
| `claude -p`, including `--resume --fork-session` | ✅ | `other` |
| `kill -9` | ❌ | — |
| Closing the Coder SSH connection | ❌ | Claude exits without the hook |
| SSH client dies abruptly | ❌ | The remote Claude is orphaned and keeps running |
| Idle | ❌ | Per the docs; not tested |

- **Input fields:** `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `reason`, `prompt_id`, `scratchpad_dir`.
- **The 1.5-second default budget** can be raised to 60 seconds with a per-hook `timeout` (♻️ from the hooks docs).
- **A detached child survived** on every exit path that fired.
- **`--no-session-persistence` writes no transcript.**

## Questions and Answers

- **Q: Count input and output tokens separately?**
  A: Yes. Input is about context size × steps (environment and session hygiene). Output is about the work produced. A single total is about 99% input.
- **Q: Report dollar costs?**
  A: No, token counts only (user decision).
- **Q: What about a session with several PRs, or none?**
  A: Deliverables = max(unique PRs, 1) per session. Segment the numbers by outcome, so explorations aren't compared with shipped PRs.
- **Q: Ask the agent for a self-report?**
  A: Yes, as a later release. Fork the session at its end (`claude -p --resume <id> --fork-session --no-session-persistence --json-schema …`) and ask for:
  - a one-line summary
  - the outcome
  - the top 3 blockers, each with a category and minutes lost
  - the one fix that would have saved the most time

  The answers are hypotheses to check against the measured numbers. Calibrate on about 10 hand-coded sessions first. The hook needs a recursion guard, because `-p` runs fire `SessionEnd` too.

## Conclusions → inputs for marple

1. **Record continuously**, because transcripts expire and re-parsing gigabytes later is slow. → DL#02
2. **Extract at session end**, while `cwd`, git remote and branch still exist. coderplex worktrees are deleted afterwards. → DL#02
3. **Add backfill and a sweeper**, because the hook misses `kill -9`, idle sessions and SSH drops. → DL#02 (backfill), later DL (sweeper)
4. **Report through Claude itself.** A skill reads the records, computes the KPIs, and digs into transcripts for the why. → DL#02
5. **Self-report interview**, outlier interviews, and cross-machine aggregation. → later DLs

## Limitations

- **The laptop vs Coder comparison bundles several changes:** local builds, session size and model version (Opus 4.8 → 5.5).
- **Projects with few sessions** (aiditor on Coder, agentboard) give indications, not findings.
- **Wall-clock time to a green PR was not measured.** Agent-hours miss the CI waiting that happens between turns.
