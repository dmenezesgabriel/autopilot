# autopilot — Measured gaps ledger

**Ephemeral.** Delete this file when every `GAP-NNN` below is closed and re-measured.

Each gap records a real, measured defect or usability shortfall behind passing tests — never speculation. Tag the owning slice (`SL-NNN`) so `grep -n "GAP-001"` connects the gap, the PRD, and the closing measurement.

## Method

Five loops on one host, their T3 Code orchestrator threads and their ACP transcripts; snapshot `2026-12-15T12:00Z`, journals from 2026-11-01, transcripts from 2026-12. Loops are named only in aggregate. Every number below is reproduced, read-only, by `scripts/evidence/` (stdlib Python; tests: `python3 -I -m unittest discover -s scripts/evidence`):

| Measures | Command |
| --- | --- |
| Questions, answers, ship reviews, orders, steers, pause hours, row ageing | `python3 -I scripts/evidence/journal_stats.py <repo-root>... --since 2026-11-01 --until 2026-12-15T12:00:00Z` |
| Gate run between the last code edit and each commit | `python3 -I scripts/evidence/transcript_gates.py <repo-root>... --since 2026-12 --until 2026-12-15T12` |
| Orchestrator messages, event-woken turns and what woke them, tokens, absences, liveness asks | `python3 -I scripts/evidence/orchestrator_threads.py --db <t3-userdata>/statev2.sqlite [--since 2026-12-13] --until 2026-12-15T12:00:00Z --thread <thread-id>=<repo-root>...` |
| Board column per backlog row, live row | `python3 -I scripts/evidence/board_model.py <repo-root>...` |

Limits of the method: messages are classified by keyword (a manual read of the 71 filed as status, liveness or device found 4 misfiled); an orchestrator turn "acts" when it runs an `autopilot` command that changes a loop (`answer`, `reply`, `order`, `steer`, `pause`, `resume`, `stop`, `use`, `run`, `cancel`), runs `systemctl`, or edits a file; transcript exit codes exist only for opencode, and commit-time hooks are not visible; keyword counts over order and steer text were dropped after a manual read showed they matched words used in passing.

## Gaps

| ID | Area | Measured symptom & evidence | Owning slice | State |
| --- | --- | --- | --- | --- |
| GAP-001 | Fleet status | 46 of the 244 messages the person typed to orchestrators ask status (23) or liveness (23). They continue after the move to `autopilot wait`: 12 of 106 from 2026-12-13. Of the 23 liveness asks, 3 came after the loop had ended; in the other 20 the journal had been silent 0.2–180 min (median 36), because it records events, not progress inside a long turn. `autopilot ps` shows each loop's current row and last tool and `status` one loop's last five iteration heads, but no command lists, across loops, the rows shipped (by title), the next row and the open questions. | SL-007 | open |
| GAP-002 | Orchestrator cost | Over 2026-12-03..12-15, 1,479 of 2,070 turns woken by a loop event (71.4%) changed nothing in the loop and used 47.7% of the threads' 2,779 M input tokens; 995 of the 1,070 Monitor wakes on `autopilot watch` came with no loop event in the 3 min before. After commit a808396 (2026-12-12) told orchestrators to wait with a background `autopilot wait`, Monitor wakes went from 89–138 a day (2026-12-04..12-12) to none. From 2026-12-13 to the snapshot, with two loops paused from 2026-12-14, event wakes averaged 76 a day (188 before) and those that changed nothing used 30.7% of tokens (119 of 190 turns, 77 with no loop event). Wakes after a question acted 191 of 195 times. | — (closed by a808396; residual measured with `--since 2026-12-13`) | closed |
| GAP-003 | Orchestrator absence | 6 stretches of 2.5–10.1 h (42.4 h total) with no orchestrator turn while the loop wrote 20+ events. 3 of them (23.6 h) came after the move to `autopilot wait`. In the 7.0 h one, the orchestrator's last turn ended with a question to the person and started no new `autopilot wait`; two worker questions were then answered by default after an hour each, and a hung shell held the loop 3 h with nobody listening. | SL-009 | open |
| GAP-004 | Decision provenance | 15 answers and 9 replies were answered by default. In 2 loops a commit body claimed an approval that no answered question records: a "Design review: literal Approve" in a commit whose iteration asked no question, and a "maintainer sign-off" after its question was answered by default. One loop runs a `finish.checks` command for this: it failed 4 commits, each fixed in the same session (0 unresolved); the other loops have no such check. | SL-008 | open |
| GAP-005 | Ship completeness | Three loops run a model ship review as an `on: iteration_done` check; two journaled failures (38 and 4). In the first, 38 reviews failed (36 distinct rows); for 31 of them an order names the reviewed commit, and that order closed a median 2.2 h (p90 16.4 h) after the finding. A failed review lands a median 11.8 min after `iteration_done`; in 30 of 38 the next iteration had already started. Passing reviews are not journaled. Skipped gates explain little: of 1,301 commits, 247 (19%) had no gate run between the last code edit and the commit (pre-commit hooks not seen), 14 followed a red gate, 3 used `--no-verify`. | — (backlog: Needs evidence, "Ship review before finish") | open |
| GAP-006 | Device coordination | One loop was held 21.2 h by `autopilot pause` whose reason names an unplugged or unreachable device; 25 of the person's 244 messages report a device plugged, unlocked, disconnected or on a new port; about 5 of 52 steers concern device availability (manual read). A pause holds the whole loop; whether a row needing no device was waiting meanwhile is not measured. | — (backlog: Needs evidence, "Device resources") | open |
| GAP-007 | Row ageing | The slowest slice row in each of four loops took 13–81 iterations (81 over 102 h); in the fifth, the next marker sat on a milestone row for 83 iterations, 2026-11-13..12-11. No command reports a row's age or iteration count across loops. | SL-007 | open |
