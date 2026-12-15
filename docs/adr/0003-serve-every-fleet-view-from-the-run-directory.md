# ADR-0003 — Serve every fleet view from the run directory, and let the loop author decisions

Status: proposed
Date: 2026-12-15

## Context

People ask orchestrators what shipped, what runs and what is next (46 of 244 messages they typed across five orchestrator threads, T3 Code's thread database, snapshot 2026-12-15T12:00Z), and orchestrators answer by running `autopilot status`, `pending` and `tail`, which read the run directory. A board in a terminal is the next view; an MCP tool or a web page may follow, each a candidate for its own store. Separately, two loops shipped commits whose bodies claimed an approval that no answered question records (one after its question was answered by default): the claim was the worker's text, and in one of the two loops nothing checked it.

## Decision drivers

- The run directory is already the loop's whole state: the append-only `events.jsonl` plus small files (`orders/`, `answers/`, `PAUSE`, `choice.json`, `wait.cursor`); a second store would drift from it.
- One model behind the CLI, MCP and any page keeps the three from disagreeing.
- A decision's author must come from what the loop recorded, not from what an agent wrote about it.

## Options considered

| Option | Pro | Con |
| --- | --- | --- |
| A read model computed from the backlog file, the run directory and the live transcript on each request | No new state; survives any restart; the CLI is the reference frontend | Each request re-reads the journal tail |
| A board database the loop writes alongside the journal | Fast queries | Two sources of truth; a crash between writes splits them |
| Each surface (CLI, MCP, web) builds its own view | Independent delivery | Three parsers of one backlog format, three answers to "what runs" |

## Decision

Option A. Every fleet view (`autopilot board`, the MCP tools, an MCP App, any page) is a function of a repository's backlog file, its run directory and its newest transcript's last frame, computed in one module and only rendered by each surface. Approvals, answers and defaults are what the journal recorded: a check that a commit's claimed approval names a question id the journal shows answered belongs to the loop, not to each repository's workflow.

## Consequences

- No surface may write board state; actions go through the existing commands (`answer`, `order`, `pause`, `resume`).
- A backlog layout the parser cannot read shows as an unclassified row, never as a silently dropped one.
- Liveness comes from the transcript's last frame (as `autopilot ps` reads it): the journal records events such as turn ends, tool permissions and background shells, and can stay silent for hours inside one long turn.
