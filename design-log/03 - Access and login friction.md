# DL#03: Access and login friction

Status: **Design**, approved for implementation (user, 2026-12-24). Builds on DL#02.

## Decisions for the Implementer (TL;DR)

- **New friction kind `auth`, category J.** The extractor emits it for:
  1. Login and auth commands the agent runs (`*login*`, `check-auth`, `gh auth`, `npm login`/`whoami`, `coderplex-ctl setup ask browser`, `gcloud auth`, `az login`, `aws sso`).
  2. Tool errors whose output says 401/403, unauthorized, expired, not logged in, missing token or credentials, or permission denied.
  3. `!` commands the user ran (`<bash-input>…</bash-input>` user records) that look like a login: the human had to step in. These get `s = 0` and the signature `user ran: <sig>`.
- **Priority:** `auth` sits right below `error`/`contention` in DL#02's one-kind-per-call order. An auth-looking error is `auth`, not `error`. A rerun of a login command is `auth`, not `rerun`, which fixes the coderplex browser-login wait being filed as B.
- **New interview field `access_issues`**, one entry per access problem:
  - `tool`
  - `kind`: `missing_login | expired | missing_credential | missing_permission | network_or_vpn`
  - `resolved_by`: `agent | user | unresolved`
  - `minutes_lost`
  - `summary` (≤20 words, no secrets)
- **`resolved_by: user` is the actionable signal:** a human had to step in, which a setup script or doc should replace.
- **Report:** a new "Access" section. It holds deterministic `auth` friction by signature (time, sessions, projects), and interview access issues grouped by tool and kind.
- **`--reinterview`:** re-runs the interview on sessions that already have one, so the 10 calibration sessions can answer the new question.
- **Extractor version 9.** Records are re-extracted automatically.

## Background

In the calibration run (DL#02, criterion 10), interviews reported 165 minutes of J in 2 of 10 sessions. Measured friction reported 0. Access problems rarely surface as auth errors:
- browser-login waits looked like reruns (B)
- auth pre-checks succeed, so they only appeared as recurring commands
- missing tokens fail later as 404s or empty results in other tools

## Problem

Logins and missing credentials stall agents, often until a human acts. Release 1 neither measures this nor asks about it, so it can't show which tool needs a setup step or a doc.

## Prior Art / Adjacent Mechanisms

| Mechanism | Solves / constrains |
|---|---|
| DL#02 `errorCategory` → J for auth-looking errors | ♻️ Partial. These were `error` events with cat J, and they only fired when the error text was explicit. Becomes the `auth` kind. |
| DL#02 recurring commands | Shows `mcp-s-cli check-auth` in 8 sessions, but with no time and no category. Stays; `auth` adds the time and the J label. |
| DL#02 rerun rule | Misfiled `coderplex-ctl setup ask browser` (23m) as B. Fixed by the priority above. |
| DL#02 interview `blockers[]` | Can mention access, but only when it ranks in the top 3. The structured field asks every time. |

Null hypothesis: could interviews alone cover this? No. Interviews are opt-in and uncalibrated (DL#02 criterion 10), and the continuous record needs a deterministic signal.

## Questions and Answers

1. **Q: Are user `!` commands in scope beyond logins?**
   **A:** No, logins only. Other `!` commands are normal human work.
2. **Q: Does `auth` time count in totals?**
   **A:** Yes. It's real time the session was blocked, unlike the `ask_user` and `cold_start` overlays.
3. **Q: How do we avoid false positives, such as "permission denied" from a sandbox or a file mode?**
   **A:** Permission phrases only count when they come with an auth context word (token, login, credential, role, scope, unauthorized, 401/403). Claude Code's own permission-rule denials stay E (DL#02 `REJECTED`).

## Design

- **`friction.ts`:** `AUTH_CMD` and `AUTH_ERR` regexes, plus `isAuthCommand(cmd)` and `isAuthError(text)`.
- **`metrics.ts`:**
  - `onToolResult`: `error && isAuthError` → `auth` with sig `<tool>: <normalized error>`. Else, if the Bash command is an auth command → `auth` with the command sig. Both come before rerun and slow.
  - `onUser`: a `<bash-input>` text that is an auth command → `auth` with `user ran: <sig>` and s = 0.
- **`types.ts`:** `FrictionKind` gains `auth`. `Interview` gains `access_issues: AccessIssue[]`.
- **`interview.ts`:** schema and prompt get `access_issues`. `selectForInterview` takes `redo`, set by `--reinterview`.
- **`report.ts`:** `access` data (auth papercuts, plus interview issues grouped by tool and kind) and a markdown "Access" section.

## Verification Criteria

1. **Unit tests:** an auth command, a 401 error, a user `!` login, a rerun of a login command (→ `auth`, not `rerun`), and a sandbox "permission denied" with no auth context (→ not `auth`).
2. **December data, deterministic side:** the Access section lists the `coderplex-ctl setup ask browser` wait (J, ~23m) and `mcp-s-cli check-auth`.
3. **December data, interview side:** re-interviewing the 10 calibration sessions returns `access_issues` for `36c3fc89`, naming the missing Wix CLI site token.
4. `tsc --noEmit` is clean, and all tests pass.

## Scope Pre-mortem

| Gap | Decision |
|---|---|
| Detecting a missing credential that fails as a plain 404 or empty result | Out of scope deterministically, because it's indistinguishable from a real 404. The interview covers it. |
| Auto-fixing logins (refresh tokens, pre-login scripts) | Out of scope. The report recommends; humans fix. |
| Coder-side reinterview | The re-run covers the 10 laptop calibration sessions only. Coder sessions can be interviewed remotely later. |

## Implementation Plan

1. Types, regexes, metrics rules, tests (criterion 1).
2. Interview schema, prompt and `--reinterview`; report section; tests.
3. Bump the extractor version, deploy to Coder, re-extract, then check criterion 2.
4. Re-interview the 10 calibration sessions, then check criterion 3. Append Implementation Results.
