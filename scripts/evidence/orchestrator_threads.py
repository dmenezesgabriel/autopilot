"""What orchestrator threads spend their turns and tokens on, measured from T3 Code's local state database.

Usage: python3 -I scripts/evidence/orchestrator_threads.py --db <t3 statev2.sqlite> --thread <thread-id>=<repo-root>... [--since 2026-12-13] [--until 2026-12-15T12:00:00Z]
Prints one JSON object per thread, then one for all of them (`fleet`). The database is opened read-only (sqlite `mode=ro`), so a running T3 is safe.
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
from typing import NamedTuple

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


def dark_gaps(db: sqlite3.Connection, thread: str, repo: Path, since: str, until: str, min_hours: float = 2.5, min_events: int = 20) -> list[dict[str, float]]:
    """Stretches longer than `min_hours` between orchestrator runs while the loop wrote at least `min_events` events: hours, questions asked and questions answered by default inside."""
    runs = sorted((epoch(a), epoch(b or a)) for a, b in db.execute("select requested_at, completed_at from orchestration_v2_projection_runs where thread_id=? and requested_at between ? and ?", (thread, since, until)))
    events = read_journal(workflow_paths(repo)[1])
    gaps = []
    for (_, end), (start, _) in zip(runs, runs[1:]):
        inside = [e for e in events if end < epoch(str(e["at"])) < start]
        if start - end > min_hours * 3600 and len(inside) >= min_events:
            asks = sum(e["type"] in ("needs_answer", "needs_reply") for e in inside)
            defaulted = sum(e["type"] in ("answer_defaulted", "reply_defaulted") for e in inside)
            gaps.append({"hours": round((start - end) / 3600, 1), "asks": asks, "defaulted": defaulted})
    return gaps


def defaulted_asks(events: list[dict[str, object]], runs: list[tuple[float, float]]) -> list[dict[str, object]]:
    """Each question answered by default, with whether any orchestrator run overlapped its wait.

    Example: a question asked at t=0 and defaulted at t=3600 with a run over (100, 200) was waited on while an orchestrator ran.
    """
    asked: dict[str, float] = {}
    found = []
    for event in events:
        at = epoch(str(event["at"]))
        if event["type"] in ("needs_answer", "needs_reply"):
            asked[str(event.get("id"))] = at
        if event["type"] in ("answer_defaulted", "reply_defaulted"):
            since = asked.get(str(event.get("id")), at)
            found.append({"at": event["at"], "type": event["type"], "why": event.get("why"), "orchestrator_ran": any(s <= at and e >= since for s, e in runs)})
    return found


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
        # A "?" separates asking whether the worker is alive from telling the orchestrator to keep watching.
        found.append({"silent_min": round((asked - stamps[before[-1]]) / 60, 1), "loop_ended": last_loop_event not in (None, "loop_started"), "question": "?" in str(message.get("text", ""))})
    return found


def thread_defaults(db: sqlite3.Connection, thread: str, repo: Path, since: str, until: str) -> list[dict[str, object]]:
    """Questions answered by default in this loop since the thread's first run, each with whether an orchestrator run overlapped its wait."""
    runs = [(epoch(a), epoch(b or a)) for a, b in db.execute("select requested_at, completed_at from orchestration_v2_projection_runs where thread_id=? and requested_at between ? and ?", (thread, since, until))]
    if not runs:
        return []
    start = min(s for s, _ in runs)
    events = [e for e in read_journal(workflow_paths(repo)[1]) if start <= epoch(str(e["at"])) and str(e["at"]) <= until]
    return defaulted_asks(events, runs)


class HumanMessage(NamedTuple):
    at: float
    thread: str
    run: str
    client: str
    kind: str


def human_messages(db: sqlite3.Connection, threads: list[str], since: str, until: str) -> list[HumanMessage]:
    """Messages people typed into the given threads, oldest first, each with its kind and client (web or mobile)."""
    marks = ",".join("?" * len(threads))
    query = f"select thread_id, created_at, run_id, payload_json from orchestration_v2_projection_messages where role='user' and thread_id in ({marks}) and created_at between ? and ? order by created_at"
    found = []
    for thread, created, run, payload in db.execute(query, (*threads, since, until)):
        message = json.loads(payload)
        if message.get("creationSource") in HUMAN_SOURCES:
            found.append(HumanMessage(epoch(created), thread, str(run), str(message["creationSource"]), message_kind(str(message.get("text", "")))))
    return found


def kind_costs(messages: list[HumanMessage], tokens: dict[str, int]) -> dict[str, dict[str, int]]:
    """Per message kind: messages, messages per client, and input tokens of the runs answering them (each run once per kind).

    Example: `kind_costs([HumanMessage(0, "t", "r1", "web", "status")], {"r1": 5})["status"] == {"messages": 1, "web": 1, "input_tokens": 5}`.
    """
    costs: dict[str, collections.Counter[str]] = collections.defaultdict(collections.Counter)
    runs: dict[str, set[str]] = collections.defaultdict(set)
    for message in messages:
        costs[message.kind].update(("messages", message.client))
        runs[message.kind].add(message.run)
    for kind, kind_runs in runs.items():
        costs[kind]["input_tokens"] = sum(tokens.get(run, 0) for run in kind_runs)
    return {kind: dict(counts) for kind, counts in costs.items()}


def broadcasts(messages: list[HumanMessage], kind: str = "status", window_s: float = 600) -> dict[str, int]:
    """Groups of `kind` messages sent to two or more threads within `window_s` of the group's first, and the messages in them.

    Example: two status messages to two threads a minute apart are one group of two messages.
    """
    picked = [m for m in messages if m.kind == kind]
    groups = members = 0
    start = 0
    while start < len(picked):
        end = start
        while end + 1 < len(picked) and picked[end + 1].at - picked[start].at <= window_s:
            end += 1
        if len({m.thread for m in picked[start : end + 1]}) > 1:
            groups, members = groups + 1, members + end - start + 1
        start = end + 1
    return {"groups": groups, "messages": members}


def fleet_summary(db: sqlite3.Connection, threads: list[str], tokens: dict[str, int], since: str, until: str) -> dict[str, object]:
    """Across all given threads: what each kind of message cost, the share of all their runs' tokens, and status broadcasts."""
    marks = ",".join("?" * len(threads))
    all_runs = {run for (run,) in db.execute(f"select distinct run_id from orchestration_v2_projection_messages where thread_id in ({marks}) and created_at between ? and ?", (*threads, since, until))}
    messages = human_messages(db, threads, since, until)
    return {"all_input_tokens": sum(tokens.get(run, 0) for run in all_runs), "kinds": kind_costs(messages, tokens), "status_broadcasts": broadcasts(messages)}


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
        print(json.dumps({"repo": Path(repo).name, **thread_turns(db, thread, tokens, args.since, args.until), "dark_gaps": dark_gaps(db, thread, Path(repo), args.since, args.until), "defaulted_asks": thread_defaults(db, thread, Path(repo), args.since, args.until), "liveness_questions": liveness_questions(db, thread, Path(repo), args.since, args.until), "wake_causes": wake_causes(db, thread, Path(repo), args.since, args.until)}))
    threads = [pair.rsplit("=", 1)[0] for pair in args.thread]
    print(json.dumps({"fleet": fleet_summary(db, threads, tokens, args.since, args.until)}))


if __name__ == "__main__":
    main()
