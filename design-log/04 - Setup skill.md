# DL#04: Setup skill (`/marple:setup`)

Status: **Implemented** (2026-12-27; live runs on 0.0.2 and 0.0.4). Builds on DL#02 and DL#03.

## Decisions for the Implementer (TL;DR)

- **One new skill, `/marple:setup`, safe to re-run.** The first run sets marple up. Every later run is the "inspect history" view: it checks health, fixes nothing that's already fine, and prints what's recorded.
- **The numbers come from code: a new `src/status.ts`** prints one JSON object (health, history, retention, remotes). The skill only interprets it and asks questions. This is the same split as `report.ts` and the report skill (DL#02).
- **`status.ts` is mostly a validator.** It catches a hook that never fires, short retention, pending hook inputs and unconfigured remotes before a report is built on bad data. That follows the rule "validation first".
- **No duplicated logic.** The "does this transcript need extraction or a summary?" test moves out of `backfill()` into an exported `transcriptState()`, which `backfill()` and `status.ts` both use. The `cleanupPeriodDays` read moves from `report.ts` to `store.ts`.
- **Fix: remote backfill on a fresh install.** `sync.ts --backfill` needs `~/.marple/plugin-root`, which only exists after the extractor has run once (✅ `extract.ts:199-205`). A remote that was just installed has no plugin root yet, so the backfill fails with "marple not installed". The fix falls back to `installPath` in `~/.claude/plugins/installed_plugins.json`.
- **Setup can also run agent interviews (Q5):** it asks whether to, shows the dry-run token estimate, and needs a second yes before it runs them.
- **The skill changes user settings only after asking**:
  - `cleanupPeriodDays` in `~/.claude/settings.json`
  - `remotes` in `~/.marple/config.json`
  - installing the plugin on a remote
- **The history import stays `extract.ts --all`.** Setup runs it up front, with a count and a token estimate. The report skill keeps its own `--all` run (DL#02), which becomes a no-op after setup.

## Background

The README told users to run `node src/extract.ts --all` once after installing. That has two problems:
- The path only works from a checkout. A plugin installed from GitHub lives in `~/.claude/plugins/cache/marple/marple/<version>/`, and users don't know where that is.
- Step 2 of the report skill already runs `--all` (✅ `skills/report/SKILL.md` step 2), so the command isn't needed. The README was changed on 2026-12-27 to say this.

What's still missing is everything around the import:
- **Hook health:** the hook fails silently by design (DL#02 "Hook"). Nothing tells the user that sessions aren't being recorded.
- **What's recorded:** you can't see your history without building a full report.
- **Retention:** transcripts are deleted after 30 days unless `cleanupPeriodDays` is set. The report only warns about it afterwards, by which time history is already lost.
- **Remotes:** they need hand-written JSON, a separate install on the remote, and a first backfill that fails on a fresh install (see TL;DR).

## Problem

A new user, or a user adding a machine, should get from "plugin installed" to "history imported, hook working, remotes syncing" with one command, without knowing where the plugin lives. The same command should answer "what does marple have on me?" at any later time.

## Prior Art / Adjacent Mechanisms

| Mechanism | Solves / constrains |
|---|---|
| Report skill steps 1–2: `sync.ts`, then `extract.ts --all --quiet` | ✅ (`skills/report/SKILL.md`) Imports history on the first report. That's enough for import, but it's slow and unannounced, and it does nothing for health, retention or remotes. Stays unchanged. |
| `backfill()` staleness test | ✅ `extract.ts:149-155`: no record, an older transcript mtime, an older `extractor_version`, or `--force-summary`. A missing summary is checked separately (`:155`). Becomes `transcriptState()`. |
| `backfill()` progress | ✅ Writes `extracting i/n` and `summarizing i/n` to stderr unless `--quiet` (`extract.ts:147,175`). Setup runs it without `--quiet`. |
| `report.ts` `retentionWarning()` | ✅ `report.ts:197-205`: reads `cleanupPeriodDays` from `~/.claude/settings.json` only. Moves to `store.ts`; the report keeps the warning. |
| `report.ts` scope and KPIs | ✅ Gives session counts per project × env, but only after filtering, and with no pending or stale counts and no hook health. It can't be the status view. |
| `sync.ts --backfill` | ✅ `sync.ts:68-76`: reads `~/.marple/plugin-root` on the remote, and reports "not installed" when it's missing. Gets the `installPath` fallback. |
| `~/.claude/plugins/installed_plugins.json` | ✅ `plugins["marple@marple"][0].installPath` gives the install folder (seen in a scratch install, 2026-12-27). ⚠️ This is Claude Code's internal file, not a documented API. It's only a fallback after `plugin-root`. |
| Record `source: hook \| backfill` | ♻️ DL#02 Record schema. The newest `source: "hook"` record shows the hook works. |
| `hook-inputs/` leftovers and `marple.log` "node not found" | ✅ `hooks/session-end.sh`: the input is kept, and the line is logged, when node is missing. Both are health signals. |

**Null hypothesis:** the README plus the report skill's own `--all` run is enough. It fails on four counts: the hook can break silently, transcripts expire before anyone sets retention, remote setup is manual, and a fresh remote fails to backfill.

**Could the skill do it all with shell commands and no `status.ts`?** No. Staleness depends on `EXTRACTOR_VERSION`, so a shell copy would drift from the extractor. `node` lookup across nvm and fnm is also exactly where shell commands failed in DL#02 phase 0.

## Questions and Answers

1. **Q: Name: `setup`, `init` or `status`?**
   **Proposed:** `setup`. A re-run starts with the status view, and the skill description says it also inspects history, so "marple status" or "what has marple recorded" still triggers it.
   **A (user): `setup`.**
2. **Q: What `cleanupPeriodDays` value should setup offer?**
   **Proposed:** 365. Transcripts are the only input for deep dives (`show.ts`) and interviews. A year of laptop transcripts is a few GB ⚠️ (to measure in phase 2 and show the user before asking).
   **A (user): 365, and only after the user confirms.**
3. **Q: Should setup install the plugin on a remote, or only check for it?**
   **Proposed:** check, then offer to install with the two `claude plugin` commands run through the remote's `exec` prefix. Run them only after the user says yes.
   **A (user): yes, install it, but the prompt must tell the user exactly that: it will install the marple plugin on `<remote>` by running those commands there.** ⚠️ This needs `claude` on the remote's login `PATH` (`bash -l`). Verify in phase 3.
4. **Q: Should the report skill send users to setup?**
   **Proposed:** yes, but only when there are no records at all, or `status.ts` shows the hook has never fired. Otherwise the report runs as today.
   **A (user): yes.**
5. **Q: Should setup offer agent interviews?**
   **Proposed:** no. They're opt-in, uncalibrated and expensive (DL#02 criterion 10). The report skill keeps them.
   **A (user): ask.** Setup asks whether the history import should also interview past sessions. If the user says yes, it runs the dry run, shows the token estimate, and adds `--yes` only after a second confirmation. This uses the same flow as the report skill's optional interviews. Interviews run on this machine's transcripts only.

## Design

```mermaid
flowchart TD
  S[/marple:setup/] --> ST[status.ts → JSON]
  ST --> H{hook healthy?}
  H -->|no| HF[explain: restart session, node path, log line]
  H --> R{cleanupPeriodDays ≥ 90?}
  R -->|no| RA[ask → set 365 in settings.json]
  R --> I{new or stale transcripts?}
  I -->|yes| IA[show count + token estimate → extract.ts --all]
  I --> M{remotes?}
  M -->|ask| MA[test exec → check or install plugin → write config → sync.ts --backfill]
  M --> O[status.ts again → history overview → suggest /marple:report]
```

### `src/store.ts`

```ts
export function cleanupPeriodDays(): number | null; // from ~/.claude/settings.json; null when unset or unreadable
```

`report.ts` `retentionWarning()` calls it. Its behavior doesn't change.

### `src/extract.ts`

```ts
export type TranscriptState = "new" | "stale" | "needs_summary" | "fresh";
export function transcriptState(t: string, existing: SessionRecord | null, o: { withSummary: boolean; forceSummary?: boolean }): TranscriptState;
```

`backfill()` uses it in place of the inline test at `:149-155`. Same behavior, so the existing backfill tests must still pass unchanged.

### `src/status.ts` (new CLI)

`node src/status.ts` prints one JSON object. It's read-only: it doesn't write records, call Claude, or touch remotes.

```jsonc
{
  "node": { "path": "/Users/x/.nvm/versions/node/v24.22.2/bin/node", "version": "24.22.2", "ok": true },
  "plugin_root": "/Users/x/.claude/plugins/cache/marple/marple/0.0.1",
  "hook": {
    "last_hook_record": "2026-12-27T08:10:00Z",  // newest local record with source "hook"; null = never fired
    "pending_inputs": 0,                         // files in hook-inputs/
    "node_not_found": { "count": 0, "last": null } // marple.log lines
  },
  "transcripts": { "on_disk": 281, "oldest": "2026-11-27", "newest": "2026-12-27",
                   "new": 3, "stale": 0, "needs_summary": 1, "fresh": 277,
                   "summary_tokens_estimate": 4000 },   // (new + stale + needs_summary) × ~1k
  "records": { "total": 369, "local": 284, "synced": { "coder-jay": 85 },
               "from": "2026-11-24", "to": "2026-12-27",
               "by_project_env": [ { "project": "jay", "env": "laptop", "sessions": 31 } ] },
  "retention": { "cleanup_period_days": 365, "ok": true },  // ok = set and ≥ 90
  "remotes": [ { "name": "coder-jay", "last_sync": "2026-12-24T17:20:00Z" } ],
  "warnings": [ "…" ]
}
```

- `by_project_env` counts interactive, non-empty records, using `selectRecords()` from `report.ts` with no date filter. That keeps the counts the same as a report's.
- `node.ok` means the version is ≥ 22.18.
- Hook health counts only local records. Synced records were recorded by another machine's hook.

### `src/sync.ts`

In the remote backfill script, when `plugin-root` is missing, read `installPath` with node:

```bash
ROOT=$(cat ~/.marple/plugin-root 2>/dev/null)
[ -z "$ROOT" ] && ROOT=$("$NODE" -e 'try{const p=require(process.env.HOME+"/.claude/plugins/installed_plugins.json").plugins;const k=Object.keys(p).find(k=>k.startsWith("marple@"));process.stdout.write(p[k][0].installPath)}catch{}')
```

The extractor writes `plugin-root` on its first run, so the fallback only matters once.

### `skills/setup/SKILL.md`

The steps, in order. Each one is skipped when it's already fine:

1. **Status.** Run `status.ts` and show a short health table: node, hook, retention, transcripts to import, remotes.
2. **Hook.**
   - If the hook has never fired: there's nothing to fix if this is the first session since install. Recording starts when a session ends.
   - If `node_not_found > 0`: show the log line, and the node path the hook searches.
3. **Retention.** If retention isn't ok, explain the loss, show the transcript disk size, and ask before setting `cleanupPeriodDays: 365`. Edit the JSON and keep every other key.
4. **Import.** If `new + stale + needs_summary > 0`, show the counts and the token estimate, then run `extract.ts --all` without `--quiet`.
   - Then ask whether to also interview past sessions (Q5). If yes, run `extract.ts --all --interview` (a dry run), show the estimate, and run it again with `--yes` only after the user confirms.
5. **Remotes.** Ask whether agents also run on other machines. For each one:
   1. Get the `exec` prefix, then test it with `<exec> true`.
   2. Check for the plugin with `<exec> claude plugin list`. If it's missing, say that you will install the marple plugin on that machine, show the two commands, and run them only after a yes (Q3).
   3. Add the remote to `config.json`.
   4. Run `sync.ts --remote <name> --backfill`.
6. **Overview.** Run `status.ts` again and show the sessions per project × env, the date range, and the hosts. Then suggest `/marple:report`.

The report skill gets a step 0, per Q4.

## Verification Criteria

1. **Unit tests:**
   - `transcriptState` returns new, stale (by mtime and by version), needs_summary and fresh on fixtures.
   - `backfill()` behaves the same as before.
   - `status.ts` on a fixture `MARPLE_HOME` gets the right counts, hook health (with and without hook records, and with a "node not found" line), and retention (unset, 30, 365).
2. **Agreement:** on the laptop, `status.ts` `new + stale` equals the `extracted` count of an `extract.ts --all` run right after it.
3. **Fresh remote:** on a remote that has the plugin but no `plugin-root`, `sync.ts --backfill` imports records instead of reporting "not installed".
4. **Idempotent:** a second `/marple:setup` right after the first changes nothing and only prints the overview.
5. **Live:** run setup on the laptop after switching from `marple@marple-local` to `marple@marple`. It reports the hook as healthy once a session has ended, and the Coder remote is synced.
6. `tsc --noEmit` is clean, and all tests pass.

## Scope Pre-mortem

| Gap | Decision |
|---|---|
| Uninstall and data cleanup (`~/.marple`) | Defer. One README line if asked. |
| Moving existing `marple@marple-local` installs to `marple@marple` | README only (Install section). It's a one-time change. |
| `cleanupPeriodDays` set in project or local settings, or under `CLAUDE_CONFIG_DIR` | Out of scope. Read `~/.claude/settings.json` only, the same as `report.ts` today. |
| Discovering remotes automatically | Out of scope. The user names them. |
| Windows | Out of scope, as in DL#02. |
| Interviewing remote sessions | Out of scope. Interviews need the transcript, which stays on the remote. The user can run setup on that machine. |

## Implementation Plan

1. **Phase 1: refactor.** Add `transcriptState()` and `store.cleanupPeriodDays()`. Tests first, and the existing tests must stay green.
2. **Phase 2: `status.ts`**, with tests. Measure the size of `~/.claude/projects` for Q2.
3. **Phase 3: `sync.ts` fallback.** Test it on Coder against a fresh install (criterion 3).
4. **Phase 4: skills.** Write `skills/setup/SKILL.md`, and add step 0 to the report skill.
5. **Phase 5: README.** Install ends with "then run `/marple:setup`". Usage step 1 points to it, and the command reference gains `status.ts`.
6. **Phase 6: live run** on the laptop and Coder (criteria 2, 4, 5).

## Examples

✅ What the user sees on the first run:

```text
marple setup
  node      ✓ v24.22.2
  hook      ✗ no session recorded yet (normal right after install; ends of sessions are recorded)
  retention ✗ transcripts kept 30 days (~/.claude/settings.json has no cleanupPeriodDays)
  import    281 past sessions found, ~281k tokens of Haiku summaries, ~5 min
  remotes   none configured
```

❌ What the README told users before:

```bash
node src/extract.ts --all   # only works from a checkout; the report skill already does this
```

## Trade-offs

- **A new CLI (`status.ts`) against shell in `SKILL.md`:** one more file, but the counts can't drift from the extractor, and it's testable.
- **Reading Claude Code's `installed_plugins.json`:** this is an internal file that may change. It's only a fallback, and `plugin-root` takes over after the first extraction. Revisit if: Claude Code exposes the plugin root to non-hook processes.
- **Setup edits user settings:** always after asking, and only the one key.

## Implementation Results (2026-12-27)

**Tests: 23/23 passing** (18 before, plus 5 in `test/status.test.ts`). `tsc --noEmit` is clean.

- **Phase 1:** `transcriptState()` in `extract.ts`, used by `backfill()`. `cleanupPeriodDays()` and `claudeSettingsPath()` in `store.ts`; `MARPLE_CLAUDE_SETTINGS` overrides the path for tests, the same way `MARPLE_CLAUDE_PROJECTS` does. The existing backfill tests pass unchanged.
- **Phase 2:** `src/status.ts`. It runs in 0.15s on 281 transcripts and 369 records.
  - Q2 measurement: `~/.claude/projects` holds 284 MB for one month (11-25 → 12-27), so about 3.4 GB a year. The skill shows this estimate before asking.
- **Phase 3:** `sync.ts` falls back to `installed_plugins.json`. The remote script is now the exported `REMOTE_BACKFILL`, so it can be tested.
  - ✅ Q3 assumption: `claude` is on Coder's login PATH (`/home/coder/.local/bin/claude`), so setup can install the plugin there.
  - ✅ On Coder, `installPath` (`~/.claude/plugins/cache/marple/marple/0.0.1`) equals the existing `plugin-root`.
- **Phase 4:** `skills/setup/SKILL.md`, and step 0 in the report skill (Q4).
- **Phase 5:** README. Install now ends with `/marple:setup`, and Usage step 1 describes it. The command reference gained `status.ts`.

**Verification:**

| Criterion | Result |
|---|---|
| 1. Unit tests | ✅ transcriptState (all 4 states, 3 kinds of stale), cleanupPeriodDays, status (counts, hook health, synced vs local, remotes, warnings), the CLI, and the remote fallback against a fake remote (a local shell with an empty `HOME`) |
| 2. status agrees with `--all` | ✅ status predicted `new 2 + stale 3`; `extract.ts --all` then extracted 5 (and summarized 5). Afterwards status showed 0 to import. |
| 3. Fresh remote | ✅ Live on Coder, with `plugin-root` moved aside: `sync.ts --backfill` ran the remote backfill (extracted 3, summarized 3) and pulled 5 and updated 6 records. The extractor recreated `plugin-root`, identical to the original. |
| 4. Idempotent re-run | ⚠️ `status.ts` part verified: after the import, it shows nothing to do and no warnings. The skill run itself is pending (see below). |
| 5. Live laptop run | ⚠️ Pending. The laptop is still on the `marple@marple-local` folder install, which loads skills from this checkout. `/marple:setup` needs a new session, after switching to `marple@marple`. |
| 6. tsc and tests | ✅ |

**Findings:**
- **Remote commands lose their quoting.** `coder ssh … -- bash -l -c '<script>'` ran `mv` with no arguments: ssh-style prefixes join the arguments into one string. `sync.ts` already avoids this by sending scripts over stdin (`bash -l -s`), so the setup skill tells Claude to do the same.
- **The Coder workspace was already on `marple@marple`** when phase 3 looked at it.

**Deviations:**
- **`status.ts` adds `transcripts.bytes`,** which the design didn't list. It's needed for the Q2 size estimate.
- **`retentionWarning()` now warns when `settings.json` is unreadable.** Before, it said nothing in that case; now an unreadable file counts as unset. That's the safer default.
- **`summaryEnabled()` is now exported from `extract.ts`,** so status uses the same "are summaries on?" rule as backfill.

**Claims falsified:** none. Q3's ⚠️ (`claude` on the remote's login PATH) was verified on Coder.

### First live run of `/marple:setup` (0.0.2, 2026-12-27)

The health table was right (node, hook, retention 365, coder-jay synced), and the overview listed 376 sessions from 2026-11-03 to 2026-12-27. It found two bugs, both fixed in 0.0.3:

- **A re-run could never be a no-op (criterion 4).** The session running setup is always newer than its record, so `status.ts` counted it as `stale` on every run, and any other open session too. The import step then always ran.
  **Fix:** `status.ts` puts any non-fresh transcript written in the last 10 minutes into a new `transcripts.active` count, which is left out of the token estimate. The skill never imports for active sessions alone, because the hook imports each one when it ends. `transcriptState()` and `backfill()` are unchanged, so a report still refreshes running sessions.
- **Progress flooded the output.** The skill runs the import without `--quiet`, but outside a terminal the `\r` counter turned into one 281-step line.
  **Fix:** `backfill()` writes the `\r` counter only when stderr is a terminal. Otherwise it writes one line per stage (`marple: extracting 281 transcripts`).

**Tests: 25/25 passing** (2 new: the active window, and non-terminal progress). `tsc --noEmit` is clean. After the fix, laptop status shows `active 1` (this session) and nothing else to do.

**Deviation:** `transcripts.active` is a field the design didn't have.

**Claims falsified:** DL#04 criterion 4 assumed `status.ts` would show nothing to do right after an import. It can't while sessions are running; fixed as above.

### Second live run (0.0.4, 2026-12-27): criteria 4 and 5 met

`/marple:setup` on the laptop skipped hook, retention and remotes, asked no questions, and went straight to the overview (377 sessions, 93 synced from `coder-jay`, no warnings). It imported 2 sessions first. Both were real work, not a bug: they ended at 11:59:35 when the user closed terminals to restart Claude Code after the plugin update, and `marple.log` has no hook line for them. The SessionEnd hook doesn't fire on every exit. The `--all` safety net in setup and report catches those sessions, as designed (♻️ DL#02 "backfill").

**Finding: log noise.** `marple.log` had 238 `transcript missing` lines, one every 16 minutes. 237 of them were `~/.coderplex/local` sessions, whose project directory doesn't exist: a headless `claude` that never persists a transcript.
**Fix (0.0.5):** `runHookInput` logs only when the transcript's directory exists but the file doesn't. A missing directory means the session never persisted anything, so it's skipped without a line. The input is consumed either way.

**Tests: 29/29 passing** (1 new: silent skip vs. logged miss). `tsc --noEmit` is clean.

**Claims falsified:** none.
