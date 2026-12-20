# autopilot — Architecture

An [arc42](https://arc42.org/documentation/) description of the system. How to use it is in the [README](../README.md) and [workflow.md](workflow.md); how to run a loop is in [ORCHESTRATOR.md](ORCHESTRATOR.md); the measurements behind each behavior are in [rationale.md](rationale.md).

## 1. Introduction and goals

A command-line tool that drives an ACP coding agent through a repository's backlog: one fresh session per row, in plan mode first, until a commit lands; it answers nothing itself and journals everything for an orchestrator (a person or a headed agent session) to act on.

### Quality goals

| Goal | What it means here |
| --- | --- |
| **Reliability** | A loop survives crashes, limits, hung shells and restarts without losing state: state lives in the run directory, led by the append-only journal |
| **Evidence** | Every behavior change cites a measurement from real journals (rationale.md); evidence is reproducible from `scripts/evidence/` |
| **Low orchestrator cost** | Wake the orchestrator only for events that need judgment (`autopilot wait`); everything else is answered by the loop or a command |
| **Harness neutrality** | Claude, Devin, opencode and Antigravity behave the same through per-harness profiles |

### Out of scope

- Writing product code or answering the worker's questions itself.
- A hosted service or multi-host fleet; one host, many loops.

## 2. Constraints

| Constraint | Source |
| --- | --- |
| Node ≥ 22.12; tests and `npm run autopilot` run TypeScript with `--experimental-transform-types`, installed loops run the compiled `dist/`; one runtime dependency (`yaml`) | `package.json` |
| Durable docs never cite ephemeral PRDs or gitignored reference checkouts | [ADR-0001](adr/0001-split-durable-decisions-from-ephemeral-evidence.md) |
| Effect is adopted module by module, never as a rewrite | [ADR-0002](adr/0002-adopt-effect-and-its-module-shape-incrementally.md) |
| No private material (home paths, personal names, private repository names) in any tracked file | `src/no-private-material.test.ts` |
| GitHub Actions workflows pin explicit LTS runners (`ubuntu-24.04`, never floating `ubuntu-latest`), 40-char action SHAs, default-deny `permissions: {}`, `persist-credentials: false`, explicit `timeout-minutes`, and Dependabot 7-day cooldowns | `.github/workflows/` & `.github/dependabot.yml` |

## 3. Context and scope

| Actor / system | Interface |
| --- | --- |
| Coding agent (worker) | ACP over stdio (`claude-agent-acp`, `devin acp`, `opencode acp`, `agy acp`); an MCP HTTP server offers it the `ask_orchestrator` tool |
| Orchestrator | CLI: `wait`, `watch`, `pending`, `answer`, `reply`, `order`, `steer`, `pause`, `status`, `ps`, `report` |
| Repository | `autopilot.yaml`, the backlog file, git |
| Host | systemd user units, `/proc`, the load and memory pressure files, the shared host queue directory |

## 4. Solution strategy

- The run directory is the state: an append-only journal (`<run_dir>/events.jsonl`) plus small files (`orders/`, `answers/`, `PAUSE`, `choice.json`); `status`, `report` and `simulate` rebuild from it.
- A pure decision function (`decide.ts`) maps the turn's world to the next action; side effects live in `iteration.ts` and `session.ts`.
- Per-harness facts live in `src/agents/<harness>/profile.ts`; `iteration.ts` and `decide.ts` name no harness.
- Waits are bounded or reported: questions default after a timeout unless `answers.on_timeout: wait` is set (still emitting `needs_answer_overdue`), background shells stall the iteration after a ceiling, long preflight holds emit `preflight_stuck`.

## 5. Building block view

| Block | Files | Responsibility |
| --- | --- | --- |
| CLI | `cli.ts`, `ctl.ts`, `workflow-commands.ts`, `order-commands.ts` | Parse commands; every orchestrator action |
| Loop | `run.ts`, `iteration.ts`, `decide.ts`, `progress.ts`, `rotation.ts` | Iterations, turn decisions, stall/halt verdicts, fallback chain |
| Session | `session.ts`, `acp-agent.ts`, `spawn-agent.ts`, `session-reaper.ts`, `session-guards.ts` | One ACP session per iteration and its cleanup |
| Admission | `preflight.ts`, `host-queue.ts` | Backlog row, host load, leftovers, host-wide slots |
| Workflow | `workflow*.ts`, `handlers.ts`, `finish-checks.ts` | `autopilot.yaml` schema, `on:` handlers, finish checks |
| Journal and reports | `event-registry.ts`, `report*.ts`, `analytics.ts`, `ps.ts`, `transcript-*.ts` | Event vocabulary, measurements, live worker view |
| Agents | `agents/{claude,devin,opencode,agy}/` | Harness profiles and dialects |

## 6. Runtime view

1. `run` reloads the workflow, rotates the model if limited, passes preflight (holding a host queue slot), and starts an iteration on the backlog's `← next` row.
2. The session plans, the loop approves the plan, the agent works; each turn end goes through `decide.ts`: finish, reply, await background work, answer a limit, or halt.
3. Questions (`needs_answer`) wait for `autopilot answer` up to their timeout; background shells are awaited up to the ceiling, then the iteration stalls and the next starts.
4. The iteration ends; `on: iteration_done` handlers run (such as a ship review); the slot is released.

## 8. Cross-cutting concepts

- **Testing:** `node:test` with named fakes for the clock, agent, git and processes; the rule is a regression test that fails on the old code for every bug fix.
- **Errors:** a workflow that no longer parses at an iteration boundary keeps the previous one and journals `workflow_invalid` (`run.ts` `reloadWorkflow`); the rule is that errors name the offending value.
- **Logging:** the journal is structured JSON; CLI output is plain text.
- **Evidence:** behavior changes are justified in `rationale.md`; reproducible measurements live in `scripts/evidence/`.

## 9. Architecture decisions

MADR documents under [`adr/`](adr/), starting with [ADR-0001](adr/0001-split-durable-decisions-from-ephemeral-evidence.md).

## 10. Quality requirements

Run heavy commands through the host's job queue when one is configured.

| Gate | Command | Pass criteria |
| --- | --- | --- |
| Tests | `npm test` | All suites pass |
| Types | `npm run typecheck` | Zero errors |
| Build | `npm run build` | `dist/` rebuilt; running loops pick it up on restart |
| Evidence scripts | `python3 -I -m unittest discover -s scripts/evidence` | All pass |
| Doc invariants | `ekit drift . --min-severity error` (engineering-kit's find-doc-drift) | Exit 0 |

## 11. Risks and technical debt

- An orchestrator can stop listening unnoticed, and a worker can claim an approval nobody gave ([gaps](research/gaps.md)); the fleet milestone in the [backlog](backlog.md) addresses both.
- ADR-0002 is accepted but no module uses Effect yet: `package.json` lists only `yaml` at runtime.

## 12. Glossary

| Term | Meaning |
| --- | --- |
| Loop | One `autopilot run` process driving one repository |
| Worker | The coding agent session the loop drives |
| Orchestrator | Whoever answers the loop's questions and acts on its alerts |
| Journal | `<run_dir>/events.jsonl`, the loop's only state |
| Slice | One user-visible vertical capability closed by a cold-start demo |
