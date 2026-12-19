# SL-009 — Count limit waits only when the loop waited

Milestone: Measured next steps · State: built · Depends on: — · Closes: GAP-008

> Ephemeral build evidence. Delete this file when the slice ships; promote durable decisions to a MADR ADR or standalone code comment first.
> Write to be grepped: no hard-wrapped paragraphs, one fact per table row, file paths verified on disk (`test -e`), and tag every closed gap with its `GAP-NNN`.

## Outcome

`autopilot report` counts a `rate_limited` event as a limit wait (and as `idle, rate-limit sleep` in `where the time goes`) only when the loop waited; a `rate_limited` answered by `model_switched` is printed as `switched past a limit: N` with zero planned or slept minutes.

## Demo

1. Cold start: in a scratch git repo under `$AUTOPILOT_SCRATCH/sl009-demo/switched/`, seed `.run/events.jsonl` with two `rate_limited` events (`wakeAt` +45 min) each followed 11 ms later by `model_switched` (`why: "limit"`) and `turn_started` (or a read-only copy of the 2026-12-19 OpenCode Go cap journal when present on the host).
2. Run `node --experimental-transform-types src/cli.ts report --repo "$AUTOPILOT_SCRATCH/sl009-demo/switched"` (and with `--json`).
3. Confirm text prints `limit waits: 0, planned 0 min, slept 0 min, ended early by the probe 0` and `switched past a limit: 2`, and JSON contains `"limitWaits": []` and `"limitSwitches": 2`.
4. In `$AUTOPILOT_SCRATCH/sl009-demo/waited/`, seed `.run/events.jsonl` with a real limit wait (with `limit_cleared`) and run `report`: confirm output prints the same `limit waits: ...` line as today and omits `switched past a limit`.

## Who else implements this

`research_repos/` is not checked out in this worktree; rows summarize the existing `docs/research/feature-census.md` entries. None of the reference repos implement autopilot's journal limit-wait report.

| Repo | Has it | Entry points | Approach in one line |
| --- | --- | --- | --- |
| `fabro` | ABSENT | `docs/research/feature-census.md` | No limit-wait vs. model-switch report |
| `orca` | ABSENT | `docs/research/feature-census.md` | Orchestration heartbeats only |
| `board` | ABSENT | `docs/research/feature-census.md` | Message log frontend only |
| `openbot` | ABSENT | `docs/research/feature-census.md` | Front-door routing only |
| `kestra` | ABSENT | `docs/research/feature-census.md` | Pause timeouts only |
| `t3code` | ABSENT | `docs/research/feature-census.md` | MCP App host only |
| `alchemy` | ABSENT | `docs/research/feature-census.md` | Delegation checks only |

## Implementation inventory

`research_repos/` is absent in this worktree. The closest existing implementation in this repository is `scripts/evidence/agent_usage.py` (`limits_answered_by_switch`).

| Concern | Files |
| --- | --- |
| Data model / schema | `src/report.ts`, `src/report-iterations.ts` |
| API / ports | `src/report-iterations.ts` |
| Client / state | `src/report-time.ts` |
| UI / CLI entry point | `src/report.ts`, `src/ctl.ts` |
| Empty / error / loading states | `src/ctl.ts` |
| Accessibility and edge cases | `src/report-iterations.ts` |

## Trade-offs and what we adopt

| Axis | Options | Trade-off | Our choice, and why |
| --- | --- | --- | --- |
| Switch detection rule | 1 s wall-clock window vs. structural boundary scan | A 1 s cutoff can misclassify a slow fsync or `on: rate_limited` hook as a full wait; a boundary scan models `consultChain` vs. `waitForLimit` directly | Structural scan (`isSwitchedLimit` in `src/report-iterations.ts`): skips telemetry and stops at `limit_cleared`, `turn_started`, `iteration_started`, `loop_started`, or any `ITERATION_OUTCOME`; treats `model_switched` with `why !== "limit_lifted"` as a switch |
| Text output when switches occur | Always print switches vs. print second line only when `> 0` | Always printing changes output for journals with no switches | Keep `limit waits: ...` unchanged and append `switched past a limit: N` only when `N > 0`, so wait-only journals print identically to today |
| JSON representation | `limitSwitches: number` vs. `LimitSwitch[]` | An array adds unrequested timestamp fields | `limitSwitches: number`: minimal and directly matches the report summary |
| Time split consistency | Leave `timeSplitOf` untouched vs. reuse `isSwitchedLimit` | Leaving it untouched can classify a gap holding a switch-answered `rate_limited` as `idle, rate-limit sleep` | Reuse `isSwitchedLimit` in `src/report-time.ts` so both sections agree |

