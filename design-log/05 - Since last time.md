# DL#05: Since last time (window comparison in reports)

Status: **Implemented** (2026-12-27). Builds on DL#02 (report) and DL#04.

## Decisions for the Implementer (TL;DR)

- **Reports keep a fixed window (default: the last 30 days) and add a comparison to the window before it.** They don't cover all history, and they don't cover only the time since the last report (see Q1).
- **No snapshots.** Records never expire; only transcripts do (♻️ DL#02 Background). So `report.ts` recomputes the baseline window from the same records, with today's extractor rules. Both windows are measured the same way, which is better than diffing against numbers an older extractor printed.
- **`report.ts --compare`** sets the baseline to the window of equal length right before `--since`…`--until` (`until` defaults to today). `--baseline-since D --baseline-until D` overrides it. The result goes in `ReportData.comparison`, and the markdown gets a section for it.
- **A KPI change is only called a change when both windows have ≥ 5 sessions** for that project × env. That's the same threshold as the existing small-sample warning (✅ `report.ts`: "Fewer than 5 sessions (indications, not findings)").
- **Papercut status:**
  - `new`: in this window only.
  - `persisting`: in both, with times and sessions for each.
  - `gone`: in the baseline only, **and** one of its projects had ≥ 5 sessions in this window.
  - `quiet`: in the baseline only, and its projects had too little activity to tell.

  Without `quiet`, a project nobody worked on would look like it had fixed all its papercuts.
- **The skill checks the previous report's recommendations.** It reads the Recommendations section of the latest earlier report in `~/.marple/reports/` and says, for each one, whether the KPI it named moved. That's interpretation, so it stays in the skill, as in DL#02.

## Background

The user asked whether a report should cover all history or only the time since the last report. Today the report skill reports the last 30 days by default (✅ `skills/report/SKILL.md` Setup, "Scope"). It never says whether things got better, which is the point of acting on a report's recommendations.

## Problem

After fixing papercuts, the user needs to see whether the KPIs moved and which papercuts disappeared, without losing the statistical footing that a single window gives.

## Prior Art / Adjacent Mechanisms

| Mechanism | Solves / constrains |
|---|---|
| `aggregate(all, o)` with `since`/`until` | ✅ `report.ts:31-45`: filters by session start day, inclusive. Running it twice gives both windows, so no new aggregation is needed. |
| `KpiRow` per project × env | ✅ `report.ts:47-64`. Compared fields: `sessions`, `agent_h_per_pr`, `input_per_pr`, `prompts_per_pr`. |
| `papercuts()`, keyed by `kind` + `sig` | ✅ `report.ts`: signatures are normalized across sessions (DL#02 "Friction events"), so the same key matches across windows. |
| Small-sample warning (< 5 sessions) | ✅ Reused as the comparability gate. |
| Saved reports (`~/.marple/reports/*.md`) | Prose for people; the numbers aren't machine-readable. Used only for the previous recommendations, which Claude reads. |
| `extractor_version` re-extraction | ♻️ DL#02 deviations: after a rule change, `--all` re-extracts old records. So a recomputed baseline uses current rules, which is what makes the comparison fair. |

**Null hypothesis:** the user runs two reports and compares them by eye. That works, but a report's top-25 lists can't show what's *gone* (something missing from a top list may just have dropped below the cut), and nothing applies the small-sample rule. The cost of doing it in code is one function and one markdown section.

## Questions and Answers

1. **Q: All history, only since the last report, or a window?**
   **A (user, 2026-12-27; proposed in chat):** a window (30 days by default) plus a comparison with the window before it.
   - All history lets fixed problems drown out new ones.
   - Only since the last report gives samples too small to find patterns.
2. **Q: Should the baseline be the previous *report's* window, or the previous equal-length window?**
   **A (implementer):** the previous equal-length window by default. Reports are irregular, and recovering an old report's scope would need a saved snapshot (new surface). The skill can pass `--baseline-since/--baseline-until` when the user asks for a specific baseline. Revisit if: users mostly want "vs my last report" and their reports are monthly anyway.

## Design

```ts
// report.ts
export interface ReportOptions { /* … */ baseline?: { since: string; until: string } }
export function previousWindow(since: string, until: string): { since: string; until: string };
export interface Comparison {
  baseline: { since: string; until: string; sessions: number };
  current: { since: string; until: string };
  kpis: { project: string; env: string; comparable: boolean;
          sessions: [number, number]; agent_h_per_pr: [number, number];
          input_per_pr: [number, number]; prompts_per_pr: [number, number] }[];   // [baseline, current]
  papercuts: { kind: FrictionKind; sig: string; cat: Category;
               status: "new" | "persisting" | "gone" | "quiet";
               total_s: [number, number]; sessions: [number, number]; projects: string[] }[];
}
// ReportData gains: comparison: Comparison | null
```

- **`previousWindow("2026-12-01", "2026-12-30")`** returns `{ since: "2026-11-01", until: "2026-11-30" }`: the same number of days, ending the day before `since`.
- **KPI rows:** every project × env present in either window. A side with no sessions gets 0s and `comparable: false`.
- **Papercuts:**
  - Use the same filter as `papercuts_by_time`: time > 0, and not an overlay.
  - Take the union of both windows' full lists, ranked by `max(baseline, current)` total time, and keep the top `top` entries (default 25).
  - Activity for the `gone` / `quiet` decision is the current window's session count per project.
- **CLI:**
  - `--compare` needs `--since`, and errors without it.
  - `--baseline-since` and `--baseline-until` must be given together, and they imply `--compare`.
- **Markdown:** a "Since the previous window" section after the KPI table:
  - a KPI table with `before → after (Δ%)`, marked `(small)` when the row isn't comparable
  - a papercut table with the status per row

### Skill changes (`skills/report/SKILL.md`)

- **Step 3** always passes `--compare` with `--since`.
- **The template** gets a **"Since last time"** section right after the Headline:
  - KPI moves (comparable rows only)
  - new, gone and persisting papercuts
  - for each recommendation in the latest earlier report, whether its KPI moved
  - note that the baseline is recomputed with current rules, so it can differ from what the old report printed
- **When there's no baseline data** (the first weeks after install), the section says so in one line.

## Verification Criteria

1. **Unit tests:**
   - `previousWindow` arithmetic, including across a month boundary.
   - KPI pairs, and `comparable` set by the 5-session rule.
   - All four papercut statuses, including `quiet` for an inactive project.
   - The markdown section is rendered only when comparing.
   - The CLI errors on `--compare` without `--since`.
2. **Real data:** `report.ts --since 2026-12-13 --compare` (baseline 2026-11-28 → 2026-12-12) gives:
   - comparable rows for jay laptop and jay coder
   - papercuts marked `persisting` for known long-lived ones (`cold_start` doesn't count: it's an overlay; for example jay's `yarn vitest run`)
   - no `gone` row for a project with fewer than 5 sessions in the current window
3. `tsc --noEmit` is clean, and all tests pass.

## Scope Pre-mortem

| Gap | Decision |
|---|---|
| Comparing human corrections (repeated rules) | Defer. Matching them is semantic, which the skill does by reading both windows' correction lists if asked. There's no code mapping. |
| Statistical significance beyond the 5-session gate | Out of scope. Deltas are shown with sample sizes, not confidence intervals. |
| Trend charts across many windows | Defer. One baseline is enough to answer "did it work?" |
| Comparing interviews | Out of scope. They're opt-in and uncalibrated. |

## Implementation Plan

1. Tests for `previousWindow`, `compare`, and the markdown section (failing first).
2. `report.ts`: `previousWindow`, a `compare` step in `aggregate` when `o.baseline` is set, the markdown section, and the CLI flags.
3. The skill's step 3 and template, and a README line.
4. Real-data check (criterion 2), then a version bump and push.

## Examples

✅ The markdown section:

```markdown
## Since the previous window (2026-11-28 → 2026-12-12 vs 2026-12-13 → 2026-12-27)

| project | env | sessions | agent h/PR | input/PR | prompts/PR |
|---|---|---|---|---|---|
| jay | laptop | 14 → 18 | 0.24 → 0.19 (−21%) | 17.0M → 15.1M (−11%) | 6.1 → 5.0 (−18%) |
| website | laptop | 3 → 2 (small) | 0.25 → 0.10 | 8.8M → 3.6M | 4.0 → 2.0 |

| status | papercut | cat | time before → after | sessions | projects |
|---|---|---|---|---|---|
| persisting | rerun `yarn vitest run <path>` | B | 22m → 18m | 6 → 5 | jay |
| gone | slow_cmd `yarn install` | A | 14m → 0m | 4 → 0 | jay |
| quiet | slow_cmd `bazel build <path>` | A | 9m → 0m | 2 → 0 | wix-vmr-repo |
```

❌ Calling `bazel build` fixed because it vanished from a window in which wix-vmr-repo had 1 session.

## Trade-offs

- **Recomputing against stored snapshots:** recomputing means the baseline can differ from the numbers the old report printed. In exchange, the comparison is fair, and there's nothing new to store.
- **Equal-length window against "since my last report":** the equal-length window is predictable and needs no state. Its cost is that it may not line up with the user's report dates.

## Implementation Results (2026-12-27)

**Tests: 28/28 passing** (3 new in `test/report.test.ts`: `previousWindow`; the comparison with all four statuses, the 5-session gate and the markdown; the CLI flags). `tsc --noEmit` is clean.

- **`report.ts`:**
  - `previousWindow()` and `compare()`, plus `Comparison` and `ReportData.comparison`
  - `renderComparison()`, placed after the KPI table
  - the `--compare`, `--baseline-since` and `--baseline-until` flags
  - `kpiRows()` and `timed()` were factored out, so the two windows use exactly the same KPI and papercut rules as the main report
  - `MIN_SESSIONS` replaces the literal 5 in the small-sample warning
- **Skill:** step 3 passes `--compare`. The new step 6, "Since last time", covers interpreting KPI moves, the meaning of each status, and checking the previous report's recommendations. The template has a "Since last time" section after the Headline.
- **README:** Usage step 2 describes the comparison. The command reference lists the new flags.

**Criterion 2 (real data):** `report.ts --since 2026-12-13 --until 2026-12-27 --compare` used the baseline 2026-11-28 → 2026-12-12.
- ✅ jay laptop (11 → 16 sessions), jay coder (10 → 12) and jay-dev-machine coder (5 → 19) are comparable, with deltas.
- ✅ `yarn vitest run` and `yarn build` are `persisting`.
- ✅ The coderplex browser login (`auth`, 29m) is `quiet`, not `gone`: its project, `generic`, had 3 sessions in the new window.
- ✅ No `gone` row for a project under the gate.

**Finding:** the KPI table lists every project × env in either window, 24 rows on real data, most of them `(small)`. That's acceptable, because the skill quotes only comparable rows, but it's noisy for people reading the raw `report.ts` output. Revisit if: users read the raw output directly.

**Deviations:**
- **`current.until` defaults to today** when `--until` isn't given, so the section header always shows a closed window.
- **A one-line "no sessions in the baseline" message** replaces the tables when the baseline is empty (first weeks after install).

**Claims falsified:** none.
