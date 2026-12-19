# SL-004 — Optional answer timeout policy

Milestone: Measured next steps · State: built · Depends on: — · Closes: GAP-004, GAP-003

> Ephemeral build evidence. Delete this file when the slice ships; promote durable decisions to a MADR ADR or standalone code comment first.
> Write to be grepped: no hard-wrapped paragraphs, one fact per table row, file paths verified on disk (`test -e`), and tag every closed gap with its `GAP-NNN`.

## Outcome

A repository can set `answers.on_timeout: wait` in `autopilot.yaml` so an unanswered question (`needs_answer`) keeps waiting past the 60-minute `defaultAfterMs` deadline (still journaling `needs_answer_overdue` once at 10 minutes) instead of taking its `(Recommended)` or first option, while replies (`needs_reply`) keep their default timeout and omitting the key changes nothing.

## Demo

1. Cold start: in a throwaway git repo with `autopilot.yaml` omitting `answers`, run `autopilot validate` and confirm `answers: on_timeout default`.
2. Exercise default behavior: run `Mailbox.askQuestions` and `Mailbox.askReply` with a fake clock past `defaultAfterMs` and confirm `needs_answer_overdue` and `answer_defaulted` / `reply_defaulted` fire as before.
3. Exercise `answers.on_timeout: wait`: set `answers: { on_timeout: wait }` in `autopilot.yaml`, confirm `autopilot validate` reports `answers: on_timeout wait`, run `autopilot run` with the fake agent asking a question and answer it via `autopilot answer`, and confirm with a fake clock past `defaultAfterMs` that `needs_answer_overdue` fires once while `answer_defaulted` does not fire and `askReply` still emits `reply_defaulted`.
4. Verify schema/error handling: confirm `autopilot schema --json` matches `schema/autopilot.v1.schema.json`, `renderResolvedWorkflowYaml` round-trips `answers.on_timeout: wait`, and an invalid value produces a path-qualified error (`workflow_invalid`).

## Who else implements this

`research_repos/` is not present in this worktree; rows below summarize the already-verified entries from `docs/research/feature-census.md`.

| Repo | Has it | Entry points | Approach in one line |
| --- | --- | --- | --- |
| `kestra` | FULL | `docs/research/feature-census.md` (`Pause.java`, `enum Behavior`) | Pause ends after a duration with an explicit behavior enum (RESUME, WARN, FAIL, CANCEL) |
| `fabro` | FULL | `docs/research/feature-census.md` (`interviews.mdx`) | Each question carries `default` and `timeout_seconds` |
| `orca` | ABSENT | `docs/research/feature-census.md` | Only a person resolves an approval gate; no configurable wait/default policy |
| `board` | ABSENT | `docs/research/feature-census.md` | Message board log without timeout defaults |
| `openbot` | ABSENT | `docs/research/feature-census.md` | Front-door routing only |
| `t3code` | ABSENT | `docs/research/feature-census.md` | MCP App host only |
| `alchemy` | ABSENT | `docs/research/feature-census.md` | Delegation checks only |

## Implementation inventory

`research_repos/` is not checked out in this worktree, so no local `research_repos/` paths exist to list. Durable references are recorded in `docs/research/feature-census.md`.

| Concern | Files |
| --- | --- |
| Data model / schema | `docs/research/feature-census.md` |
| API / ports | — |
| Client / state | — |
| UI / CLI entry point | — |
| Empty / error / loading states | — |
| Accessibility and edge cases | — |

## Trade-offs and what we adopt

| Axis | Options | Trade-off | Our choice, and why |
| --- | --- | --- | --- |
| YAML key placement | `answers.on_timeout` vs `session.unanswered_question` vs flat `on_unanswered` | `session:` holds host/device guards; a flat key diverges from other sections | `answers.on_timeout` (`default` \| `wait`): matches `limits:`, `finish:`, `session:`, and merges per-key in `extends:` |
| Policy reload timing | Startup-only vs per-iteration callback | Reading once forces a restart to change policy | Per-iteration callback `() => context?.workflow.answers.onTimeout ?? "default"`, matching every key except `run_dir` |
| Reply timeout scope | Apply policy to both asks vs questions only | GAP-004 measured 3 defaulted replies that were commit/clean reminders, vs 3 defaulted answers that shipped unreviewed decisions | Questions (`askQuestions`) only; replies (`askReply`) keep their default |

