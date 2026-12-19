# autopilot — Feature census

**Ephemeral.** Phase-scoped inventory of reference implementations under `research_repos/` (read-only and untracked). Delete when the phase finishes.

## Reference repositories

| Repo | Area | Verified path / commit |
| --- | --- | --- |
| fabro | Run board, human gates, goal gates, steering | `research_repos/fabro` @ `0f2e34c` (github.com/fabro-sh/fabro) |
| orca | Coordinator, tasks, decision gates, dispatch heartbeats | `research_repos/orca` @ `2cf43e39` (github.com/stablyai/orca) |
| board | One-log message board for people and agents | `research_repos/board` @ `9ac7bf9` (github.com/vercel/board) |
| openbot | One orchestrator front door routing to agents | `research_repos/openbot` @ `bc38c0f` (github.com/nightly-labs/openbot) |
| kestra | Pause with a timeout behavior | `research_repos/kestra` @ `a7e1237` (github.com/kestra-io/kestra) |
| t3code | MCP App host (web and mobile) | `research_repos/t3code` @ `8b955898` (github.com/pingdotgg/t3code) |
| alchemy | Delegation checked per tool call | `research_repos/alchemy` @ `7a86ccea` (github.com/alchemy-run/alchemy) |

## Feature matrix

| Feature area | Capability | Reference coverage (`FULL` / `PARTIAL` / `ABSENT`) | Owning slice |
| --- | --- | --- | --- |
| Board | Kanban over run lifecycle columns (Pending, Runnable, Initializing, Running, Blocked, Succeeded, Failed, Archived, Removing); a Blocked card shows the open question with an Answer Question action; cards carry CI check status | FULL: fabro `apps/fabro-web/app/data/runs.ts` (`columnStatuses`, `deriveCiStatus`), `apps/fabro-web/app/routes/runs.tsx` (Blocked → "Answer Question", question on the card). The screenshot `docs/public/images/web/runs-board.png` shows an older layout (Working, Pending, Verify, Merge) | not planned: no status message asked for the whole backlog ([rationale](../rationale.md)) |
| Board | Views are reducers over one log; the CLI is a first-class frontend | FULL: board `SPEC.md` §Principles ("The log is the only source of truth", "Everything is legible in plain text") | SL-007 |
| Liveness | Per-dispatch `last_heartbeat_at`, separate from task state | FULL: orca `src/main/runtime/orchestration/db/orchestration-records.ts`, `src/main/runtime/orchestration/workers/lifecycle/lifecycle-reconciliation.ts` | exists: `autopilot ps` last frame |
| Coordinator surface | One question model shown in CLI, web queue, API and auto-approve | FULL: fabro `docs/public/human-tools/interviews.mdx`; questions API in `docs/public/workflows/human-in-the-loop.mdx` | not planned ([rationale](../rationale.md)) |
| Coordinator surface | MCP App frame that can call server tools from the app | FULL: t3code `apps/web/src/components/chat/McpAppFrame.tsx` (`callTool`), mobile relays the same app document (`apps/mobile/src/features/threads/mcpAppRelayDocument.ts`) | not planned ([rationale](../rationale.md)) |
| Coordinator surface | Tools scoped to whom the session acts for, checked on every call | FULL: alchemy `website/src/content/docs/ai/delegation.mdx` | not planned: the CLI is the only coordinator surface |
| Provenance | Author fields set by the server, never taken from the request | FULL: board `SPEC.md` §Principles ("Provenance is server-authored") | a repository's own `finish.checks` ([rationale](../rationale.md)) |
| Provenance | An escalation is rejected unless bound to the task and dispatch that sent it; only a person resolves an approval gate | FULL: orca `src/main/runtime/orchestration/coordinator/escalation/coordinator-escalation-triage.ts`, `coordinator/decision-gates/coordinator-decision-gates.ts` | a repository's own `finish.checks` ([rationale](../rationale.md)) |
| Timeouts | Pause ends after a duration as RESUME, WARN, FAIL or CANCEL | FULL: kestra `core/src/main/java/io/kestra/plugin/core/flow/Pause.java` (`enum Behavior`) | SL-004 |
| Timeouts | Each question carries `default` and `timeout_seconds` | FULL: fabro `docs/public/human-tools/interviews.mdx` | SL-004 |
| Absence | Coordinator woken only by worker mail (report, ask, stop); per-dispatch heartbeats | PARTIAL: orca `docs/site/content/docs/cli/orchestration.mdx`; no alert for an absent coordinator found by searching `src/main/runtime/orchestration/` | needs evidence |
| Finish gate | A `goal_gate` node must succeed before exit, else the run jumps to a `retry_target` | FULL: fabro `docs/public/execution/failures.mdx` §Goal gates | needs evidence |
| Devices | A hardware resource that holds only the work needing it | ABSENT: searched all seven for adb, device availability, device lease and hardware resource; the only hits were unrelated `getState` code | needs evidence |
| Orchestrator roles | One front-door orchestrator answers short requests and hands the rest to the fitting agent | FULL: openbot `docs/messaging.md` (Slack Orchestrator) | needs evidence |
