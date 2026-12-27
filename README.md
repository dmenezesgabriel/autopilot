# autopilot

A command-line tool that drives an ACP coding agent (Claude through `claude-agent-acp`, Devin through `devin acp`, opencode through `opencode acp`, Antigravity through `agy acp`) through a repository's backlog: a fresh session per backlog row, in plan mode, handed the repository's prompt file, its questions answered by an orchestrator or by rules the repository wrote, until it commits with a clean tree; then the next session. It contains no model. Its journal (`events.jsonl`) is the only state, so a restarted loop loses nothing.

Install it once; each repository keeps one file, `autopilot.yaml`, and no copy of the code. What the file can say is in [docs/workflow.md](docs/workflow.md); why it works this way, with the measurements, is in [docs/rationale.md](docs/rationale.md); how an orchestrating agent runs it is in [docs/ORCHESTRATOR.md](docs/ORCHESTRATOR.md).

## Install

Needs Node 22.12 or newer.

```sh
cd autopilot        # this repository's checkout
npm ci && npm run build      # compiles src/ to dist/
npm install -g .             # puts `autopilot` on PATH (a link to this checkout)
autopilot --version
```

To hand it to another machine, `npm pack` makes a `autopilot-<version>.tgz` that `npm install -g` takes. Updating is `git pull && npm run build`; every repository gets the new loop at its next start, and a new `autopilot.yaml` at its next iteration.

## Use it on a repository

```sh
cd path/to/your-repo
autopilot init                # writes a starter autopilot.yaml (or copy one from examples/)
autopilot schema              # lists every customizable key, default, and reload timing (--json: JSON Schema)
autopilot validate            # checks autopilot.yaml and summarizes it (--resolved prints explicit merged YAML)
autopilot simulate            # replays this repository's journal through it, running nothing
autopilot run --harness devin   # starts the loop; or, as a service that survives reboots:
autopilot service install --harness devin
systemctl --user daemon-reload && systemctl --user enable --now autopilot-your-repo.service
```

Every command takes `--repo <dir>` (default: the current directory) and finds the run directory from that repository's workflow.

| Command | Does |
| --- | --- |
| `run [flags]` | start the loop (`--harness --model --effort --agent-command --prompt --workflow --run-dir --plan-follow-up`; flags override the workflow, one field at a time) |
| `init`, `schema [--json]`, `validate [--resolved\|--json]`, `doctor`, `events`, `simulate` | write a starter config, inspect every key/default or JSON Schema, check or render resolved config, diagnose readiness, list events, and replay a workflow |
| `guide` | the orchestrator's brief for this repository: commands with the path filled in, the events that wake it and what each needs, the rules, where to keep notes |
| `ps [--all] [--json]` | fleet-wide live view of active workers across directories (PID, repo, row, harness/model/effort/mode, context window %, compactions, and active/last tool); `--all` includes stopped systemd units |
| `worktrees [--json]`, `worktrees remove <name>...` | the linked worktrees: which are finished, the space each frees, why the rest are kept; remove them, keeping branches and refusing any that would lose work (`--unmerged`, `--discard <ignored path>`) |
| `status`, `pending`, `watch`, `wait` | what runs and waits; the open questions as JSON; JSON lines for the events an orchestrator must act on; the next such event, one call per wake-up |
| `answer <id>`, `reply <id>` | answer a question or reply, with `--why` |
| `order [--for \| --after]`, `orders` | queue work for matching sessions until `Order-Done: <n>` closes it; list open and closed orders |
| `decisions [--query] [--row] [--last]` | search past operator answers, replies, and `--why` rationales paired with their prompts and rows |
| `tail [--turns n] [--tools n]` | readable recent turns, tool calls, and assistant messages from the newest transcript (`.jsonl` or `.jsonl.gz`) |
| `pause [--why]`, `resume` | hold before the next iteration and freeze ask timeouts while waiting on a user, device, or manual edit |
| `steer [--why] <text>` | cancel the running turn, keep the session alive, and send `<text>` immediately as the next prompt |
| `use <harness>`, `use --reset`, `stop` | override the next session's harness, model or effort (or remove the override) and print what the next session will run on; finish the current iteration and exit (said plainly when no loop runs) |
| `report [--since] [--by model\|row] [--json]` | iterations, commits, hours, cost, calls, compactions, per-model/row scorecards, rolling drift alerts, restarts, limit waits, and where the time went (cached incrementally per transcript) |
| `service print\|install` | the systemd user unit that starts the loop at boot and restarts a crash (Linux with systemd; elsewhere `run` under your own supervisor, such as launchd) |

