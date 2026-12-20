# SL-010 — Per-model usage accounting in `autopilot report`

Milestone: Measured next steps · State: open · Depends on: SL-009 · Closes: GAP-009

> Ephemeral build evidence. Delete this file when the slice ships; promote durable decisions to a MADR ADR or standalone code comment first.
> Write to be grepped: no hard-wrapped paragraphs, one fact per table row, file paths verified on disk (`test -e`), and tag every closed gap with its `GAP-NNN`.

## Outcome

A user running `autopilot report` (plain text or `--json`) sees token, prompt, turn-time, and skill usage per `(harness, model)` — with Devin read from deduplicated per-call frames, cached reads kept distinct from fresh input, and post-switch turns attributed to the active model — matching `scripts/evidence/agent_usage.py` on the same repository.

## Demo

A numbered cold-start script run against the real CLI in `$AUTOPILOT_SCRATCH`. The slice is not `shipped` until this has been run.

1. Cold start: create a scratch repository under `$AUTOPILOT_SCRATCH` with a git commit, an `autopilot.yaml`, and a run directory containing `events.jsonl` (one opencode iteration with `model_switched`, one Devin iteration, one Claude iteration with cost), an opencode transcript (mid-session `session/set_config_option` model switch, cached reads, delayed `rawInput.id` skill call, zero `cost.amount`), and a Devin transcript (duplicate `usage_update` frames with `cognition.ai/cachedReadTokens`, a smaller prompt `result.usage`, and a `rawInput.skill` call).
2. Run `node --experimental-transform-types --no-warnings src/cli.ts report --repo <scratch-repo>` and `... report --json --repo <scratch-repo>`.
3. Run `python3 -I scripts/evidence/agent_usage.py <scratch-repo> --since 2026-01-01`.
4. Verify every `(harness, model)` matches for `prompts`, `promptsWithUsage`, `turnMs`, `outputTokens`, `cachedReadTokens`, `cachedWriteTokens`, `thoughtTokens`, and `freshInputTokens` (`inputTokens - cachedReadTokens` for Devin; `inputTokens` for opencode/Claude), plus `sessionsWithSkill`, skill counts, and `claudeCostUsd`.

## Who else implements this

| Repo | Has it | Entry points | Approach in one line |
| --- | --- | --- | --- |
| `scripts/evidence/agent_usage.py` | FULL | `scripts/evidence/agent_usage.py` | Reference Python script computing per-`(harness, model)` tokens, prompts, turn ms, skills, and Claude cost from ACP transcripts |
| `src/report.ts` | PARTIAL | `src/report.ts`, `src/transcript-stats.ts` | Joins journal to transcripts by `sessionId`, but only reports per-`(agent, outcome)` cost/call counts and compactions |

## Implementation inventory

| Concern | Files |
| --- | --- |
| Data model / schema | `src/transcript-stats.ts`, `src/report-usage.ts` |
| Transcript folding & cache | `src/transcript-stats.ts` |
| Aggregation & formatting | `src/report-usage.ts` |
| Report & CLI entry point | `src/report.ts`, `src/ctl.ts` |
| Empty / error / loading states | `src/ctl.ts`, `src/report-usage.ts` |
| Reference parity | `scripts/evidence/agent_usage.py` |

## Trade-offs and what we adopt

| Axis | Options | Trade-off | Our choice, and why |
| --- | --- | --- | --- |
| Fresh input naming | `inputTokens` vs `freshInputTokens` | Devin's raw `inputTokens` includes cached reads while opencode/Claude exclude them; reusing `inputTokens` invites silent confusion | `freshInputTokens` (Devin: `max(0, rawInput - cachedRead)`; opencode/Claude: `inputTokens`) with `cachedReadTokens` kept distinct |
| Devin prompt `result.usage` ordering | Immediate check vs deferred merge | If `initialize`/`agentInfo` is missing from a truncated Devin transcript, a prompt result arriving before a `usage_update` could be miscounted | Defer merging prompt `result.usage` tokens until end of `readTranscript` when `agent !== "devin"` |
| Claude cost attribution | Per-model guess vs session total | Claude reports a running session total (`cost.amount`), not per-model cost across switches | Report `claudeCostUsd` at `UsageSummary` level, matching `scripts/evidence/agent_usage.py` |
| Skills attribution | Session-only vs per-model | `agent_usage.py` keys `top_skills` by `harness|skill_name` | Track `skills` per `(harness, model)` at call time and also aggregate `topSkills` (top 10) and `sessionsWithSkill` |
| Empty usage section in plain text | Print placeholder vs omit | Printing a line changes output for journals with no transcripts | Omit in plain text when `byModel.length === 0`; always include `usage` in `--json` |

