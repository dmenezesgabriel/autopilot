# SL-011 — Relative `+event` / `-event` modifiers in `autopilot.yaml` `wake:`

Milestone: Measured next steps · State: built · Depends on: — · Closes: —

> Ephemeral build evidence. Delete this file when the slice ships; promote durable decisions to a MADR ADR or standalone code comment first.
> Write to be grepped: no hard-wrapped paragraphs, one fact per table row, file paths verified on disk (`test -e`), and tag every closed gap with its `GAP-NNN`.

## Outcome

A repository can declare `wake: [+iteration_done]` or `wake: [-needs_answer_overdue]` in `autopilot.yaml` (and compose modifiers cleanly across `extends:` bases) without hand-listing all 24 default wake events, while `--types` remains a per-call override sharing the same validator and resolver.

## Demo

A numbered cold-start script run against the real app (or exact executable exit gate). The slice is not `shipped` until this has been run.

1. Cold start: create a temporary repository under `.autopilot-run/scratch` with `autopilot.yaml` containing `version: 1` and `wake: [+iteration_done]`.
2. Exercise the capability end to end: run `npm run autopilot -- validate --repo <tmp>` and `npm run autopilot -- validate --repo <tmp> --resolved` and confirm all 25 events appear (24 default escalations plus `iteration_done`).
3. Verify `autopilot wait` without `--types`: append `iteration_done` and `needs_answer` to `<tmp>/.autopilot-run/events.jsonl` and confirm consecutive `autopilot wait` calls deliver both; run `npm run autopilot -- schema` and confirm modifier syntax is documented; verify `schema/autopilot.v1.schema.json` matches `buildWorkflowJsonSchema()`.

## Who else implements this

No external reference repo was re-examined for this slice; the modifier syntax already exists in this repository's `--types` flag (`src/workflow-commands.ts`), and `docs/research/feature-census.md` records no wake-modifier concept in the seven reference repositories.

| Repo | Has it | Entry points | Approach in one line |
| --- | --- | --- | --- |
| `autopilot` (this repo, `--types`) | PARTIAL | `src/workflow-commands.ts` | `+event`/`-event` modifiers exist only on CLI `--types`, not on `autopilot.yaml` `wake:` |

## Implementation inventory

Existing in-repo files reused or modified:

| Concern | Files |
| --- | --- |
| Data model / schema | `src/event-registry.ts`, `src/workflow-schema.ts`, `schema/autopilot.v1.schema.json` |
| Workflow parser & composition | `src/workflow.ts` |
| CLI entry point | `src/workflow-commands.ts`, `src/starter-workflow.ts` |
| Docs | `docs/workflow.md`, `docs/ORCHESTRATOR.md`, `docs/rationale.md` |
| Tests | `src/workflow.test.ts`, `src/validate.test.ts`, `src/wait.test.ts`, `src/watch.test.ts`, `src/workflow-schema.test.ts`, `src/starter-workflow.test.ts` |

## Trade-offs and what we adopt

| Axis | Options | Trade-off | Our choice, and why |
| --- | --- | --- | --- |
| Where shared validator lives | (a) `src/event-registry.ts`, (b) `src/workflow.ts`, (c) new file | (b) risks coupling CLI to workflow internals; (c) adds a tiny shallow file | (a) co-locates `parseWakeEntries`/`applyWakeSpec`/`resolveWakeEvents` with `EVENTS`, `EVENT_NAMES`, `isEventName`, and `defaultWakeEvents()` |
| How `extends:` merges `wake:` | (a) resolve every file eagerly against defaults, (b) keep unresolved modifier list when base omits `wake:` | (a) breaks multi-base `extends: [base-a, base-b]` when `base-b` is a modifier mixin | (b) `mergeWake` keeps canonical modifiers when no base set `wake:`, applies onto concrete base when present, and replaces completely on bare lists (including `[]`) |
| JSON Schema representation | (a) regex pattern, (b) `oneOf` with explicit `EVENT_NAMES` and `WAKE_MODIFIER_NAMES` enums | (a) loses editor autocomplete for event names; (b) adds 126 enum strings (~3 KB) | (b) exact Draft 2020-12 autocomplete and validation with `minItems: 1` on modifier array so `[]` matches uniquely and mixed lists fail |
| Unknown-event error wording | (a) keep divergent `workflow.ts` vs `--types` messages, (b) unify on `--types` format listing all unknown events | (b) updates one test regex in `src/workflow.test.ts` | (b) one validator, one error format naming every offending event and pointing to `autopilot events` |

