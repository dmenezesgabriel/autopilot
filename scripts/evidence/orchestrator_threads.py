"""What orchestrator threads spend their turns and tokens on, measured from T3 Code's local state database.

Usage: python3 -I scripts/evidence/orchestrator_threads.py --db <t3 statev2.sqlite> --thread <thread-id>=<repo-root>... [--since 2026-12-13] [--until 2026-12-15T12:00:00Z]
Prints one JSON object per thread. The database is opened read-only (sqlite `mode=ro`), so a running T3 is safe.
"""

from __future__ import annotations

import argparse
import bisect
import collections
import json
import re
import sqlite3
import sys
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from evidence_common import epoch, read_journal, workflow_paths  # noqa: E402

# First match wins; order matters (a liveness question that also says "pause" is liveness).
MESSAGE_KINDS = [
    ("meta", r"^you are the orchestrator|you are not the executor|do not miss a thing|do you remember|do the wait as it should|keep tight with the worker|screensho+ts? (for|of)|no more screenshots|orchestrate it properly|we should not wait this long|add properly as it was told"),
    ("liveness", r"\bstale|\bstall|stuck|is the worker (currently )?running|still active|actually progressing|seems idle|monitor(ing)? (it|the worker|actively)|is the worker stopped"),
    ("status", r"done today|shipped today|shiped today|comes next|next slices|currently (doing|working)|acting on|working on|what now\?|estimated time|any progress|what is the status|what slice|next release|what version|summary of last commit|what is the current slice"),
    ("control", r"^(/compact|continue|ok, continue|keep waiting)$|\bpause|unpause|\bstop\b|start the autopilot|restart|resume|change the worker harness"),
    ("device", r"tablet|phone|plugged|connected|unlocked|\bport\b|^\d{4,5}$|wireless"),
    ("approval", r"^(yes|approved|already approved|release approved|done|i authorize|is allowed|put in queue|do as you recommend.*)\W*$"),
]
# Journal events that record activity, not something an orchestrator would wake for.
TELEMETRY = {"permission_requested", "agent_signal", "background_started", "background_exited", "mode_changed", "turn_started", "turn_ended", "turn_processes", "preflight_wait", "session_guard_restored", "awaiting_work"}
ACTION = re.compile(r"autopilot\s+(answer|reply|order|steer|pause|resume|stop|use|run|cancel)\b|systemctl")
READ = re.compile(r"autopilot\s+(status|pending|tail|ps|orders|decisions|report)\b")
HUMAN_SOURCES = ("web", "mobile")


def message_kind(text: str) -> str:
    """The category of one message a person typed. Example: `message_kind("make sure worker is not stale") == "liveness"`."""
    lowered = text.lower().strip()
    return next((name for name, pattern in MESSAGE_KINDS if re.search(pattern, lowered)), "direction")


def run_tokens(db: sqlite3.Connection) -> dict[str, int]:
    """Input tokens (cache reads included) per run, from the provider turns' usage."""
    tokens: collections.Counter[str] = collections.Counter()
    for (payload,) in db.execute("select payload_json from orchestration_v2_projection_provider_turns"):
        turn = json.loads(payload)
        attempt = str(turn.get("runAttemptId", ""))
        if attempt.startswith("run-attempt:run:"):
            run_id = urllib.parse.unquote(attempt[len("run-attempt:run:"):].rsplit(":attempt:", 1)[0])
            tokens[run_id] += int((turn.get("turnTokenUsage") or {}).get("inputTokens") or 0)
    return tokens


def acting_runs(db: sqlite3.Connection, thread: str) -> tuple[set[str], dict[str, int]]:
    """Runs that ran a loop-changing command (shell or a tool such as Monitor) or edited a file, and command counts."""
    acted: set[str] = set()
    commands: collections.Counter[str] = collections.Counter()
    query = "select run_id, type, payload_json from orchestration_v2_projection_turn_items where thread_id=? and type in ('command_execution','dynamic_tool','file_change')"
    for run, kind, payload in db.execute(query, (thread,)):
        if kind == "file_change":
            acted.add(run)
            commands["file_change"] += 1
            continue
        command = json.dumps(json.loads(payload).get("input"))
        acted |= {run} if ACTION.search(command) else set()
        commands["read"] += bool(READ.search(command))
        commands["act"] += bool(ACTION.search(command))
    return acted, dict(commands)


def wake_mechanism(text: str) -> str:
    """What delivered a wake: T3 words a finished background command "Background ...", a Monitor names its stream.

    Example: `wake_mechanism("Background task completed.") == "background"`.
    """
    return "background" if text.startswith("Background") else "monitor"


