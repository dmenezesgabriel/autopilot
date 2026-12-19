"""Tokens, turn time, skills and Claude cost per harness and model, and fallback switches, from transcripts and journals.

Usage: python3 -I scripts/evidence/agent_usage.py <repo-root>... [--since 2026-11-01] [--until 2026-12-19T23:59]
Prints one JSON object per repository, then a `fleet` line summing tokens per harness and model across them:
loops share accounts, so a plan's use is the sum over repositories. Model is the last `session/set_config_option`
model of the session; a session that never set one is `default`.

Each harness reports tokens differently, measured on 2026-12-19:
- opencode and Claude: a prompt's result carries that prompt's `usage` (Claude's `cost` is a running session total).
- Devin: a prompt's result `usage` is only its last model call (147k of a turn whose calls sum to 34.6M input), so
  tokens are summed over its `usage_update` frames, each sent twice (deduplicated as `src/transcript-stats.ts` does).
- Devin's `inputTokens` include its cached reads; opencode's and Claude's do not. Compare fresh input across
  harnesses as Devin's `inputTokens - cachedReadTokens`.
"""

from __future__ import annotations

import argparse
import collections
import json
import sys
from pathlib import Path
from typing import Iterator

sys.path.insert(0, str(Path(__file__).resolve().parent))
from evidence_common import Event, epoch, open_transcript, read_journal, workflow_paths  # noqa: E402

TOKEN_KEYS = ("inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens")
DEVIN_KEYS = {"cognition.ai/inputTokens": "inputTokens", "cognition.ai/outputTokens": "outputTokens", "cognition.ai/cachedReadTokens": "cachedReadTokens"}
HARNESS_NAMES = {"OpenCode": "opencode", "@agentclientprotocol/claude-agent-acp": "claude", "affogato": "devin"}

Frame = tuple[int, dict[str, object]]


class SessionUsage:
    """What one transcript says: tokens, prompts and turn time per model, skills invoked, Claude's cost."""

    def __init__(self) -> None:
        self.harness = "unknown"
        self.session_id: str | None = None
        self.model = "default"
        self.tokens: dict[str, collections.Counter[str]] = collections.defaultdict(collections.Counter)
        self.prompts: collections.Counter[str] = collections.Counter()
        self.prompts_with_usage: collections.Counter[str] = collections.Counter()
        self.turn_ms: collections.Counter[str] = collections.Counter()
        self.skills: collections.Counter[str] = collections.Counter()
        self.cost_usd: float | None = None


def transcript_frames(path: Path) -> Iterator[Frame]:
    """(epoch ms, decoded ACP frame) for every frame of a transcript, skipping lines that do not parse."""
    with open_transcript(path) as handle:
        for line in handle:
            try:
                outer = json.loads(line)
                yield int(outer["at"]), json.loads(outer["line"])
            except (json.JSONDecodeError, KeyError, TypeError, ValueError):
                continue


def fold_session(frames: Iterator[Frame]) -> SessionUsage:
    """Folds one transcript's frames. Example: `fold_session(transcript_frames(Path("acp-….jsonl.gz"))).tokens`."""
    usage = SessionUsage()
    pending: dict[object, tuple[int, str]] = {}
    state = {"skill_calls": set(), "devin_seen": set()}
    for at_ms, frame in frames:
        _read_setup(usage, frame)
        _read_prompt(usage, at_ms, frame, pending)
        _read_update(usage, at_ms, frame, state)
    return usage


def _read_setup(usage: SessionUsage, frame: dict[str, object]) -> None:
    result = frame.get("result")
    params = frame.get("params")
    if isinstance(result, dict) and isinstance(result.get("agentInfo"), dict):
        name = str(result["agentInfo"].get("name", "unknown"))
        usage.harness = HARNESS_NAMES.get(name, name)
    if isinstance(result, dict) and isinstance(result.get("sessionId"), str):
        usage.session_id = usage.session_id or result["sessionId"]
    if frame.get("method") == "session/set_config_option" and isinstance(params, dict) and params.get("configId") == "model":
        usage.model = str(params.get("value"))


def _read_prompt(usage: SessionUsage, at_ms: int, frame: dict[str, object], pending: dict[object, tuple[int, str]]) -> None:
    if frame.get("method") == "session/prompt":
        pending[frame.get("id")] = (at_ms, usage.model)
        usage.prompts[usage.model] += 1
        return
    result = frame.get("result")
    if not isinstance(result, dict) or "stopReason" not in result or frame.get("id") not in pending:
        return
    started_ms, model = pending.pop(frame.get("id"))
    usage.turn_ms[model] += at_ms - started_ms
    if isinstance(result.get("usage"), dict):
        usage.prompts_with_usage[model] += 1
        if usage.harness != "devin":
            usage.tokens[model].update({k: int(result["usage"].get(k) or 0) for k in TOKEN_KEYS})


def _read_update(usage: SessionUsage, at_ms: int, frame: dict[str, object], state: dict[str, set[object]]) -> None:
    params = frame.get("params")
    update = params.get("update") if isinstance(params, dict) else None
    if not isinstance(update, dict):
        return
    if update.get("sessionUpdate") == "usage_update":
        _read_usage_update(usage, at_ms, update, state["devin_seen"])
    _read_skill(usage, update, state["skill_calls"])


