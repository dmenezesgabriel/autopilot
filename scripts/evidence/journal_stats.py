"""Questions, reviews, interventions, device holds and row ageing, measured from loop journals.

Usage: python3 -I scripts/evidence/journal_stats.py <repo-root>... [--since 2026-11-01] [--until 2026-12-15T12:00:00Z]
Prints one JSON object per repository. Read-only: it opens events.jsonl and the orders folder, nothing else.
"""

from __future__ import annotations

import argparse
import collections
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from evidence_common import Event, epoch, percentile, read_journal, workflow_paths  # noqa: E402

DEVICE = re.compile(r"tablet|phone|adb|device|emulator|unplug|wireless", re.I)
REVIEW_PATH = re.compile(r"reviews/([0-9a-f]{8})\.md")


def answer_choice(question: Event, answer: list[str]) -> str:
    """How an answer relates to the question's Recommended options: kept, other_option, free_text or no_recommendation."""
    options = [opt["label"] for part in question.get("questions", []) for opt in part.get("options", [])]
    recommended = [label for label in options if "(Recommended)" in label]
    if not recommended:
        return "no_recommendation"
    if any(choice not in options for choice in answer):
        return "free_text"
    return "kept" if set(recommended) <= set(answer) else "other_option"


ASKED = ("needs_answer", "needs_reply")
UNANSWERED = ("needs_answer_overdue", "needs_reply_overdue", "answer_defaulted", "reply_defaulted")
ANSWERED = ("answer_received", "reply_received")


def pair_answers(events: list[Event]) -> list[tuple[Event, Event]]:
    """Each answer with the latest question of its id asked before it: journals written before 2026-11-20 reuse ids."""
    asked: dict[str, Event] = {}
    pairs: list[tuple[Event, Event]] = []
    for event in events:
        key = str(event.get("id"))
        asked.update({key: event} if event["type"] in ASKED else {})
        if event["type"] in ANSWERED and key in asked:
            pairs.append((asked[key], event))
    return pairs


def question_stats(events: list[Event]) -> dict[str, object]:
    """Questions asked, overdue and defaulted; answer latency; how answers relate to a Recommended option."""
    answers = pair_answers(events)
    counts = collections.Counter(str(e["type"]) for e in events if e["type"] in ASKED + UNANSWERED)
    counts.update("answer_" + answer_choice(q, list(a.get("answer") or [])) for q, a in answers if a["type"] == "answer_received")
    latency = [epoch(str(a["at"])) - epoch(str(q["at"])) for q, a in answers]
    return {**counts, "latency_s_p50": percentile(latency, 0.5), "latency_s_p90": percentile(latency, 0.9)}


def read_orders(run_dir: Path) -> dict[int, dict[str, object]]:
    orders = {}
    for path in (run_dir / "orders").glob("*.json"):
        if not path.name.endswith(".closed.json"):
            order = json.loads(path.read_text(encoding="utf-8"))
            orders[int(order["id"])] = order
    return orders


def order_naming(finding: Event, orders: dict[int, dict[str, object]]) -> int | None:
    """The first order whose text names the commit a failed review report is about, or None."""
    match = REVIEW_PATH.search(str(finding.get("findings", "")))
    if match is None:
        return None
    return next((oid for oid, order in orders.items() if match.group(1) in json.dumps(order)), None)


def minutes_after_done(events: list[Event]) -> list[float]:
    """For each failed check, minutes since the `iteration_done` before it."""
    minutes: list[float] = []
    last_done: float | None = None
    for event in events:
        last_done = epoch(str(event["at"])) if event["type"] == "iteration_done" else last_done
        if event["type"] == "workflow_check_failed" and last_done is not None:
            minutes.append((epoch(str(event["at"])) - last_done) / 60)
    return minutes


