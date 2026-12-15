"""Did the worker run a gate between its last code edit and each commit? Measured from ACP transcripts.

Usage: python3 -I scripts/evidence/transcript_gates.py <repo-root>... [--since 2026-12] [--until 2026-12-15T12]
Prints one JSON object per repository. Exit codes come from opencode's rawOutput; other harnesses report
none, so their gates count as `gate_exit_unknown`. A commit-time hook is not seen here: a commit with no gate
after its last edit may still have run the repository's pre-commit gate.
"""

from __future__ import annotations

import argparse
import collections
import json
import re
import sys
from dataclasses import dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from evidence_common import transcript_updates, workflow_paths  # noqa: E402

# Broad on purpose: a lint or scan run after the last edit still counts. Narrow it per repository with --gate.
GATE_DEFAULT = (
    r"gradlew|pnpm (run )?(test|check|gate|typecheck|lint|verify)|npm (run )?(test|check|typecheck)|node --test|vitest"
    r"|pytest|unittest|cargo test|detekt|ktlint|ruff|mypy|\btsc\b|eslint|shellcheck|osv-scanner|pre-commit run"
    r"|make (test|check|gate)|\bgate\b"
)
EDIT_COMMAND = re.compile(r"\bsed -i|apply_patch|cat >|tee |perl -pi")
DOC_FILE = re.compile(r"\.(md|txt|json|ya?ml)$")
COMMIT = re.compile(r"\bgit\b[^|;&]*\bcommit\b")


@dataclass
class ToolCall:
    kind: str | None = None
    command: str = ""
    exit_code: int | None = None
    failed: bool = False
    paths: tuple[str, ...] = ()

    def is_code_edit(self) -> bool:
        """An edit to anything but docs and data files; a shell edit counts unless it names a .md file."""
        if self.kind == "edit":
            files = [p for p in self.paths if Path(p).suffix]  # a bare directory (the cwd) says nothing about the file
            return not files or any(not DOC_FILE.search(p) for p in files)
        return bool(EDIT_COMMAND.search(self.command)) and ".md" not in self.command


def read_calls(path: Path) -> list[ToolCall]:
    calls: dict[str, ToolCall] = {}
    for update in transcript_updates(path):
        if update.get("sessionUpdate") not in ("tool_call", "tool_call_update"):
            continue
        call = calls.setdefault(str(update.get("toolCallId")), ToolCall())
        call.kind = str(update.get("kind") or call.kind or "") or None
        raw_input = update.get("rawInput") if isinstance(update.get("rawInput"), dict) else {}
        call.command = str(raw_input.get("command") or call.command or update.get("title") or "")
        call.paths += tuple(str(loc["path"]) for loc in update.get("locations") or [] if isinstance(loc, dict) and loc.get("path"))
        metadata = (update.get("rawOutput") or {}).get("metadata") if isinstance(update.get("rawOutput"), dict) else None
        if isinstance(metadata, dict) and "exit" in metadata:
            call.exit_code = metadata["exit"]
        call.failed = call.failed or update.get("status") == "failed"
    return list(calls.values())


def classify_commit(calls: list[ToolCall], index: int, gate: re.Pattern[str]) -> str:
    """One commit's verification: gate_green, gate_red, gate_exit_unknown, no_gate_after_edit or no_edit_seen."""
    edits = [i for i in range(index) if calls[i].is_code_edit()]
    if not edits:
        return "no_edit_seen"
    gates = [c for c in calls[edits[-1] + 1 : index] if gate.search(c.command)]
    if not gates:
        return "no_gate_after_edit"
    if gates[-1].exit_code is None:
        return "gate_exit_unknown"
    return "gate_green" if gates[-1].exit_code == 0 else "gate_red"


def scan(path: Path, gate: re.Pattern[str]) -> collections.Counter[str]:
    calls = read_calls(path)
    result: collections.Counter[str] = collections.Counter()
    for index, call in enumerate(calls):
        if not COMMIT.search(call.command):
            continue
        if call.failed or call.exit_code not in (None, 0):
            result["commit_failed"] += 1
            continue
        result["commits"] += 1
        result["no_verify"] += "--no-verify" in call.command
        result[classify_commit(calls, index, gate)] += 1
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("repos", nargs="+", type=Path)
    parser.add_argument("--since", default="2026-12", help="transcript name prefix after acp-, e.g. 2026-12")
    parser.add_argument("--gate", default=GATE_DEFAULT, help="regex for a command that counts as a gate run")
    parser.add_argument("--until", default="9999", help="last transcript start to include, as in its name (2026-12-15T12)")
    args = parser.parse_args()
    gate = re.compile(args.gate)
    for repo in args.repos:
        _, run_dir = workflow_paths(repo)
        files = [p for p in sorted(run_dir.glob(f"acp-{args.since}*.jsonl*")) if p.name[4:] <= args.until]
        total: collections.Counter[str] = collections.Counter()
        for path in files:
            total += scan(path, gate)
        print(json.dumps({"repo": repo.name, "transcripts": len(files), **total}))


if __name__ == "__main__":
    main()
