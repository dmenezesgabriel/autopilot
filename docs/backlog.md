# Backlog

The ledger of what to build, edited in place and never appended to. The first row marked `open ← next` is the next slice, so autopilot can drive its own backlog. Each row is one capability that crosses the layers and ends in a demo; a row that is only a layer is cut wrongly.

| Need                                | Read                                                                                    |
| ----------------------------------- | --------------------------------------------------------------------------------------- |
| What to work on next                | this file, the first open row marked next in the State column                           |
| Why the system is shaped this way   | [`adr/`](adr/) and [`rationale.md`](rationale.md)                                       |
| What a workflow file can say        | [`workflow.md`](workflow.md)                                                            |
| How the system is built, and the gates | [`architecture.md`](architecture.md) (§10 gates)                                      |
| Measured gaps a slice closes        | [`research/gaps.md`](research/gaps.md), every `GAP-NNN`, with the commands that measure it |
| Who else implements a capability    | [`research/feature-census.md`](research/feature-census.md)                              |
| How to start a slice                | copy [`slices/_TEMPLATE.md`](slices/_TEMPLATE.md) to `slices/SL-NNN-<name>.md` when picked up; delete it on ship |

Ids: `ADR-NNNN` decision, `SL-NNN` slice, `GAP-NNN` measured gap. A row's evidence is what justifies building it; a row with none says so and waits for an experiment.

## Measured next steps

| Slice  | Capability | Evidence | State |
| ------ | ---------- | -------- | ----- |
| SL-004 | An optional answer policy: a workflow may say that an unanswered question waits instead of taking its Recommended (else first) option after the fixed hour (`defaultAfterMs`, `src/mailbox.ts`); replies keep their default. Without the key nothing changes. Demo: with the policy set, a question left unanswered past the hour is still waiting and journaled overdue; without it, it defaults as today | [GAP-004](research/gaps.md): since orchestrator threads existed (2026-12-03), 6 asks defaulted. The 3 replies were reminders to commit or clean the tree. The 3 answers were decisions, and each default shipped: a visual approval taken as "Approve (Recommended)" before the slice's ship commit (an orchestrator ran during that wait), and two gate-scope choices taken while none ran, shipped as a "maintainer sign-off" ([GAP-003](research/gaps.md)). Reference: kestra `Pause` timeout `Behavior` (RESUME, WARN, FAIL, CANCEL) and fabro's per-question `default` + `timeout_seconds` ([census](research/feature-census.md)) | shipped |
| SL-009 | `autopilot report` counts a limit wait only when the loop waited: a `rate_limited` that a `model_switched` follows is printed as a switch past the limit, not as planned or slept minutes. Demo: on the journal of the loop that hit the OpenCode Go cap on 2026-12-19, `report` prints no limit wait and two switches past a limit; a journal whose loop slept out a limit prints the same wait as today | [GAP-008](research/gaps.md): that report printed "limit waits: 2, planned 90 min, slept 90 min" while the next turn began 11 ms after each switch; across five journals 45 of 267 `rate_limited` were answered by a switch within a second, and each counts as a full wait | shipped |
| SL-010 | `autopilot report` also summarizes token, prompt, turn-time, and skill usage per model (not only per harness), reading Devin from per-call frames so input is never undercounted, keeping cached reads distinct from fresh input, and attributing post-switch turns to the active model (both plain text and `--json`). Demo: on a journal with model switches and Devin + opencode transcripts, `autopilot report` prints a per-model usage breakdown matching `scripts/evidence/agent_usage.py` on the same repo | [GAP-009](research/gaps.md): across 5 loops (`2026-11-01..12-19`, 2,946 prompts, 2,643 with tokens, 46 switches, 267 limits), `report` groups only by harness (merging fallback models into primary), prints USD for Claude only, and reading Devin's prompt `usage` instead of per-call frames undercounts by 50–250× (`147k` vs `34.6M` input) | **open ← next** |

## Fleet visibility

Exit demo: with five loops on one host, one `autopilot ps` answers what shipped today, what runs and what is next for every loop without an orchestrator turn. Nothing here adds a command or a workflow key.