def review_stats(events: list[Event], orders: dict[int, dict[str, object]]) -> dict[str, object]:
    """Ship-review failures, how many an order acted on, and how long until that order closed."""
    closed = {int(e["id"]): epoch(str(e["at"])) for e in events if e["type"] == "order_closed"}
    failed = [e for e in events if e["type"] == "workflow_check_failed"]
    named = [(finding, order_naming(finding, orders)) for finding in failed]
    acted = [(finding, oid) for finding, oid in named if oid is not None]
    lags = [(closed[oid] - epoch(str(finding["at"]))) / 3600 for finding, oid in acted if oid in closed]
    return {
        "check_failed": len(failed),
        "acted_on_by_order": len(acted),
        "review_min_after_done_p50": percentile(minutes_after_done(events), 0.5),
        "fix_lag_h_p50": percentile(lags, 0.5),
        "fix_lag_h_p90": percentile(lags, 0.9),
    }


def pause_hours(events: list[Event], max_gap_s: float = 1800) -> dict[str, float]:
    """Hours preflight was held by `autopilot pause`, split by whether the pause reason names a device.

    Consecutive `preflight_wait` events (logged every few minutes while held) are summed; a gap over
    `max_gap_s` starts a new hold. The split reads only the pause reason, a short text the orchestrator wrote.
    """
    held: collections.Counter[str] = collections.Counter()
    previous: dict[str, float] = {}
    for event in events:
        reason = str(event.get("reason", ""))
        if event["type"] != "preflight_wait" or not reason.startswith("paused:"):
            continue
        kind = "device" if DEVICE.search(reason) else "other"
        now = epoch(str(event["at"]))
        if kind in previous and now - previous[kind] <= max_gap_s:
            held[kind] += (now - previous[kind]) / 3600
        previous[kind] = now
    return {kind: round(hours, 1) for kind, hours in held.items()}


def intervention_stats(events: list[Event], orders: dict[int, dict[str, object]]) -> dict[str, object]:
    """Counts only what is exact: orders, orders citing a ship-review report by path, steers, pause hours.

    Keyword counts over order or steer text were tried and dropped: read by hand, they matched words used in
    passing (an Android app's orders mention devices constantly), not what the order was about.
    """
    texts = [str(o.get("text", "")) for o in orders.values()]
    return {
        "orders": len(texts),
        "orders_citing_review_report": sum(bool(REVIEW_PATH.search(t)) for t in texts),
        "steers": sum(e["type"] == "turn_steered" for e in events),
        "pause_hours": pause_hours(events),
    }


def row_ageing(events: list[Event]) -> list[dict[str, object]]:
    """The three rows that took the most iterations, with the hours between their first and last iteration."""
    iterations: collections.Counter[str] = collections.Counter()
    first: dict[str, float] = {}
    last: dict[str, float] = {}
    for event in events:
        if event["type"] != "iteration_started":
            continue
        row = str(event.get("row"))
        iterations[row] += 1
        first.setdefault(row, epoch(str(event["at"])))
        last[row] = epoch(str(event["at"]))
    return [{"row": r, "iterations": n, "span_h": round((last[r] - first[r]) / 3600, 1)} for r, n in iterations.most_common(3)]


def halt_reasons(events: list[Event]) -> dict[str, int]:
    """How many times the loop halted, by the halt's message. Example: `{"halted: cancelled": 2}`."""
    return dict(collections.Counter(str(e.get("message") or e.get("reason") or e.get("why")) for e in events if e["type"] == "loop_halted"))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("repos", nargs="+", type=Path)
    parser.add_argument("--since", default="2026-12-01")
    parser.add_argument("--until", default="9999", help="ISO time; ignore events after it, to pin a snapshot")
    args = parser.parse_args()
    for repo in args.repos:
        _, run_dir = workflow_paths(repo)
        events = [e for e in read_journal(run_dir) if args.since <= str(e.get("at", "")) <= args.until]
        orders = read_orders(run_dir)
        print(json.dumps({
            "repo": repo.name,
            "questions": question_stats(events),
            "reviews": review_stats(events, orders),
            "interventions": intervention_stats(events, orders),
            "slowest_rows": row_ageing(events),
            "halts": halt_reasons(events),
        }))


if __name__ == "__main__":
    main()
