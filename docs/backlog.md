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

## Foundations

| Slice  | Capability                                                                                                                   | Evidence                                                                                                  | State                |
| ------ | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | -------------------- |
| SL-001 | The toolchain of the maintainer's other backend: Vitest, ESLint (no `any`, depth 2, 20-line functions), Prettier, knip, dependency-cruiser, jscpd, with quiet-on-pass gates and the tests converted | [ADR-0002](adr/0002-adopt-effect-and-its-module-shape-incrementally.md) §7: the rules are enforced by gates, not review | open                 |
| SL-002 | Tracer bullet on Effect: a limit wait ends early, through the workflow handler, iteration, the probe's child process under a scope, the journal line and the report; cold start measured before and after | ADR-0002 §2; the wait is the path whose resource and timeout handling is most hand-written | open                 |

## Measured next steps

| Slice  | Capability                                                                                                               | Evidence                                                                                                                                                  | State |
| ------ | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| SL-003 | `autopilot preflight`: start the harness, read what it offers and check the workflow's harness, model, effort and command, with no prompt sent | A real run's first attempt named a model the harness does not offer and halted only after an iteration had started; the check costs no tokens            | open  |
| SL-004 | A configurable answer policy: how long a question waits, and whether it is then answered with a default or left to wait ("fail closed") | One question in 115 iterations was answered with its default after an hour and the run went on with an option nobody reviewed. [GAP-004](research/gaps.md): 15 answers and 9 replies defaulted across five loops. Reference: kestra `Pause` timeout `Behavior` (RESUME, WARN, FAIL, CANCEL) and fabro's per-question `default` + `timeout_seconds` ([census](research/feature-census.md)) | open  |
| SL-005 | Loop-side verification: a command the loop runs after the agent's commit, whose failure goes back to the agent as a reply, bounded. A `check` whose findings wake the orchestrator exists (`workflow_check_failed`); this row is the direct reply, for a deterministic check only, since a model reviewer's findings need judging (docs/rationale.md) | One documented run shipped with a failing test tier because the loop checks only git state. Running a repository's checks again doubles host load: measure the cost first | open (measure first) |

## Fleet visibility and coordination

Exit demo: with five loops on one host, `autopilot board` answers what shipped, what runs and what is next for every loop without an orchestrator turn; a commit claiming an approval nobody gave is sent back to its session in every loop that opts in; and a question asked while no orchestrator listens is journaled as `orchestrator_absent`. Nothing here adds a required workflow key. Views read the run directory ([ADR-0003](adr/0003-serve-every-fleet-view-from-the-run-directory.md)).

| Slice  | Capability | Evidence | State |
| ------ | ---------- | -------- | ----- |
| SL-007 | `autopilot board [--repo <r>]... [--json]`, no configuration: per loop, the working row with minutes since the transcript's last frame and iterations on the row, open questions and pause reason, the next row, the backlog, and the last rows shipped by title. Demo: run on five loops; every backlog row lands in a column or is listed as unclassified; the working row matches `autopilot ps` | [GAP-001](research/gaps.md), [GAP-007](research/gaps.md). Prototype `scripts/evidence/board_model.py` puts 420 of 421 rows of six backlogs in a column (2026-12-15). Reference: fabro's run kanban (a Blocked card shows the question), board `SPEC.md` (views are reducers over one log) ([census](research/feature-census.md)) | **open ← next** |
| SL-008 | `autopilot check approvals <rev>`: exit 1 when the commit body claims an approval, sign-off or design review without naming a question id the journal shows answered (not defaulted). A workflow opts in by listing it under its existing `finish.checks`, so a failure returns to the same session. Demo: it fails both offending commits and passes one citing an answered question id | [GAP-004](research/gaps.md): 2 incidents in 2 loops; the one loop with such a check (an unversioned script outside any repository) failed 4 commits, all fixed in-session. Reference: board "provenance is server-authored", orca escalations bound to task and dispatch | open |
| SL-009 | `orchestrator_absent`: `autopilot wait` and `watch` leave a listener pid file in the run directory; when a question or reply goes overdue (the existing `needs_answer_overdue`, 10 min of unpaused waiting, `src/mailbox.ts`) and no listener is alive, the loop journals `orchestrator_absent` once, which any `on:` handler can turn into a notification. No new key. Demo: end the waiter, ask a question, see the event at 10 min; start a waiter, no event | [GAP-003](research/gaps.md): 6 absences, 42.4 h; in the one examined, the orchestrator's turn ended without starting a new `wait` and two questions were answered by default. `wait.cursor` cannot tell: it moves only when an event is delivered. Reference: orca has no absence alert (census: PARTIAL) | open |

## Before the repository is published

| Slice  | Capability                                                                                                                                                              | Evidence                                                                                                                                        | State |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| SL-006 | The rest of a public repository's standard set: CONTRIBUTING, CODE_OF_CONDUCT, CHANGELOG, issue and pull-request templates, CI on every push, dependency updates, a security scan, a supply-chain scorecard, a release workflow with provenance | The maintainer's newest public repository ships every one of these; this repository ships LICENSE, NOTICE and SECURITY only. Each needs the repository's real URL, which does not exist yet | open  |

## Needs evidence before any work

| Idea                                                                                  | Why it waits                                                                                                                     |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Stages inside an iteration, each on its own harness and model (plan on one, implement on another) | No measurement of quality or cost per stage exists. The plan phase is 3% of an iteration for one harness and 21% for the other, which is a reason to measure, not to build |
| Parallel work within one repository                                                   | Queue wait already reached half an hour per hour of job time with three loops; more parallelism on one host would add to it       |
| An MCP server and MCP App for the board, and a web page | An MCP App appears in a T3 thread as the result of a model turn's tool call (`McpAppTimelineRow`); after that its own buttons can call the server's tools (`McpAppFrame` `callTool`) with no further turn. Whether that saves orchestrator turns depends on how often a status question needs a fresh render; a web page adds a server or a generated file to keep fresh. Build after SL-007's `--json` if a client outside the terminal needs it. Measure first: status and liveness messages to orchestrators per week after SL-007 (46 of 244 before) |
| A loop-managed judge proposing answers (shadow mode) | Answering is not where orchestrator cost goes: wakes after a question acted 191 of 195 times, answers came a median 20–35 s after the question in each loop, and a judge adds a model session per question. Orchestrators overrode the Recommended option on 35 of 76 questions, so a judge would need to reason, not default |
| Device resources that hold only the rows needing a device | One loop lost 21.2 h to hand-set device pauses ([GAP-006](research/gaps.md)), but how many rows held then needed no device is unmeasured; none of seven reference repos has the concept |
| Ship review before finish | Config, not code: run the existing review command as a `finish.checks` entry on one loop for a week and compare with [GAP-005](research/gaps.md). The review script that three loops run is versioned in no repository and reads only `docs/backlog.md`, so two loops cannot run it |
| Retiring standing rules by source and date | One loop's own workflow adds 26 rules (21 KB) to every session's opening prompt, on top of its base workflow's; no measurement of what a rule costs or catches exists yet |

## Tested and rejected

Recorded in [`rationale.md`](rationale.md): a per-iteration cap, a no-progress cutoff, a quota threshold, tool-call loop detection, resuming an interrupted session, and retrying only transient failures.
