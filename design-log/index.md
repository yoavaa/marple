# Design Log Index

## Research
| # | Title | Description |
|---|-------|-------------|
| 01 | [Agent velocity research](01%20-%20Agent%20velocity%20research.md) | **[Retrospective]** Dec 2026 analysis of 176 Jay sessions (laptop + Coder): KPIs, blockers, methodology, hook behavior |

## Core
| # | Title | Description |
|---|-------|-------------|
| 02 | [Release 1: session recorder and reports](02%20-%20Release%201%20-%20session%20recorder%20and%20reports.md) | **[Implemented]** ⚠️ Corrected by DL#03 · TypeScript SessionEnd recorder to `~/.marple/sessions/`, plus a report skill (KPIs, papercuts, villains), backfill + optional interview, remote sync |
| 03 | [Access and login friction](03%20-%20Access%20and%20login%20friction.md) | **[Implemented]** `auth` friction kind (J), interview `access_issues`, report Access section, `--reinterview` |
| 04 | [Setup skill](04%20-%20Setup%20skill.md) | **[Implemented: phases 1–5]** `/marple:setup`: re-runnable setup and history view; `status.ts` health check, retention, import, remotes |
| 05 | [Since last time](05%20-%20Since%20last%20time.md) | **[Implemented]** Reports keep a 30-day window and compare it with the window before: KPI deltas (≥5-session gate), papercuts new/gone/persisting/quiet |