## Gap analysis

| Concern | Ours today (file) | Target (file/spec) | Gap |
| --- | --- | --- | --- |
| Shared wake resolver | `parseWatchTypes` duplicated only in `src/workflow-commands.ts`; `wakeEvents` in `src/workflow.ts` accepts bare names only | `parseWakeEntries` / `applyWakeSpec` / `resolveWakeEvents` in `src/event-registry.ts` | complete |
| `extends:` composition for `wake:` | `mergeWorkflowObjects` in `src/workflow.ts` overwrites `base.wake` with `child.wake` | `mergeWake` composes modifiers onto resolved base or multi-base mixins; bare lists replace | complete |
| JSON Schema & `autopilot schema` | `src/workflow-schema.ts` and `schema/autopilot.v1.schema.json` allow bare `EventName` only | `oneOf` supporting bare or `+event`/`-event` modifier strings/arrays (no mixing) | complete |
| Docs & rationale | `docs/workflow.md`, `docs/ORCHESTRATOR.md`, `docs/rationale.md` document modifiers only on `--types` | Document `wake:` modifiers, `extends:` composition, `--types` override, and journal measurement | complete |

## Deviations

- `src/guide.ts` is left untouched because it already renders the resolved `workflow.wake` list and the backlog scope targets JSON Schema, `autopilot schema`, `autopilot validate --resolved`, `docs/workflow.md`, `docs/ORCHESTRATOR.md`, and `docs/rationale.md`.

## Open decisions

None.

## Surface

| Layer | Files |
| --- | --- |
| domain | `src/event-registry.ts` |
| parser / composition | `src/workflow.ts` |
| cli / schema | `src/workflow-commands.ts`, `src/workflow-schema.ts`, `schema/autopilot.v1.schema.json`, `src/starter-workflow.ts` |
| docs | `docs/workflow.md`, `docs/ORCHESTRATOR.md`, `docs/rationale.md` |
| tests | `src/workflow.test.ts`, `src/validate.test.ts`, `src/wait.test.ts`, `src/workflow-schema.test.ts` |

## Tasks

One TDD unit and one Conventional Commit per task. Every task ends with `After this task:` naming what a person or agent can observe.

- [x] T1 — Add `WakeModifier`, `WakeSpec`, `parseWakeEntries`, `applyWakeSpec`, and `resolveWakeEvents` in `src/event-registry.ts`, adopt them in `src/workflow.ts` (`wakeEvents` + `mergeWake` for `extends:`) and `src/workflow-commands.ts` (replacing `parseWatchTypes`), with TDD tests in `src/workflow.test.ts`, `src/validate.test.ts`, and `src/wait.test.ts`. After this task: `wake: [+iteration_done]` resolves to 25 events in `parseWorkflow`, `loadWorkflow` (`extends:`), `validate`, and `wait` without `--types`.
- [x] T2 — Update `src/workflow-schema.ts`, regenerate `schema/autopilot.v1.schema.json`, update `src/starter-workflow.ts`, and extend `src/workflow-schema.test.ts`. After this task: `autopilot schema` and JSON Schema accept bare or modifier `wake:` forms and reject mixed arrays.
- [x] T3 — Update `docs/workflow.md`, `docs/ORCHESTRATOR.md`, and `docs/rationale.md` with the SL-011 behavior and real-journal measurement, run full gates and cold-start demo, then ship (delete this PRD and mark `SL-011` `shipped` in `docs/backlog.md`). After this task: SL-011 is shipped and verified end to end.

## Out of scope

- Changing `defaultWakeEvents()` membership or adding/removing event types.
- Removing or changing `--types` per-call override semantics.
- Changing `src/guide.ts` wording beyond what it already renders from `workflow.wake`.
