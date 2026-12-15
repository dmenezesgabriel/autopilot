"""Shared, read-only helpers for the evidence scripts: journals, transcripts and a repository's autopilot.yaml.

Every script in this folder only reads. Paths are arguments, so nothing here names a machine or a repository.
"""

from __future__ import annotations

import gzip
import json
import re
from datetime import datetime
from pathlib import Path
from typing import IO, Iterator

Event = dict[str, object]


def epoch(stamp: str) -> float:
    """Seconds since the epoch for an ISO-8601 journal stamp. Example: `epoch("2026-12-15T05:31:32.872Z")`."""
    return datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp()


def percentile(values: list[float], fraction: float) -> float | None:
    """Nearest-rank percentile of `values`, or None when empty. Example: `percentile([1, 2, 3], 0.5) == 2`."""
    if not values:
        return None
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(fraction * len(ordered)))]


def read_journal(run_dir: Path) -> list[Event]:
    """Every event of `<run_dir>/events.jsonl` in order, skipping lines that do not parse."""
    events: list[Event] = []
    with (run_dir / "events.jsonl").open(encoding="utf-8", errors="replace") as handle:
        for line in handle:
            try:
                events.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return events


def open_transcript(path: Path) -> IO[str]:
    """A transcript as text, whether gzipped (`.jsonl.gz`) or not."""
    if path.suffix == ".gz":
        return gzip.open(path, "rt", encoding="utf-8", errors="replace")
    return path.open(encoding="utf-8", errors="replace")


def transcript_updates(path: Path) -> Iterator[dict[str, object]]:
    """The ACP `session/update` payloads of one transcript, in the order the loop recorded them."""
    with open_transcript(path) as handle:
        for line in handle:
            try:
                frame = json.loads(json.loads(line)["line"])
            except (json.JSONDecodeError, KeyError, TypeError):
                continue
            update = (frame.get("params") or {}).get("update")
            if isinstance(update, dict):
                yield update


def workflow_paths(repo_root: Path) -> tuple[Path, Path]:
    """(backlog file, run dir) named by the repository's autopilot.yaml, with autopilot's defaults when unset."""
    text = (repo_root / "autopilot.yaml").read_text(encoding="utf-8") if (repo_root / "autopilot.yaml").exists() else ""
    run_dir = re.search(r"^run_dir:\s*(\S+)", text, re.M)
    backlog = re.search(r"^backlog:\s*\n(?:\s+.*\n)*?\s+file:\s*(\S+)", text, re.M)
    return (
        repo_root / (backlog.group(1) if backlog else "docs/backlog.md"),
        repo_root / (run_dir.group(1) if run_dir else ".autopilot-run"),
    )
