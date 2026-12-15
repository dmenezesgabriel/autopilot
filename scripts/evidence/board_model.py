"""Prototype board read model: each repository's backlog rows in columns, with the loop's live row from its journal.

Usage: python3 -I scripts/evidence/board_model.py <repo-root>... [--json]
Without --json it prints the coverage check SL-007 relies on: how many rows got a column, and which did not.
"""

from __future__ import annotations

import argparse
import collections
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from evidence_common import read_journal, workflow_paths  # noqa: E402

ROW_ID = re.compile(r"`?\b([A-Z]{2,5}-\d{2,4})\b`?")
CELL_SPLIT = re.compile(r"(?<!\\)\|")
LOOP_ENDS = ("loop_halted", "stop", "backlog_exhausted", "loop_signalled")
COLUMN_WORDS = [
    ("done", ("shipped", "done", "closed", "fixed", "superseded", "dropped", "rejected", "wontfix")),
    ("blocked", ("blocked", "waiting", "measure first", "needs evidence", "parked", "deferred")),
    ("backlog", ("open", "queued", "todo", "planned", "partial")),
]


def column_of(state: str) -> str:
    """The board column for a backlog State cell. Example: `column_of("**open ← next**") == "next"`."""
    lowered = state.lower()
    if "next" in lowered:
        return "next"
    return next((col for col, words in COLUMN_WORDS if any(w in lowered for w in words)), "unknown")


def split_cells(line: str) -> list[str]:
    return [cell.strip().replace("\\|", "|") for cell in CELL_SPLIT.split(line.strip().strip("|"))]


def parse_backlog(markdown: str) -> list[dict[str, str]]:
    """Every table row with an id in its first cell and a State or Status column, from any backlog layout."""
    cards: list[dict[str, str]] = []
    state_col: int | None = None
    for line in markdown.splitlines():
        if not line.startswith("|"):
            state_col = None
            continue
        cells = split_cells(line)
        if state_col is None:
            headers = [c.lower().strip("* ") for c in cells]
            state_col = next((i for i, h in enumerate(headers) if h in ("state", "status")), -1)
            continue
        match = ROW_ID.search(cells[0])
        if state_col < 0 or not match or state_col >= len(cells) or set("".join(cells)) <= set("-: "):
            continue
        state = cells[state_col].replace("*", "")
        cards.append({"id": match.group(1), "title": re.sub(r"\*\*|`", "", cells[1])[:120], "state": state[:60], "column": column_of(state)})
    return cards


def live_row(run_dir: Path) -> str | None:
    """The row of the iteration still open at the journal's end, or None when the loop is between iterations."""
    current = None
    for event in read_journal(run_dir):
        kind = str(event["type"])
        ends = kind in LOOP_ENDS or (kind.startswith("iteration_") and kind != "iteration_started")
        current = event.get("row") if kind == "iteration_started" else (None if ends else current)
    return str(current) if current else None


def board(repo: Path) -> dict[str, object]:
    backlog, run_dir = workflow_paths(repo)
    cards = parse_backlog(backlog.read_text(encoding="utf-8"))
    working = live_row(run_dir) if (run_dir / "events.jsonl").exists() else None
    for card in cards:
        card["column"] = "working" if card["id"] == working else card["column"]
    return {"repo": repo.name, "paused": (run_dir / "PAUSE").exists(), "working": working, "cards": cards}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("repos", nargs="+", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    for repo in args.repos:
        model = board(repo)
        if args.json:
            print(json.dumps(model))
            continue
        columns = collections.Counter(c["column"] for c in model["cards"])
        unknown = [(c["id"], c["state"]) for c in model["cards"] if c["column"] == "unknown"]
        print(json.dumps({"repo": model["repo"], "rows": len(model["cards"]), "columns": dict(columns), "working": model["working"], "unclassified": unknown}))


if __name__ == "__main__":
    main()