## Gap analysis

| Concern | Ours today (file) | Target (file/spec) | Gap |
| --- | --- | --- | --- |
| Answer timeout gate | `src/mailbox.ts` (`awaitAnswer` always returns `null` at `defaultAfterMs`) | `AnswerTimeoutPolicy = "default" \| "wait"`, checked in `awaitAnswer` for `askQuestions` only (`GAP-004`, `GAP-003`) | complete |
| Workflow config & defaults | `src/workflow.ts`, `src/workflow-defaults.ts` | Optional `answers.on_timeout` defaulting to `"default"`, per-key `extends:` merge | complete |
| Schema & CLI inspection | `src/workflow-schema.ts`, `schema/autopilot.v1.schema.json`, `src/workflow-commands.ts`, `src/starter-workflow.ts` | Schema, resolved YAML round-trip, `autopilot validate` summary, starter template | complete |
| Loop wiring | `src/run.ts` (`loopContextOf`) | Pass dynamic policy callback into `Mailbox` so edits reload each iteration | complete |
| Silence watcher while waiting | `src/handlers.ts`, `src/iteration.ts` (`ledger.enterQuestion()` / `leaveQuestion()`) | Already suspends `possibly_hung` and `hung_cancelled` while awaiting an answer | complete |

## Deviations

- Did not add `fail` or `pause` timeout behaviors or per-question `timeout_seconds`: no measurement justifies them yet (`docs/backlog.md`).
- Left `reply_defaulted`'s stale registry text ("after ten minutes") untouched to keep this slice scoped.

## Open decisions

None.

## Surface

| Layer | Files |
| --- | --- |
| domain | `src/mailbox.ts` |
| api / ports | `src/workflow-defaults.ts`, `src/workflow.ts`, `src/event-registry.ts` |
| adapter / client | `src/run.ts` |
| ui / cli | `src/workflow-schema.ts`, `schema/autopilot.v1.schema.json`, `src/workflow-commands.ts`, `src/starter-workflow.ts` |
| tests | `src/mailbox.test.ts`, `src/workflow.test.ts`, `src/workflow-schema.test.ts`, `src/validate.test.ts`, `src/integration.test.ts` |

## Tasks

- [x] T1 — Add `AnswerTimeoutPolicy` to `src/mailbox.ts` with failing-then-passing tests in `src/mailbox.test.ts` (wait past `defaultAfterMs`, overdue once, no `answer_defaulted`, replies still default, dynamic callback flip). After this task: `Mailbox` supports `"wait"` for questions while replies keep defaulting.
- [x] T2 — Add `answers.on_timeout` to `src/workflow-defaults.ts`, `src/workflow.ts`, `src/run.ts`, `src/workflow-schema.ts`, `schema/autopilot.v1.schema.json`, `src/workflow-commands.ts`, `src/starter-workflow.ts`, and `src/event-registry.ts`, with tests in `src/workflow.test.ts`, `src/workflow-schema.test.ts`, and `src/validate.test.ts`. After this task: `autopilot validate`, `autopilot schema`, `extends:` merge, and per-iteration reload all handle `answers.on_timeout`.
- [x] T3 — Add end-to-end integration tests in `src/integration.test.ts`, update `docs/workflow.md`, `docs/rationale.md`, and `docs/architecture.md`, run all gates and cold-start demo, promote/clean up on ship, and commit. After this task: SL-004 is verified and shipped.

## Out of scope

- An `orchestrator_absent` event (deferred in `docs/backlog.md` pending re-measurement after SL-004).
- Additional timeout behaviors (`fail`, `cancel`, `pause`) or configurable per-question timeout durations.
- Changing `askReply` timeout behavior.
