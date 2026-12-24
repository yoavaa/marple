# marple

> *"Human nature is much the same everywhere."* Miss Marple solved her cases by noticing small, ordinary details and recognizing the pattern: "that reminds me of what happened at…". She didn't rely on one dramatic clue. **marple** does the same with your agent sessions. It quietly records every one, then finds the delays that keep coming back.

A Claude Code plugin for measuring agent coding velocity:

- **Records.** A `SessionEnd` hook extracts one record per session (agent time, input and output tokens, tool time by type, errors, PRs) into `~/.marple/sessions/<session-id>.json`.
- **Reports.** The `/marple:report` skill turns the records into a report per project and environment. It covers agent-hours per PR, tokens per PR, tokens per agent-hour, where the time goes, and the likely blockers.

Status: **release 1 implemented**. See [DL#02](design-log/02%20-%20Release%201%20-%20session%20recorder%20and%20reports.md). The research behind it is in [DL#01](design-log/01%20-%20Agent%20velocity%20research.md).

This repo follows the [design-log methodology](https://github.com/yoavaa/design-log-methodology). Start at [design-log/index.md](design-log/index.md).