def wake_causes(db: sqlite3.Connection, thread: str, repo: Path, since: str, until: str, window_s: float = 180) -> dict[str, dict[str, int]]:
    """Event-woken turns by what woke them and the loop event just before, each with how many acted.

    The mechanism is read from the wake message: a Monitor names its stream, a background command says
    "Background ...". The cause is the last non-telemetry journal event within `window_s` before the turn.
    """
    events = [e for e in read_journal(workflow_paths(repo)[1]) if e["type"] not in TELEMETRY]
    stamps = [epoch(str(e["at"])) for e in events]
    acted, _ = acting_runs(db, thread)
    first: dict[str, tuple[str, str]] = {}
    for run, created, payload in db.execute("select run_id, created_at, payload_json from orchestration_v2_projection_messages where thread_id=? and role='user' and created_at between ? and ? order by created_at", (thread, since, until)):
        message = json.loads(payload)
        first.setdefault(run, (str(message.get("creationSource")), created, str(message.get("text", ""))))
    causes: dict[str, collections.Counter[str]] = collections.defaultdict(collections.Counter)
    for run, (source, created, text) in first.items():
        if source != "provider":
            continue
        woken = epoch(created)
        index = bisect.bisect_right(stamps, woken) - 1
        cause = str(events[index]["type"]) if index >= 0 and woken - stamps[index] <= window_s else "no_event"
        mechanism = wake_mechanism(text)
        for key in (f"cause:{cause}", f"mechanism:{mechanism}", f"{mechanism}+{'no_event' if cause == 'no_event' else 'event'}"):
            causes[key]["turns"] += 1
            causes[key]["acted"] += run in acted
    return {key: dict(counts) for key, counts in causes.items()}


def thread_turns(db: sqlite3.Connection, thread: str, tokens: dict[str, int], since: str, until: str) -> dict[str, object]:
    first_source: dict[str, str] = {}
    kinds: collections.Counter[str] = collections.Counter()
    for run, payload in db.execute("select run_id, payload_json from orchestration_v2_projection_messages where thread_id=? and role='user' and created_at between ? and ? order by created_at", (thread, since, until)):
        message = json.loads(payload)
        first_source.setdefault(run, str(message.get("creationSource")))
        if message.get("creationSource") in HUMAN_SOURCES:
            kinds[message_kind(str(message.get("text", "")))] += 1
    acted, commands = acting_runs(db, thread)
    turns: collections.Counter[str] = collections.Counter()
    for run, source in first_source.items():
        key = ("wake" if source == "provider" else "human" if source in HUMAN_SOURCES else "other") + ("_act" if run in acted else "_noact")
        turns[key + "_turns"] += 1
        turns[key + "_input_tokens"] += tokens.get(run, 0)
    return {"human_messages": dict(kinds), "commands": dict(commands), "turns": dict(turns)}


def dark_gaps(db: sqlite3.Connection, thread: str, repo: Path, since: str, until: str, min_hours: float = 2.5, min_events: int = 20) -> list[float]:
    """Hours between orchestrator runs longer than `min_hours` while the loop wrote at least `min_events` events."""
    runs = sorted((epoch(a), epoch(b or a)) for a, b in db.execute("select requested_at, completed_at from orchestration_v2_projection_runs where thread_id=? and requested_at between ? and ?", (thread, since, until)))
    stamps = [epoch(str(e["at"])) for e in read_journal(workflow_paths(repo)[1])]
    gaps = []
    for (_, end), (start, _) in zip(runs, runs[1:]):
        if start - end > min_hours * 3600 and sum(end < s < start for s in stamps) >= min_events:
            gaps.append(round((start - end) / 3600, 1))
    return gaps


def liveness_questions(db: sqlite3.Connection, thread: str, repo: Path, since: str, until: str) -> list[dict[str, object]]:
    """For each "is the worker stale?" message: minutes since the journal's last event, and whether the loop had ended."""
    events = read_journal(workflow_paths(repo)[1])
    stamps = [epoch(str(e["at"])) for e in events]
    found = []
    for created, payload in db.execute("select created_at, payload_json from orchestration_v2_projection_messages where thread_id=? and role='user' and created_at between ? and ?", (thread, since, until)):
        message = json.loads(payload)
        if message.get("creationSource") not in HUMAN_SOURCES or message_kind(str(message.get("text", ""))) != "liveness":
            continue
        asked = epoch(created)
        before = [i for i, s in enumerate(stamps) if s <= asked]
        if not before:
            continue
        last_loop_event = next((str(e["type"]) for e in reversed(events[: before[-1] + 1]) if e["type"] in ("loop_started", "loop_halted", "stop", "loop_signalled", "backlog_exhausted")), None)
        found.append({"silent_min": round((asked - stamps[before[-1]]) / 60, 1), "loop_ended": last_loop_event not in (None, "loop_started")})
    return found


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--db", required=True, type=Path)
    parser.add_argument("--thread", required=True, action="append", help="<thread-id>=<repo-root>")
    parser.add_argument("--since", default="0", help="ISO time; ignore messages and runs before it")
    parser.add_argument("--until", default="9999", help="ISO time; ignore messages and runs after it, to pin a snapshot")
    args = parser.parse_args()
    db = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
    tokens = run_tokens(db)
    for pair in args.thread:
        thread, repo = pair.rsplit("=", 1)
        print(json.dumps({"repo": Path(repo).name, **thread_turns(db, thread, tokens, args.since, args.until), "dark_gaps_h": dark_gaps(db, thread, Path(repo), args.since, args.until), "liveness_questions": liveness_questions(db, thread, Path(repo), args.since, args.until), "wake_causes": wake_causes(db, thread, Path(repo), args.since, args.until)}))


if __name__ == "__main__":
    main()