| Slice  | Capability | Evidence | State |
| ------ | ---------- | -------- | ----- |
| SL-007 | `autopilot ps` also names, per loop, what its iterations committed since local midnight (subject lines) and the next open backlog rows by id and title (how many is the PRD's call). No new command, key or view. Demo: on five loops, one `ps` answers the three-part question below; the rows it lists match each backlog's next marker and the order of its open rows | [GAP-001](research/gaps.md): 10 of 23 status messages are one question, what shipped today, what runs now, what comes next, 4 times sent at once to two or three threads; `ps` already answers the middle part and the person runs it (16 times). Answering costs little (0.6% of orchestrator input tokens): the gain is the person's wait and repetition, not tokens. Reference: board `SPEC.md` (the CLI is a first-class frontend over one log) ([census](research/feature-census.md)) | shipped |

## Before the repository is published

| Slice  | Capability                                                                                                                                                              | Evidence                                                                                                                                        | State |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| SL-006 | The rest of a public repository's standard set: CONTRIBUTING, CODE_OF_CONDUCT, CHANGELOG, issue and pull-request templates, CI on every push, dependency updates, a security scan, a supply-chain scorecard, a release workflow with provenance | The maintainer's newest public repository ships every one of these; this repository ships LICENSE, NOTICE and SECURITY only. Each needs the repository's real URL, which does not exist yet | shipped |

## Needs evidence before any work

| Idea                                                                                  | Why it waits                                                                                                                     |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Stages inside an iteration, each on its own harness and model (plan on one, implement on another) | No measurement of quality or cost per stage exists. The plan phase is 3% of an iteration for one harness and 21% for the other, which is a reason to measure, not to build |
| Parallel work within one repository                                                   | Queue wait already reached half an hour per hour of job time with three loops; more parallelism on one host would add to it       |
| A loop-managed judge proposing answers (shadow mode) | Answering is not where orchestrator cost goes: wakes after a question acted 191 of 195 times, answers came a median 20–35 s after the question in each loop, and a judge adds a model session per question. Orchestrators overrode the Recommended option on 35 of 76 questions, so a judge would need to reason, not default |
| Device resources that hold only the rows needing a device | One loop lost 21.2 h to hand-set device pauses ([GAP-006](research/gaps.md)), but how many rows held then needed no device is unmeasured; none of seven reference repos has the concept |
| Ship review before finish | Config, not code: run the existing review command as a `finish.checks` entry on one loop for a week and compare with [GAP-005](research/gaps.md). The review script that three loops run is versioned in no repository and reads only `docs/backlog.md`, so two loops cannot run it |
| Retiring standing rules by source and date | One loop's own workflow adds 26 rules (21 KB) to every session's opening prompt, on top of its base workflow's; no measurement of what a rule costs or catches exists yet |
| The toolchain of the maintainer's other backend (Vitest, ESLint, Prettier, knip, dependency-cruiser, jscpd), with the tests converted ([ADR-0002](adr/0002-adopt-effect-and-its-module-shape-incrementally.md) §7) | By subject, all 30 `fix:` commits in this repository fix behaviour (process lifetimes, atomic files, lost harness events), none a kind of defect a linter, formatter, dead-code or duplication check reports. `strict`, `noUnusedLocals` and `noUnusedParameters` are on, and `src/` has no `any` type. Measure first: a defect one of these tools would have caught |
| A tracer bullet on Effect through the limit wait ([ADR-0002](adr/0002-adopt-effect-and-its-module-shape-incrementally.md) §2) | `effect` is not a dependency 32 days after the ADR. No fix has yet been traced to resource handling Effect's scopes would own: trace the 30 `fix:` commits to their causes first |
| `autopilot preflight`: start the harness and check the workflow's model, effort and command before an iteration | 16 loop halts in five journals (2026-11-01..12-15): 8 cancelled, 3 background work past its ceiling, 2 weekly limits, 1 error, 1 stopped by an orchestrator, and 1 missing harness binary, which `autopilot doctor` already reports. None named an unoffered model |
| How much of a plan a loop uses before its cap | Only Claude reports use (`utilization`, from its 90% warning on). OpenCode Go reported only the cap itself on 2026-12-19, and no data names when its month began, so tokens per month cannot be computed yet: measure the tokens between two cap hits, or between a reset the loop observes and the next cap |
| `orchestrator_absent`: journal when a question goes overdue while no `wait` or `watch` listens | Of 8 absences of 2.5–82.7 h to 2026-12-19, one had questions waiting (2, both defaulted at night local time); SL-004's waiting policy removes that harm without anyone being woken. Measure again after SL-004 |

## Tested and rejected

Recorded in [`rationale.md`](rationale.md): a per-iteration cap, a no-progress cutoff, a quota threshold, tool-call loop detection, resuming an interrupted session, retrying only transient failures, a generic approval-claim check, and a web page or MCP App for fleet status.