def _read_usage_update(usage: SessionUsage, at_ms: int, update: dict[str, object], seen: set[object]) -> None:
    cost = update.get("cost")
    if isinstance(cost, dict) and isinstance(cost.get("amount"), (int, float)) and cost["amount"]:
        usage.cost_usd = float(cost["amount"])
    meta = update.get("_meta")
    key = (at_ms, update.get("used"))
    if not isinstance(meta, dict) or "cognition.ai/inputTokens" not in meta or key in seen:
        return
    seen.add(key)
    usage.tokens[usage.model].update({ours: int(meta.get(theirs) or 0) for theirs, ours in DEVIN_KEYS.items()})


def _read_skill(usage: SessionUsage, update: dict[str, object], skill_calls: set[object]) -> None:
    """Claude and Devin name the skill in `rawInput.skill`; opencode titles the call `skill` and names it in `rawInput.id` later."""
    raw = update.get("rawInput") if isinstance(update.get("rawInput"), dict) else {}
    call = update.get("toolCallId")
    if update.get("sessionUpdate") == "tool_call" and update.get("title") == "skill":
        skill_calls.add(call)
    name = raw.get("skill") or (raw.get("id") if call in skill_calls else None)
    if name and update.get("sessionUpdate") in ("tool_call", "tool_call_update"):
        skill_calls.discard(call)
        usage.skills[str(name)] += 1


def switches(events: list[Event]) -> collections.Counter[str]:
    """`from -> to | why` for every `model_switched`. Example: `switches(events)["a -> b | limit"]`."""
    return collections.Counter(
        f"{e['from'].get('model')} -> {e['to'].get('model')} | {e.get('why')}"  # type: ignore[union-attr]
        for e in events
        if e.get("type") == "model_switched" and isinstance(e.get("from"), dict) and isinstance(e.get("to"), dict)
    )


def limits_answered_by_switch(events: list[Event], within_s: float = 1.0) -> int:
    """How many `rate_limited` a `model_switched` follows within `within_s`: the loop moved on and did not sleep."""
    answered = 0
    for at, event in enumerate(events):
        if event.get("type") != "rate_limited":
            continue
        following = next((e for e in events[at + 1 :] if e.get("type") != "turn_processes"), None)
        if following and following.get("type") == "model_switched" and epoch(str(following["at"])) - epoch(str(event["at"])) <= within_s:
            answered += 1
    return answered


def _key(harness: str, model: str) -> str:
    return f"{harness}|{model}"


def repo_summary(sessions: list[SessionUsage], events: list[Event]) -> dict[str, object]:
    """One repository's figures: tokens (millions), prompts, turn hours, skills, Claude cost, switches."""
    tokens: dict[str, collections.Counter[str]] = collections.defaultdict(collections.Counter)
    prompts, with_usage, turn_ms, skills = (collections.Counter() for _ in range(4))
    for s in sessions:
        for model, counts in s.tokens.items():
            tokens[_key(s.harness, model)].update(counts)
        prompts.update({_key(s.harness, m): n for m, n in s.prompts.items()})
        with_usage.update({_key(s.harness, m): n for m, n in s.prompts_with_usage.items()})
        turn_ms.update({_key(s.harness, m): n for m, n in s.turn_ms.items()})
        skills.update({_key(s.harness, k): n for k, n in s.skills.items()})
    rate_limited = sum(1 for e in events if e.get("type") == "rate_limited")
    return {
        "sessions": len(sessions),
        "prompts_with_usage": {k: [n, with_usage[k]] for k, n in prompts.items()},
        "tokens_M": {k: {t: round(n / 1e6, 2) for t, n in c.items() if n} for k, c in tokens.items()},
        "turn_hours": {k: round(n / 3.6e6, 1) for k, n in turn_ms.items()},
        "claude_cost_usd": round(sum(s.cost_usd or 0 for s in sessions if s.harness == "claude"), 2),
        "sessions_with_a_skill": sum(1 for s in sessions if s.skills),
        "top_skills": dict(skills.most_common(10)),
        "switches": dict(switches(events)),
        "rate_limited": rate_limited,
        "rate_limited_answered_by_switch": limits_answered_by_switch(events),
    }


def _in_window(path: Path, since: str, until: str) -> bool:
    stamp = path.name.removeprefix("acp-").split(".jsonl")[0]
    day, _, clock = stamp.partition("T")
    return since <= f"{day}T{clock[:5].replace('-', ':')}" <= until


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("repos", nargs="+", type=Path)
    parser.add_argument("--since", default="2026-11-01")
    parser.add_argument("--until", default="9999")
    args = parser.parse_args()
    fleet: dict[str, collections.Counter[str]] = collections.defaultdict(collections.Counter)
    for repo in args.repos:
        run_dir = workflow_paths(repo)[1]
        events = [e for e in read_journal(run_dir) if args.since <= str(e.get("at", "")) <= args.until]
        files = [p for p in sorted(run_dir.glob("acp-*.jsonl*")) if _in_window(p, args.since, args.until)]
        sessions = [fold_session(transcript_frames(p)) for p in files]
        summary = repo_summary(sessions, events)
        for key, counts in summary["tokens_M"].items():  # type: ignore[union-attr]
            fleet[key].update(counts)
        print(json.dumps({repo.name: summary}), flush=True)
    print(json.dumps({"fleet": {k: {t: round(n, 2) for t, n in c.items()} for k, c in fleet.items()}}))


if __name__ == "__main__":
    main()
