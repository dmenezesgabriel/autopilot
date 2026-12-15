# SL-0NN — <capability in the user's words>

Milestone: <name> · State: open · Depends on: — · Closes: —

> Ephemeral build evidence. Delete this file when the slice ships; promote durable decisions to a MADR ADR or standalone code comment first.
> Write to be grepped: no hard-wrapped paragraphs, one fact per table row, file paths verified on disk (`test -e`), and tag every closed gap with its `GAP-NNN`.

## Outcome

One sentence: what a user can do afterwards that they cannot do now.

## Demo

A numbered cold-start script run against the real app (or exact executable exit gate). The slice is not `shipped` until this has been run.

1. Cold start: …
2. Exercise the capability end to end: …
3. Verify persistence, error handling, and before/after measurements: …

## Who else implements this

Every reference repo gets a row, including those that lack the feature. Start from `feature-census.md`, then verify by reading code.

| Repo | Has it | Entry points | Approach in one line |
| --- | --- | --- | --- |
| `<repo>` | FULL / PARTIAL / ABSENT | `<verified paths>` | `<one-line summary>` |

## Implementation inventory

For every repo marked FULL or PARTIAL above, list the exact disk-verified `research_repos/` paths grouped by concern.

| Concern | Files |
| --- | --- |
| Data model / schema | |
| API / ports | |
| Client / state | |
| UI / CLI entry point | |
| Empty / error / loading states | |
| Accessibility and edge cases | |

## Trade-offs and what we adopt

| Axis | Options | Trade-off | Our choice, and why |
| --- | --- | --- | --- |

## Gap analysis

Read our own code first, file against file. State plainly: absent · unreachable · partial · complete.

| Concern | Ours today (file) | Target (file/spec) | Gap |
| --- | --- | --- | --- |

## Deviations

Anything deliberately not adopted and why. Lasting deviations become ADRs.

## Open decisions

Unresolved questions requiring evidence before coding.

## Surface

| Layer | Files |
| --- | --- |
| domain | |
| api / ports | |
| adapter / client | |
| ui / cli | |
| tests | |

## Tasks

One TDD unit and one Conventional Commit per task. Every task ends with `After this task:` naming what a person or agent can observe.

- [ ] T1 — … After this task: …
- [ ] T2 — … After this task: …

## Out of scope

What this slice deliberately leaves out and which later slice owns it.
