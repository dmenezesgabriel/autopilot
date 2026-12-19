# SL-007 — `autopilot ps` shows today's iteration commits and next open backlog rows

Milestone: Fleet visibility · State: open · Depends on: — · Closes: GAP-001

> Ephemeral build evidence. Delete this file when the slice ships; promote durable decisions to a MADR ADR or standalone code comment first.
> Write to be grepped: no hard-wrapped paragraphs, one fact per table row, file paths verified on disk (`test -e`), and tag every closed gap with its `GAP-NNN`.

## Outcome

A person running one `autopilot ps` sees, for every loop, what its iterations committed since local midnight (short hash and subject lines), what runs right now, and up to the next 3 open backlog rows by id and title — without adding a command, workflow key, or server.

## Demo

A numbered cold-start script run against the real CLI (`node --no-warnings --experimental-transform-types src/cli.ts`). The slice is not `shipped` until this has been run.

1. Cold start: run `node --no-warnings --experimental-transform-types src/cli.ts ps --all` read-only against the live host loops (at least 5 loops) and time it.
2. Verify output: each loop prints `today:` (matching its `iteration_started..iteration_done` commits since local midnight, excluding manual commits, capped at 5 with `… (+N more)`), `doing:` (live state/row/tool as before), and `next:` (matching its backlog's next marker row followed by up to 2 open rows in file order, skipping `Milestone`/`Debt` tables and handling escaped pipes `\|`).
3. Verify JSON and empty states: run `ps --all --json` and confirm every worker carries `today` and `next` arrays; run `ps --repo <scratch>` on scratch repos with `backlog.source: command` and with an exhausted backlog to confirm `today: none` and `next: none` with exit code 0.

## Who else implements this

Every reference repo gets a row, including those that lack the feature. Start from `docs/research/feature-census.md`.

| Repo | Has it | Entry points | Approach in one line |
| --- | --- | --- | --- |
| `board` | FULL | `docs/research/feature-census.md` | Views are reducers over one log; the CLI is a first-class frontend |
| `fabro` | PARTIAL | `docs/research/feature-census.md` | Web run board over lifecycle columns; no single-command fleet CLI view |
| `orca` | PARTIAL | `docs/research/feature-census.md` | Coordinator records + per-dispatch heartbeats (`autopilot ps` already has last frame) |
| `openbot` | ABSENT | `docs/research/feature-census.md` | Orchestrator chat front door rather than terminal status view |
| `kestra` | ABSENT | `docs/research/feature-census.md` | Pause/timeout workflow engine |
| `t3code` | ABSENT | `docs/research/feature-census.md` | MCP App host (explicitly rejected for fleet status in `docs/rationale.md`) |
| `alchemy` | ABSENT | `docs/research/feature-census.md` | Tool-call delegation framework |

## Implementation inventory

Reference checkouts under `research_repos/` are not present in this worker worktree; verified findings come from `docs/research/feature-census.md` and `docs/research/gaps.md` plus direct read-only inspection of this repository and the six live loops on this host.

| Concern | Files |
| --- | --- |
| Data model / schema | `src/ps.ts` (`WorkerSnapshot`), `src/backlog-source.ts` (`BacklogRow`), `src/journal-summary.ts` (`CommitRange`), `src/git-probe.ts` (`CommitSummary`) |
| API / ports | `src/backlog-source.ts` (`nextBacklogRows`), `src/journal-summary.ts` (`doneCommitRangesSince`), `src/git-probe.ts` (`GitCli.commitSubjects`) |
| Client / state | `src/ps.ts` (`inspectWorker`, `localMidnightMs`) |
| UI / CLI entry point | `src/ps.ts` (`formatPs`, `formatWorkerBlock`), `src/cli.ts` |
| Empty / error / loading states | `src/ps.ts` (`today: none`, `next: none`, per-range git error fallback, missing backlog file fallback) |
| Accessibility and edge cases | Escaped pipes `\|`, non-trailing `State`/`Status` column, multi-table backlogs, long titles (140–1,642 chars), > 5 daily commits (40 observed), `backlog.source: command` |

## Trade-offs and what we adopt

| Axis | Options | Trade-off | Our choice, and why |
| --- | --- | --- | --- |
| Commit source | Raw `git log --since=midnight` vs `iteration_started..iteration_done` ranges | Raw git includes operator/manual commits (Loop 1: 7 vs 4; Loop 2: 50 vs 40; Loop 4: 26 vs 25; Loops 3/5/6: 1 vs 0) | Pair `iteration_started.head..iteration_done.head` where `iteration_done.at >= localMidnight` (`done_missing_start_head = 0` across all 6 loops) |
| Non-done iterations | Include `iteration_yielded` ranges vs `iteration_done` only | Loop 4 had 1 `iteration_yielded` followed by 3 commits, which may be unfinished work or operator commits | `iteration_done` only, matching SL-007 ("what its iterations committed") |
| Daily commit display | Show all vs cap text at 5 newest (full array in JSON) | Loop 2 shipped 40 commits today, which would flood a multi-loop view | Text shows up to 5 newest with `… (+N more)`; `--json` keeps full deduplicated array |
| Backlog open detection | Denylist vs allowlist | Real backlogs contain `parked`, `full`, `dropped`, `shipped`, and pipe-shifted noise (`grep`, `list\`) | Allowlist `open`, `partial`, `queued`, `pending`, `todo`, `blocked` + unescaped-pipe splitting + matching `id` header with `State`/`Status` column |
| Next row count | 1 vs 3 vs all | 1 misses "what comes next" after current row; all prints 24 rows on Loop 5 | Up to 3 open rows starting at the marked row (`MAX_PS_NEXT_ROWS = 3`) in text and JSON |
| Command backlog source | Execute repo command vs skip | Executing arbitrary shell commands during `ps` is slow and surprising | Leave `next: []` when `backlog.source === "command"` (active journal `row:` still renders) |

## Gap analysis

Read our own code first, file against file.

| Concern | Ours today (file) | Target (file/spec) | Gap |
| --- | --- | --- | --- |
| Backlog multi-row parsing | `src/backlog-source.ts` (`nextBacklogRow` returns only 1 row id via naive `split("\|")`) | `src/backlog-source.ts` (`nextBacklogRows` returns up to N `{ id, title }` across matching tables, unescaped `\|`, `State`/`Status` header lookup, cleaned text) | partial |
| Daily iteration commit ranges | `src/journal-summary.ts` (`FinishedIteration` discards `startHead` and overwrites `head` with `detail`) | `src/journal-summary.ts` (`doneCommitRangesSince` pairs `iteration_started.head..iteration_done.head` since `sinceMs`) | absent |
| Git commit subjects | `src/git-probe.ts` (`GitCli` has `countCommits`, `changedFiles`, `trailerValues`, no subject reader) | `src/git-probe.ts` (`GitCli.commitSubjects` via `git log -z --no-merges --format=%h%n%s`) | absent |
| `autopilot ps` snapshot and output | `src/ps.ts` (`WorkerSnapshot` and `formatPs` show current state/row/tool/context only) | `src/ps.ts` (adds `today`, `next`, `localMidnightMs`, `today:` and `next:` lines) | partial |
| CLI help text | `src/cli.ts` (`ps` usage names model/effort/context/live activity only) | `src/cli.ts` (mentions today's commits, live activity, next rows) | partial |

## Deviations

- No new CLI command, workflow key, web page, or MCP App (per `docs/backlog.md` and `docs/rationale.md`).
- `research_repos/` is absent in this worktree; reference entries cite `docs/research/feature-census.md`.

## Open decisions

- `docs/backlog.md` lists `SL-006` (which waits on a real public repository URL) as the only remaining `open` row after `SL-007`; on ship, do not point `← next` at `SL-006` until a real URL exists.

## Surface

| Layer | Files |
| --- | --- |
| domain | `src/backlog-source.ts`, `src/journal-summary.ts` |
| api / ports | `src/git-probe.ts` |
| adapter / client | `src/ps.ts` |
| ui / cli | `src/ps.ts`, `src/cli.ts` |
| tests | `src/backlog-source.test.ts`, `src/journal-summary.test.ts`, `src/git-probe.test.ts`, `src/ps.test.ts` |
| docs | `docs/rationale.md`, `docs/ORCHESTRATOR.md` |

## Tasks

One TDD unit per task. Every task ends with `After this task:` naming what a person or agent can observe.

- [x] T1 — Add `splitMarkdownRow`, `cleanBacklogText`, `OPEN_BACKLOG_STATES`, and `nextBacklogRows` in `src/backlog-source.ts` with tests in `src/backlog-source.test.ts`. After this task: multi-table markdown backlogs with `State`/`Status` headers, escaped pipes, markdown links, and noise tables resolve the next open `{ id, title }` rows in order.
- [x] T2 — Add `CommitRange` and `doneCommitRangesSince` in `src/journal-summary.ts` with tests in `src/journal-summary.test.ts`. After this task: a journal yields exact `iteration_started.head..iteration_done.head` ranges ending at or after a given timestamp, resetting cleanly on non-done endings.
- [x] T3 — Add `CommitSummary` and `GitCli.commitSubjects` in `src/git-probe.ts` with tests in `src/git-probe.test.ts`. After this task: git non-merge short hashes and subjects between two commits are returned newest first with NUL framing.
- [x] T4 — Wire `today`, `next`, `localMidnightMs`, and `today:` / `next:` formatting into `src/ps.ts` and update `src/cli.ts` usage text, with tests in `src/ps.test.ts`. After this task: `autopilot ps` (text and `--json`) answers what shipped today, what runs now, and what comes next per loop, degrading gracefully on unreadable git/backlog or `source: command`.

## Out of scope

- Web dashboard, MCP server, or MCP App for fleet status (rejected in `docs/rationale.md`).
- Executing `backlog.source: command` scripts inside `autopilot ps`.
- Public repository community/CI files (`SL-006`).