`stop` ends the loop; the unit does not bring it back until the next boot. To keep it down across a reboot, `systemctl --user disable` the unit.

## The workflow in one view

```yaml
version: 1
backlog: { source: markdown, file: docs/backlog.md, marker: "**open ← next" }
plan:
  stages:
    plan: {}
    execute: { after: plan, send: "/engineering-mode" }
rules: ["Never end your turn to wait for the host; start the job as a background command."]
preflight:
  host_check: true
  memory_stall_pct: 5
  min_free_gb: 1
  wrappers: [{ program: jobq, ignore_args: [--status] }]
  leftover: [{ match: '\b(vite|vitest)\b' }]
limits: { probe: cam }
finish:
  max_retries: 2
  checks:
    - name: doc-drift
      command: ["python3", "scripts/check-docs.py", "--rev", "{{head}}"]
session:
  guards:
    - name: browser-cleanup
      restore: "playwright-cli close-all >/dev/null 2>&1 || true; rm -rf .playwright-cli"
on:
  needs_reply:
    - when: { why: no_commit, lastMessage: { matches: "[Ww]ait" } }
      do: { reply: "Continue the task. Do not end your turn to wait." }
  iteration_done:
    - do: { run: ["./scripts/notify.sh", "committed {{head}}"] }
  loop_halted:
    - do: { run: ./scripts/page-me.sh }
```

`examples/` holds six complete workflows to copy from: a minimal one, one with guardrails and handlers, one with pre-finish invariants and crash-safe session guards, one that fails over between harnesses, one that chains two models of one harness, and one for a repository whose work is not a markdown table. `schema/autopilot.v1.schema.json` (also printed by `autopilot schema --json`) provides JSON Schema Draft 2020-12 autocomplete and inline validation in editors.

## Layout

| Path | Holds |
| --- | --- |
| `src/cli.ts`, `bin/autopilot.js` | the one command and its routing |
| `src/run.ts`, `src/session.ts`, `src/iteration.ts`, `src/decide.ts` | the loop, one session, one iteration, and the one place a turn's end becomes an action |
| `src/workflow*.ts`, `src/conditions.ts`, `src/event-registry.ts`, `src/simulate.ts` | the workflow schema, its handlers and engine, and the list of events |
| `src/agents/claude`, `src/agents/devin`, `src/agents/opencode`, `src/agents/agy` | what differs between agents on the wire: profile, dialect, signals, limit text |
| `src/preflight.ts`, `src/limit-probe.ts` | what holds a session back; the account probe |
| `src/report*.ts`, `src/analytics.ts`, `src/decisions.ts`, `src/doctor.ts`, `src/ps.ts`, `src/transcript-stats.ts`, `src/watch.ts`, `src/wait.ts`, `src/guide.ts`, `src/worktree*.ts` | `report`, analytics/drift alerts, `decisions`, `doctor`, `ps`, cached transcript stats, `watch`, `wait`, `guide` |
| `src/service-unit.ts`, `src/signal-journal.ts` | the systemd unit and the signal line in the journal |
| `testdata/autopilot-frames/` | recorded ACP frames of each agent, the fixtures its signal tests read |

## Tests

```sh
npm test          # node --test over src/**/*.test.ts
npm run typecheck # tsc
```

On a host with a job queue, run them through it. A new adapter version shows as an `agent_signal` event in the journal.

## Project documents

- [Contributing](CONTRIBUTING.md)
- [Code of Conduct](CODE_OF_CONDUCT.md)
- [Security policy](SECURITY.md)
- [Changelog](CHANGELOG.md)
- [License](LICENSE) and [Notice](NOTICE)