## Gap analysis

| Concern | Ours today (file) | Target (file/spec) | Gap |
| --- | --- | --- | --- |
| Limit wait counting | `src/report-iterations.ts` (`limitWaitsOf` counts every `rate_limited`) | Skip switch-answered `rate_limited` via `isSwitchedLimit`; count them via `limitSwitchesOf` (`GAP-008`) | partial |
| Time split attribution | `src/report-time.ts` (`MarkCollector` marks every `rate_limited` as `limit`) | Exclude `rate_limited` where `isSwitchedLimit` is true (`GAP-008`) | partial |
| Report text and JSON | `src/report.ts` (`Report`, `buildReport`, `limitLines`), `src/ctl.ts` | Add `limitSwitches: number` and print `switched past a limit: N` when `N > 0` (`GAP-008`) | absent |
| Unit tests | `src/report.test.ts`, `src/report-time.test.ts` | Cover OpenCode Go switch sequence, telemetry in between, `limit_lifted` after wait, mixed journal, trailing `rate_limited`, omitted `why`, and `timeSplitOf` background gap (`GAP-008`) | absent |

## Deviations

- Did not reclassify `rate_limited` followed by `iteration_yielded` (e.g., chain yield or `on: rate_limited` yield): `GAP-008` and `SL-009` only measure and specify `rate_limited` followed by `model_switched`.
- Used a structural boundary scan instead of `scripts/evidence/agent_usage.py`'s 1 s cutoff so slow host I/O or hooks between `rate_limited` and `model_switched` cannot fabricate wait minutes.

## Open decisions

None.

## Surface

| Layer | Files |
| --- | --- |
| domain | `src/report-iterations.ts`, `src/report-time.ts` |
| api / ports | `src/report.ts` |
| adapter / client | — |
| ui / cli | `src/ctl.ts` |
| tests | `src/report.test.ts`, `src/report-time.test.ts` |

## Tasks

One TDD unit and one Conventional Commit per task. Every task ends with `After this task:` naming what a person or agent can observe.

- [x] T1 — Write and verify this PRD (`ekit drift . --scope prd`). After this task: `docs/slices/SL-009-limit-switches-in-report.md` passes PRD drift validation.
- [x] T2 — Add failing tests for switch-answered `rate_limited` in `src/report.test.ts` and `src/report-time.test.ts`, then implement `isSwitchedLimit`, `limitSwitchesOf`, `limitWaitsOf`, `MarkCollector` filtering, `Report.limitSwitches`, `limitLines`, and `src/ctl.ts` empty-window JSON. After this task: `npm test` and `npm run typecheck` pass, and `autopilot report` prints switches past a limit instead of fake waits.
- [x] T3 — Update `docs/rationale.md` and `docs/ORCHESTRATOR.md`, run the fleet-safe cold-start demo in `$AUTOPILOT_SCRATCH/sl009-demo/`, run all gates, commit, and ship (`GAP-008` closed, `SL-009` shipped, `← next` moved to `SL-007`, PRD deleted). After this task: the cold-start demo and all gates exit 0 and `docs/backlog.md` points `← next` to `SL-007`.

## Out of scope

- `rate_limited` followed by `iteration_yielded` (not measured in `GAP-008`).
- Per-model or per-account token/turn reporting (`GAP-009`, deferred in `docs/backlog.md` under "Needs evidence before any work").
