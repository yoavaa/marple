---
name: report
description: Build a marple agent-velocity report from recorded Claude Code sessions (laptop and remotes like Coder) - KPIs (agent-hours/PR, tokens/PR, tokens/agent-hour), recurring papercuts across all sessions, human corrections, and outlier sessions, with evidence. Use when the user asks for a marple report, agent velocity, what slows agents down, papercuts, or session statistics.
---

# Marple report

**marple** is named after Agatha Christie's Miss Marple. She solved cases by noticing that small, ordinary details repeat. This skill does the same with agent sessions: the numbers come from scripts, and you supply the detective work, meaning causes, evidence and fixes.

## Setup

- **Plugin root:** two directories above this skill's base directory. Call it `$M` (for example `M="<base dir>/../.."`).
- **Node:** needs ≥ 22.18, which runs the `.ts` files directly. If `node` isn't on PATH, try `~/.nvm/versions/node/*/bin/node`, `~/.local/share/fnm/aliases/default/bin/node` or `/opt/homebrew/bin/node`.
- **Data:** in `~/.marple/` (`sessions/*.json`, one record per session). Reports go to `~/.marple/reports/`.
- **Scope:** take it from the user's request (date range, projects, environments). Default to the last 30 days.

## Steps

0. **Check setup.** Run `node "$M/src/status.ts"`. If `records.total` is 0, or `hook.last_hook_record` is null while `records.local > 0` (the hook has never fired), stop and run the `/marple:setup` skill first. Otherwise, go on.

1. **Pull remote records.** If `~/.marple/config.json` has `remotes`, run:
   ```bash
   node "$M/src/sync.ts"
   ```
   If the user wants remote history imported, add `--backfill`. Report any remote that couldn't be reached, and continue.

2. **Refresh local records.** This extracts missed sessions and adds missing summaries. The first run on a machine can take minutes, because each summary is one small Haiku call (~1k tokens). Tell the user before a long run.
   ```bash
   node "$M/src/extract.ts" --all --quiet
   ```

3. **Get the numbers.**
   ```bash
   node "$M/src/report.ts" --since <YYYY-MM-DD> [--until <YYYY-MM-DD>] --compare [--project p1,p2] [--env laptop,coder] --top 25
   ```
   `--compare` adds the window of the same length right before this one as a baseline. If the user names a baseline ("vs November"), pass `--baseline-since D --baseline-until D` instead.
   Add `--format json` when you need exact values. The output contains:
   - KPIs per project × environment
   - time shares
   - two papercut rankings (by total time, and by sessions affected)
   - human-correction summaries
   - recurring commands
   - friction by category
   - outlier sessions
   - warnings
   - **since the previous window:** KPI changes (only for rows with 5+ sessions on both sides) and papercut status (`new`, `persisting`, `gone`, `quiet`)

   Never recompute these numbers yourself; quote them.

4. **Papercuts lens.** This is the main job: find the small costs that recur across many sessions.
   - Take the top ~20 entries of **each** ranking. Merge signatures that are the same problem, for example `yarn vitest run` and `yarn vitest run <path>`, or a slow test plus its reruns.
   - For each merged papercut, look at 2–3 example sessions near the event:
     ```bash
     node "$M/src/show.ts" --session <id-prefix> --grep "<regex for the signature>" --context 3
     ```
     Confirm the actual cause: a flaky test, a missing doc, a cold cache, a slow tool, or the agent's own habit.
     For sessions synced from a remote (`synced_from` set), the transcript lives there. Run the same command through that remote's `exec` prefix from `~/.marple/config.json`, using the remote's `~/.marple/plugin-root`:
     ```bash
     <exec> bash -lc 'node "$(cat ~/.marple/plugin-root)/src/show.ts" --session <id> --grep "<regex>"'
     ```
   - Tool durations include any wait the call sat in, such as a permission prompt or the user. A plain read (`cat`, `ls`) over 60s is almost always a wait, not slowness; call it that.
   - Assign a category from the taxonomy below, and estimate its share of agent time from the table numbers.
   - Propose the fix in this order of preference: **validation** (a check that catches it early) → **documentation** (CLAUDE.md, a guide) → **new tooling**.
   - **Recurring commands** (the table of commands seen in 3 or more sessions): look for workarounds the agents keep rediscovering, such as a symlink, an auth check, a registry lookup or killing a stale server. Each one is a script, a doc line or a fix waiting to happen, even though no single run was slow.
   - **Human corrections:** cluster the correction summaries by meaning across sessions. A rule the human repeated in 3 or more sessions is a papercut, and its fix is usually a hook, a check or a CLAUDE.md line.
   - `cold_start` and `ask_user` are overlays. Report them, but don't add their time to totals.

