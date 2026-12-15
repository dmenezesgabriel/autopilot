"""Tests for the evidence scripts' pure classifiers. Run: python3 -I -m unittest discover -s scripts/evidence"""

from __future__ import annotations

import re
import unittest

from board_model import column_of, parse_backlog
from evidence_common import percentile
from journal_stats import answer_choice, pair_answers
from orchestrator_threads import message_kind, wake_mechanism
from transcript_gates import GATE_DEFAULT, ToolCall, classify_commit

QUESTION = {"questions": [{"options": [{"label": "Split (Recommended)"}, {"label": "Keep"}]}]}


class BoardModelTest(unittest.TestCase):
    def test_reads_the_next_marker_before_the_state_word(self) -> None:
        self.assertEqual(column_of("**open ← next**"), "next")
        self.assertEqual(column_of("shipped — demo run headless"), "done")
        self.assertEqual(column_of("open (measure first)"), "blocked")
        self.assertEqual(column_of("someday"), "unknown")

    def test_parses_rows_with_escaped_pipes_and_any_state_header(self) -> None:
        markdown = "| ID | Capability | Status |\n|---|---|---|\n| `SL-001` | a \\| b | **open ← next** |\n| SL-002 | c | shipped |\n"
        cards = parse_backlog(markdown)
        self.assertEqual([(c["id"], c["column"]) for c in cards], [("SL-001", "next"), ("SL-002", "done")])
        self.assertEqual(cards[0]["title"], "a | b")


class JournalStatsTest(unittest.TestCase):
    def test_tells_a_kept_recommendation_from_an_override(self) -> None:
        self.assertEqual(answer_choice(QUESTION, ["Split (Recommended)"]), "kept")
        self.assertEqual(answer_choice(QUESTION, ["Keep"]), "other_option")
        self.assertEqual(answer_choice(QUESTION, ["Do both"]), "free_text")
        self.assertEqual(answer_choice({"questions": [{"options": [{"label": "A"}]}]}, ["A"]), "no_recommendation")

    def test_pairs_an_answer_with_the_latest_question_of_its_id(self) -> None:
        events = [
            {"type": "needs_answer", "id": "q1", "at": "2026-11-01T00:00:00Z"},
            {"type": "answer_received", "id": "q1", "at": "2026-11-01T00:00:10Z"},
            {"type": "needs_answer", "id": "q1", "at": "2026-12-01T00:00:00Z"},
            {"type": "answer_received", "id": "q1", "at": "2026-12-01T00:00:20Z"},
        ]
        self.assertEqual([(q["at"], a["at"]) for q, a in pair_answers(events)], [
            ("2026-11-01T00:00:00Z", "2026-11-01T00:00:10Z"),
            ("2026-12-01T00:00:00Z", "2026-12-01T00:00:20Z"),
        ])

    def test_percentile_is_nearest_rank_and_none_when_empty(self) -> None:
        self.assertEqual(percentile([3.0, 1.0, 2.0], 0.5), 2.0)
        self.assertIsNone(percentile([], 0.5))


class OrchestratorThreadsTest(unittest.TestCase):
    def test_does_not_read_install_as_a_stall(self) -> None:
        self.assertEqual(message_kind("make sure worker is not stale"), "liveness")
        self.assertEqual(message_kind("check the components before we install them"), "direction")
        self.assertEqual(message_kind("what were the slices shipped today?"), "status")

    def test_tells_a_background_command_wake_from_a_monitor_wake(self) -> None:
        self.assertEqual(wake_mechanism('Background command "Wait for the next autopilot event" completed'), "background")
        self.assertEqual(wake_mechanism("autopilot loop events (repo)"), "monitor")


class TranscriptGatesTest(unittest.TestCase):
    gate = re.compile(GATE_DEFAULT)

    def test_a_docs_edit_after_the_gate_keeps_the_commit_verified(self) -> None:
        calls = [
            ToolCall(kind="edit", paths=("src/a.ts",)),
            ToolCall(command="pnpm test", exit_code=0),
            ToolCall(kind="edit", paths=("docs/backlog.md",)),
            ToolCall(command="git commit -m x"),
        ]
        self.assertEqual(classify_commit(calls, 3, self.gate), "gate_green")

    def test_a_code_edit_after_the_gate_leaves_the_commit_unverified(self) -> None:
        calls = [ToolCall(command="pnpm test", exit_code=1), ToolCall(kind="edit", paths=("src/a.ts",)), ToolCall(command="git commit -m x")]
        self.assertEqual(classify_commit(calls, 2, self.gate), "no_gate_after_edit")


if __name__ == "__main__":
    unittest.main()
