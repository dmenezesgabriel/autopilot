"""Tests for the evidence scripts' pure classifiers. Run: python3 -I -m unittest discover -s scripts/evidence"""

from __future__ import annotations

import re
import unittest

from agent_usage import fold_session, limits_answered_by_switch, repo_summary, switches
from evidence_common import percentile
from journal_stats import answer_choice, halt_reasons, pair_answers
from orchestrator_threads import HumanMessage, broadcasts, defaulted_asks, kind_costs, message_kind, wake_mechanism
from transcript_gates import GATE_DEFAULT, ToolCall, classify_commit

QUESTION = {"questions": [{"options": [{"label": "Split (Recommended)"}, {"label": "Keep"}]}]}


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

    def test_counts_halts_by_message(self) -> None:
        events = [{"type": "loop_halted", "message": "halted: cancelled"}, {"type": "loop_halted", "message": "halted: cancelled"}, {"type": "loop_started"}]
        self.assertEqual(halt_reasons(events), {"halted: cancelled": 2})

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

    def test_counts_a_run_once_per_kind_and_messages_per_client(self) -> None:
        messages = [HumanMessage(0, "t1", "r1", "web", "status"), HumanMessage(1, "t1", "r1", "mobile", "status"), HumanMessage(2, "t1", "r2", "web", "device")]
        self.assertEqual(kind_costs(messages, {"r1": 5, "r2": 7})["status"], {"messages": 2, "web": 1, "mobile": 1, "input_tokens": 5})

    def test_a_default_is_attended_only_when_a_run_overlaps_its_wait(self) -> None:
        events = [
            {"type": "needs_answer", "id": "q1", "at": "2026-12-01T00:00:00Z"},
            {"type": "answer_defaulted", "id": "q1", "at": "2026-12-01T01:00:00Z"},
            {"type": "needs_reply", "id": "r1", "at": "2026-12-01T05:00:00Z"},
            {"type": "reply_defaulted", "id": "r1", "at": "2026-12-01T06:00:00Z", "why": "no_commit"},
        ]
        q1_start = 1796083200.0  # 2026-12-01T00:00:00Z
        found = defaulted_asks(events, [(q1_start + 100, q1_start + 200)])
        self.assertEqual([(f["type"], f["orchestrator_ran"]) for f in found], [("answer_defaulted", True), ("reply_defaulted", False)])

    def test_a_broadcast_spans_two_threads_inside_the_window(self) -> None:
        messages = [HumanMessage(0, "t1", "r1", "web", "status"), HumanMessage(60, "t2", "r2", "web", "status"), HumanMessage(5000, "t1", "r3", "web", "status"), HumanMessage(5010, "t1", "r4", "web", "status")]
        self.assertEqual(broadcasts(messages), {"groups": 1, "messages": 2})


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


def _prompt(id_: int) -> dict[str, object]:
    return {"id": id_, "method": "session/prompt", "params": {}}


def _result(id_: int, usage: dict[str, int]) -> dict[str, object]:
    return {"id": id_, "result": {"stopReason": "end_turn", "usage": usage}}


def _agent(name: str) -> dict[str, object]:
    return {"id": 1, "result": {"agentInfo": {"name": name}, "sessionId": "s1"}}


def _model(value: str) -> dict[str, object]:
    return {"method": "session/set_config_option", "params": {"configId": "model", "value": value}}


def _update(update: dict[str, object]) -> dict[str, object]:
    return {"method": "session/update", "params": {"update": update}}


class AgentUsageTest(unittest.TestCase):
    def test_a_prompts_tokens_and_time_go_to_the_model_it_ran_on(self) -> None:
        frames = [(0, _agent("OpenCode")), (0, _model("go")), (10, _prompt(5)), (40, _result(5, {"inputTokens": 3})), (50, _model("alt")), (60, _prompt(6)), (70, _result(6, {"inputTokens": 4}))]
        usage = fold_session(iter(frames))
        self.assertEqual((usage.harness, usage.tokens["go"]["inputTokens"], usage.tokens["alt"]["inputTokens"]), ("opencode", 3, 4))
        self.assertEqual(dict(usage.turn_ms), {"go": 30, "alt": 10})

    def test_devin_tokens_sum_its_calls_once_each_and_ignore_the_prompts_last_call_usage(self) -> None:
        call = _update({"sessionUpdate": "usage_update", "used": 9, "_meta": {"cognition.ai/inputTokens": 100, "cognition.ai/outputTokens": 2}})
        frames = [(0, _agent("affogato")), (1, _prompt(5)), (2, call), (2, call), (3, call), (4, _result(5, {"inputTokens": 100}))]
        usage = fold_session(iter(frames))
        self.assertEqual(usage.tokens["default"]["inputTokens"], 200)
        self.assertEqual(usage.prompts_with_usage["default"], 1)

    def test_names_skills_from_claude_raw_input_and_opencodes_later_update(self) -> None:
        frames = [
            (0, _update({"sessionUpdate": "tool_call", "toolCallId": "a", "rawInput": {"skill": "tdd"}})),
            (1, _update({"sessionUpdate": "tool_call", "toolCallId": "b", "title": "skill", "rawInput": {}})),
            (2, _update({"sessionUpdate": "tool_call_update", "toolCallId": "b", "rawInput": {"id": "prove"}})),
            (3, _update({"sessionUpdate": "tool_call_update", "toolCallId": "c", "rawInput": {"id": "not-a-skill"}})),
        ]
        self.assertEqual(dict(fold_session(iter(frames)).skills), {"tdd": 1, "prove": 1})

    def test_claude_cost_is_the_last_running_total(self) -> None:
        frames = [(0, _update({"sessionUpdate": "usage_update", "cost": {"amount": 0.5}})), (1, _update({"sessionUpdate": "usage_update", "cost": {"amount": 1.25}}))]
        self.assertEqual(fold_session(iter(frames)).cost_usd, 1.25)

    def test_a_limit_followed_at_once_by_a_switch_did_not_sleep(self) -> None:
        events = [
            {"type": "rate_limited", "at": "2026-12-19T15:29:29.285Z"},
            {"type": "model_switched", "at": "2026-12-19T15:29:29.286Z", "from": {"model": "go"}, "to": {"model": "alt"}, "why": "limit"},
            {"type": "rate_limited", "at": "2026-12-19T16:00:00.000Z"},
            {"type": "turn_started", "at": "2026-12-19T17:00:00.000Z"},
        ]
        self.assertEqual(limits_answered_by_switch(events), 1)
        self.assertEqual(dict(switches(events)), {"go -> alt | limit": 1})

    def test_summary_keys_figures_by_harness_and_model(self) -> None:
        frames = [(0, _agent("OpenCode")), (0, _model("go")), (1, _prompt(5)), (2, _result(5, {"inputTokens": 2_000_000}))]
        summary = repo_summary([fold_session(iter(frames))], [])
        self.assertEqual(summary["tokens_M"], {"opencode|go": {"inputTokens": 2.0}})
        self.assertEqual(summary["prompts_with_usage"], {"opencode|go": [1, 1]})


if __name__ == "__main__":
    unittest.main()