5. **Villains lens.** For the top 3 outlier sessions, use `show.ts` (without `--grep`, or grepping errors and slow commands) and say what went wrong, with evidence: the session, the time, and the command or exchange.

6. **Since last time.** Use the comparison section:
   - **KPI moves:** comparable rows only. A large move deserves one sentence on why, for example a different mix of tasks (check the outlier sessions) or a papercut that's gone.
   - **Papercuts:** `gone` ones are candidate wins; name the fix if you can tell what it was. `new` ones are the fresh problems. A `persisting` one that grew is a priority. Never call a `quiet` one fixed: its project barely ran.
   - **Previous recommendations:** read the Recommendations section of the latest earlier report in `~/.marple/reports/`. For each one, say whether the KPI it named moved, using the comparison numbers.
   - The baseline is recomputed from records with the current rules, so it can differ from what the old report printed. That's intended, and makes the comparison fair.

7. **Interviews** (if records have them): compare the agent's self-reported blockers with the measured friction. Say where they agree and where they don't. They are **uncalibrated** hypotheses, not measurements: calibration matched hand coding on the top blocker in 4/10 sessions. Their value is what measurement can't see, mainly D (wrong theories and rework, the largest self-reported cost), plus B and J. Agents also tend to name the cause (B: a broken tool) where a measured view names the effect (A: a slow loop); treat those as the same finding.

8. **Write the report** in markdown, using the template below. Save it as `~/.marple/reports/<YYYY-MM-DD>-<scope>.md`, then render the HTML version next to it:
   ```bash
   node "$M/src/html.ts" ~/.marple/reports/<file>.md
   ```
   Give the user a 5-line summary and both paths.

## Taxonomy

| Code | Category |
|---|---|
| A | Slow verify loop (tests, builds, installs) |
| B | Broken or flaky environment and tooling |
| C | Discoverability (searching, unknown APIs or facts) |
| D | Wrong approach or rework |
| E | Spec and steering |
| F | External waits (CI, reviews) |
| G | Cross-repo coordination |
| H | Context loss (compaction) |
| J | Auth and access |
| K | Parallel-session contention |
| L | A process rule the human had to repeat |
| I | Other |

## Report template

```markdown
# Marple report: <scope>, <date range>
> *Named after Agatha Christie's Miss Marple, who solved cases by noticing that small,
> ordinary details repeat ("that reminds me of…"). Marple does the same with your agent
> sessions: it records every one and looks for the delays that keep coming back.*

## Headline
One sentence: what is slowest, and why.

## Since last time
<baseline window> vs <this window>. KPI moves (comparable rows only), papercuts gone / new /
persisting-and-growing, and for each recommendation of the previous report: did its KPI move?
If the baseline has no sessions, say so in one line.

## KPIs
Table per project × env: sessions, deliverables (max(PRs,1) per session), agent h/PR,
tokens/PR (input · output), tokens/agent h (input · output). Then 2–3 sentences of reading.

## Where the time goes
Model vs test / build / install / ci / explore, per project. Call out anything over 25%.

## Papercuts
| papercut | category | total time | sessions | projects | confirmed cause | fix (validation → doc → tool) |
Then the clustered human corrections (rules repeated across sessions).

## Category totals
A–L per project, with one line on the dominant category of each project.

## Villains
For each outlier session: what happened, evidence, and the lesson.

## Recommendations
Ranked by expected payoff. Each one names the KPI it should move and by roughly how much.

## Caveats
Excluded sessions, small samples (< 5 sessions), missing summaries, retention warnings,
and synced sessions whose transcripts weren't inspected.
```

## Optional: agent interviews (only when the user asks)

```bash
node "$M/src/extract.ts" --all --interview [--since D] [--project P] [--min-agent-min 10] [--max N]
```

This resumes a copy of each old session and asks it for a structured retro. It prints a token estimate and asks for confirmation. Show the estimate to the user and get a yes before passing `--yes`.
