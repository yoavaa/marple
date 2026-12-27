# marple

> *"Human nature is much the same everywhere."* Miss Marple solved her cases by noticing small, ordinary details and recognizing the pattern: "that reminds me of what happened at…". She didn't rely on one dramatic clue. **marple** does the same with your agent sessions. It quietly records every one, then finds the delays that keep coming back.

marple is a Claude Code plugin for measuring how fast coding agents deliver, and what slows them down. It answers three questions:

1. **How fast are we?** Agent-hours per PR, tokens per PR, and tokens per agent-hour, per project and machine.
2. **Where does the time go?** The model, tests, builds, installs, CI, or exploring.
3. **What keeps slowing us down?** Small, recurring costs across many sessions (papercuts), the worst sessions (villains), and the rules a human had to repeat.

The workflow has four steps:

```mermaid
flowchart LR
  M[1. Set up and measure<br/>/marple:setup + SessionEnd hook] --> R[2. Report<br/>/marple:report]
  R --> P[3. Present<br/>stats and issues]
  R --> F[4. Plan<br/>fixes and improvements]
```

Status: release 1 is implemented ([DL#02](design-log/02%20-%20Release%201%20-%20session%20recorder%20and%20reports.md)), and so are access and login friction ([DL#03](design-log/03%20-%20Access%20and%20login%20friction.md)) and the setup skill ([DL#04](design-log/04%20-%20Setup%20skill.md)). The research behind it is in [DL#01](design-log/01%20-%20Agent%20velocity%20research.md).

## Install

Requires **Node ≥ 22.18**, which runs the `.ts` files directly. There is no build step and there are no runtime dependencies. The hook finds `node` itself through `PATH`, nvm, fnm or Homebrew.

Install the plugin from GitHub:

```bash
claude plugin marketplace add yoavaa/marple
claude plugin install marple@marple
```

Or, inside Claude Code:

```text
/plugin marketplace add yoavaa/marple
/plugin install marple@marple
```

From then on, every session that ends is recorded. Then, in Claude Code, run:

```text
/marple:setup
```

Setup checks that the hook works, offers to keep transcripts longer, imports your past sessions, and connects other machines you run agents on, such as a Coder workspace. It can install marple there for you. It asks before changing anything. See [Usage, step 1](#1-set-up-and-measure).

To get a newer version later:

```bash
claude plugin marketplace update marple
```

To work on marple itself, add your checkout as the marketplace instead: `claude plugin marketplace add /path/to/marple`.

### Configuration (optional)

`~/.marple/config.json`:

```json
{
  "remotes": [{ "name": "coder-jay", "exec": "~/.coderplex/bin/coder ssh yoav/jay --" }],
  "classify": { "test": ["my-test-cmd"] },
  "summary": { "enabled": true, "model": "haiku" },
  "interview": { "model": "sonnet" }
}
```

- `remotes`: command prefixes that run a shell on another machine. `sync.ts` uses them to pull records.
- `classify`: extra regexes for classifying Bash commands.
- `summary`: turn off or change the model for the per-session summary.
- `interview`: the model for optional agent interviews.

Environment variables: `MARPLE_DISABLE=1` skips recording, `MARPLE_NO_SUMMARY=1` skips the summary call, and `MARPLE_HOME` moves the data folder (default `~/.marple`).

## How it works

```mermaid
flowchart LR
  CC[Claude Code session ends] -->|SessionEnd| H[hooks/session-end.sh]
  H -->|detached| X[src/extract.ts]
  X --> T[(transcript)]
  X --> S[(~/.marple/sessions/ID.json)]
  X -->|haiku, ~1k tokens| SUM[summary + corrections]
  Y[src/sync.ts] -->|ssh to remotes| S
  K[/marple:report/] --> Y
  K --> A[src/report.ts<br/>numbers]
  A --> S
  K -->|Claude: causes, evidence, fixes| O[(~/.marple/reports/*.md + .html)]
```

### Recording

- **A `SessionEnd` hook** saves its input, starts the extractor in the background, and exits at once. It never slows down or breaks Claude Code's exit.
- **The extractor** reads the session transcript (including subagents) and writes one JSON record per session to `~/.marple/sessions/<session-id>.json`. The record holds:
  - time: wall, active, and agent time (the sum of turn durations)
  - tokens: input (fresh, cache read, cache write) and output, per model
  - tools: calls, errors, and Bash time by class (`test`, `build`, `install`, `ci`, `explore`, `other`)
  - output: PRs opened, files edited, subagents
  - interaction: human prompts, interrupts, questions, compactions
  - context: repo (from the git remote), branch, host, and environment (`laptop` or `coder`)
  - **friction events** (see below)
- **Privacy:** records never store prompts, commands or tool output. They store numbers, normalized signatures (such as `yarn vitest run <path>`), and a one-sentence summary written by a small Haiku call. The summary call also turns each human correction into an abstract rule, such as "run yarn confirm before pushing".
- **Backfill** (`extract.ts --all`) covers sessions the hook missed (`kill -9`, SSH drops) and imports history that is already on the machine. Records made by older extractor rules are re-extracted automatically.
- **Remotes:** each machine records its own sessions. `sync.ts` pulls the records from remote machines, such as a Coder workspace, into the local `~/.marple/sessions/`. Only records travel; transcripts stay where they are.

### Friction events

The extractor finds friction deterministically and groups it by normalized signature, so the same problem matches across sessions:

| Kind | What triggers it | Default category |
|---|---|---|
| `slow_cmd` | A Bash call over 30s | A (or F for CI) |
| `error` | A tool error | B, or C for "not found" |
| `rerun` | The same command again within 10 minutes, with no edit in between | B |
| `wide_search` | `find /`, `grep -r` from `$HOME`, or a search over 60s | C |
| `ci_wait` | `gh pr checks`, `gh run watch`, or a `sleep` loop polling CI | F |
| `auth` | Login commands, 401/403 errors, or a human running a login with `!` | J |
| `contention` | A port in use, lock files | K |
| `correction` | A human correction, confirmed by the summary call | L / E / D |
| `compaction`, `interrupt` | Counted, with no time cost | H, E |
| `cold_start`, `ask_user` | Overlays: reported, but not added to totals | A, E |

The categories are first guesses. The report confirms or changes them.

| Code | Category | Code | Category |
|---|---|---|---|
| A | Slow verify loop (tests, builds, installs) | G | Cross-repo coordination |
| B | Broken or flaky environment and tooling | H | Context loss (compaction) |
| C | Discoverability (searching, unknown APIs) | J | Auth and access |
| D | Wrong approach or rework | K | Parallel-session contention |
| E | Spec and steering | L | A process rule the human had to repeat |
| F | External waits (CI, reviews) | I | Other |

### Reporting: numbers from code, detective work from Claude

`src/report.ts` computes every number deterministically: KPIs, time shares, papercut rankings, correction summaries, recurring commands, category totals and outlier sessions. The `/marple:report` skill then has Claude do what code can't:

- **Papercuts lens (the main job).** Take the top papercuts by total time and by sessions affected, and merge the ones that are the same problem. Open 2–3 example sessions of each with `show.ts` to confirm the real cause. Then propose a fix in this order: **validation** (catch it early) → **documentation** (CLAUDE.md, a guide) → **new tooling**.
- **Recurring commands.** Fast workarounds that agents keep rediscovering, such as a symlink, an auth check or killing a stale server. Each one costs no time on its own, but each is a script or a doc line waiting to be written.
- **Human corrections.** Corrections are clustered by meaning across sessions. A rule repeated in 3 or more sessions is a papercut, and its fix is usually a hook, a check or a CLAUDE.md line.
- **Villains lens.** A deep dive into the top 3 outlier sessions: what went wrong, with evidence.

**KPI definitions** (fixed by DL#01):
- deliverables = max(unique PRs, 1) per session
- agent-hours = the sum of turn durations
- tokens are shown as input · output, never as dollars

## Usage

### 1. Set up and measure

Measuring is automatic once the plugin is installed: every session that ends is recorded.

Run `/marple:setup` once after installing. It's safe to run again at any time, and later runs show what marple has recorded. It goes through these steps, skipping any that are already fine:

1. **Health:** checks node, and whether the hook has recorded sessions on this machine.
2. **Retention:** Claude Code deletes transcripts after 30 days by default. Setup shows the disk cost and asks whether to keep them for 365 days.
3. **Import:** imports past sessions that are still on disk, with a count and a token estimate first (one small Haiku summary per session). It then asks whether to also **interview** past sessions (see step 2 below).
4. **Remotes:** asks whether you run agents on other machines. For each one, it adds a remote, installs marple there if you agree, and pulls that machine's history.
5. **Overview:** sessions per project and machine, the date range, and anything still wrong.

Ask "what has marple recorded?" or "is marple working?" any time to get the same overview.

### 2. Create a report with the skill

In Claude Code, ask for a report:

```text
/marple:report
```

or in plain words:

```text
Build a marple report for the last 30 days, jay and wix-vmr-repo, laptop and coder.
```

The skill syncs the remotes, refreshes local records, runs `report.ts`, digs into the papercuts and villains, and writes:

- `~/.marple/reports/<date>-<scope>.md`
- `~/.marple/reports/<date>-<scope>.html`

The report covers the last 30 days unless you ask for another range. It also compares them with the 30 days before: KPI changes per project, and papercuts that are new, gone or still there. If there's an earlier report, it checks whether its recommendations moved the KPIs they named.

The report has these sections: Headline, Since last time, KPIs, Where the time goes, Papercuts, Access, Category totals, Villains, Recommendations, and Caveats.

**Optional: agent interviews.** Ask the skill to interview sessions, and it resumes a copy of each old session and asks the agent for a structured retro: blockers, the one fix it would make, missing knowledge, repeated rules and access issues. It shows a token estimate first, and only runs after you say yes. Interviews are **uncalibrated** (they matched hand coding on the top blocker in 3–4 of 10 sessions), so the report shows them next to the measured friction, never instead of it. Their value is what timing can't see, mainly wrong approaches and rework (D).

### 3. Ask Claude for a presentation of the stats and issues

Once the report exists, ask Claude to turn it into slides for your team:

```text
Read ~/.marple/reports/<date>-<scope>.md and make a presentation of it for the team:
the headline, KPIs per project and environment as charts, where the time goes,
the top papercuts and repeated human rules, and the 3 villain sessions as short stories.
Quote the report's numbers; don't recompute them.
```

### 4. Ask Claude to read the report and suggest a plan

Then ask Claude for a plan to fix what the report found:

```text
Read ~/.marple/reports/<date>-<scope>.md and suggest a plan to fix and improve
agent velocity. Rank the items by expected payoff. For each one, name the KPI it
should move and by roughly how much, and prefer validation, then documentation,
then new tooling. Point at the repo, CLAUDE.md or script each fix belongs in.
```

Good plans usually group into:
- **Validation:** a check, lint rule or hook that catches the problem early.
- **Documentation:** a CLAUDE.md line for a rule the human keeps repeating, or a guide for something agents keep searching for.
- **Tooling:** a faster test loop, a warm cache, a setup script that replaces a manual login, or a CI wait that doesn't poll with `sleep`.

After the fixes land, run the report again on the following weeks and compare the KPIs.

## Command reference

You don't need these for normal use, because the skills run them for you. They're here for development and debugging, and they run from the plugin root (a checkout of this repo).

| Command | What it does |
|---|---|
| `node src/status.ts` | Health and history as JSON: hook, transcripts to import, records per project × env, retention, remotes |
| `node src/extract.ts --all [--quiet] [--no-summary] [--force-summary]` | Backfill missing or stale records and summaries |
| `node src/extract.ts --all --interview [--since D] [--project P] [--min-agent-min N] [--max N] [--reinterview] [--yes]` | Interview old sessions (a dry run with a token estimate unless `--yes`) |
| `node src/extract.ts --transcript PATH --print` | Extract one transcript and print the record |
| `node src/sync.ts [--remote NAME] [--backfill]` | Pull records from remotes, optionally running a backfill there first |
| `node src/report.ts --since YYYY-MM-DD [--until D] [--compare \| --baseline-since D --baseline-until D] [--project a,b] [--env laptop,coder] [--top N] [--format json]` | The deterministic numbers behind a report, optionally compared with an earlier window |
| `node src/show.ts --session <id-prefix> [--grep REGEX] [--context N] [--max N]` | A condensed session timeline, for deep dives |
| `node src/html.ts <report.md>` | Render a markdown report as standalone HTML |

### Data layout

```text
~/.marple/
  sessions/<session-id>.json   one record per session (local and synced)
  reports/                     generated reports (.md and .html)
  config.json                  optional configuration
  remotes/<name>.stamp         last sync time per remote
  hook-inputs/                 pending hook inputs, retried by --all
  plugin-root                  where the plugin is installed (used by remote sync)
  marple.log                   extractor and hook log
```

## Development

```bash
npm install          # dev only: typescript and @types/node
npm test             # node --test
npm run typecheck    # tsc --noEmit
```

The code uses erasable TypeScript syntax only (no `enum`, no `namespace`, `import type` for types), so Node can run it without a build.

This repo follows the [design-log methodology](https://github.com/yoavaa/design-log-methodology). Start at [design-log/index.md](design-log/index.md) before changing anything.

## License

[MIT](LICENSE)