## Gap analysis

| Concern | Ours today (file) | Target (file/spec) | Gap |
| --- | --- | --- | --- |
| Harness detection | `src/transcript-stats.ts` (`"claude" \| "devin" \| null`, overwritten by any `cost.amount`) | Map `initialize.result.agentInfo.name`, guard `cost > 0`, never overwrite authoritative `agentInfo` | partial |
| Per-model token/prompt/turn/skill folding | `src/transcript-stats.ts` (cost/calls/compactions only) | `byModel` with `prompts`, `promptsWithUsage`, `turnMs`, `tokens`, `skills`; Devin per-call frames minus cached reads; `CACHE_VERSION = 2` | absent |
| Per-model usage aggregation & formatting | `src/report.ts` (groups by `agent/outcome` only) | `src/report-usage.ts` (`usageOf`, `usageLines`) wired into `buildReport`, `formatReport`, and `ctl.ts` | absent |
| Docs & rationale | `docs/rationale.md` | Cite GAP-009 measurement (`2,946` prompts, `2,643` with tokens, `46` switches, `267` limits, Devin `147k` vs `34.6M` input) | absent |

## Deviations

- `freshInputTokens` is used instead of raw `inputTokens` so cached reads are never silently folded into fresh input across harnesses.
- `autopilot report --by model` and `--by row` stay unchanged because they operate on `events.jsonl` alone without requiring git commits or transcripts.
- Cross-repository fleet summing (multiple loops sharing one account) is out of scope for single-repo `autopilot report`.

## Open decisions

None.

## Surface

| Layer | Files |
| --- | --- |
| domain | `src/transcript-stats.ts`, `src/report-usage.ts` |
| api / ports | `src/report.ts` |
| adapter / client | `src/ctl.ts` |
| ui / cli | `src/report-usage.ts`, `src/report.ts` |
| tests | `src/transcript-stats.test.ts`, `src/report.test.ts`, `src/report-time.test.ts` |

## Tasks

One TDD unit and one Conventional Commit per task. Every task ends with `After this task:` naming what a person or agent can observe.

- [x] T1 — Write and verify `docs/slices/SL-010-per-model-usage-in-report.md` with `ekit drift . --scope prd`. After this task: the slice PRD passes drift validation with zero errors.
- [x] T2 — Extend `src/transcript-stats.ts` with `TokenCounts`, `TranscriptModelUsage`, `agentInfo.name` mapping, active-model tracking, deferred prompt token merge, Devin per-call fresh/cached split, skill tracking, and `CACHE_VERSION = 2` (TDD via `src/transcript-stats.test.ts`). After this task: `readTranscript` and `readTranscripts` return accurate per-model usage and rebuild stale v1 caches.
- [x] T3 — Add `src/report-usage.ts` (`usageOf`, `usageLines`) and wire into `src/report.ts` and `src/ctl.ts` (TDD via `src/report.test.ts` and `src/report-time.test.ts`). After this task: `autopilot report` (plain text and `--json`) prints per-model token, prompt, turn-time, skill, and Claude session cost summaries.
- [x] T4 — Update `docs/rationale.md` and `docs/ORCHESTRATOR.md`, run the cold-start parity demo against `scripts/evidence/agent_usage.py`, and run all quality gates (`npm run typecheck`, `npm test`, `ekit drift . --min-severity error`). After this task: SL-010 is `built` with measured parity evidence.

## Out of scope

- Fleet-wide cross-repository account summing (would live in a separate cross-repo command or `autopilot ps` extension if needed).
- Changes to `autopilot report --by model` or `--by row`.
- Modifying `scripts/evidence/agent_usage.py`.
