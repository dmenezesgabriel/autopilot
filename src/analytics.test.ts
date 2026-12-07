import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  analyzeJournal,
  formatModelReport,
  formatRowReport,
  formatStatusHealth,
  parseSince,
} from "./analytics.ts";
import type { JournalEvent } from "./journal-summary.ts";

const NOW = Date.parse("2026-12-07T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();

function iterEvents(opts: {
  startMs: number;
  durationMin: number;
  row: string;
  agent?: string;
  model?: string;
  outcome?: "done" | "stalled" | "interrupted" | "open";
  headEnd?: string;
  answers?: number;
  replies?: number;
  compactions?: number;
  hung?: number;
  ordersClosed?: number;
  checkFailed?: boolean;
}): JournalEvent[] {
  const out: JournalEvent[] = [
    { at: iso(opts.startMs), type: "iteration_started", row: opts.row, head: "aaa" },
  ];
  if (opts.agent !== undefined) {
    out.push({ at: iso(opts.startMs + 1000), type: "session_started", sessionId: `s-${opts.startMs}`, agent: opts.agent, model: opts.model ?? null });
  }
  for (let i = 0; i < (opts.answers ?? 0); i += 1) {
    out.push({ at: iso(opts.startMs + 2000 + i * 1000), type: "needs_answer", id: `q-${opts.startMs}-${i}` });
  }
  for (let i = 0; i < (opts.replies ?? 0); i += 1) {
    out.push({ at: iso(opts.startMs + 3000 + i * 1000), type: "needs_reply", id: `r-${opts.startMs}-${i}` });
  }
  for (let i = 0; i < (opts.compactions ?? 0); i += 1) {
    out.push({ at: iso(opts.startMs + 4000 + i * 1000), type: "agent_signal", method: "_cognition.ai/compaction", params: { status: "completed" } });
  }
  for (let i = 0; i < (opts.hung ?? 0); i += 1) {
    out.push({ at: iso(opts.startMs + 5000 + i * 1000), type: "possibly_hung" });
  }
  const endMs = opts.startMs + opts.durationMin * 60_000;
  const outcome = opts.outcome ?? "done";
  if (outcome !== "open") {
    out.push({ at: iso(endMs), type: `iteration_${outcome}`, head: opts.headEnd ?? `h-${opts.startMs}` });
  }
  for (let i = 0; i < (opts.ordersClosed ?? 0); i += 1) {
    out.push({ at: iso(endMs + 500 + i * 100), type: "order_closed", id: i + 1 });
  }
  if (opts.checkFailed) {
    out.push({ at: iso(endMs + 60_000), type: "workflow_check_failed", findings: `commit ${opts.headEnd ?? `h-${opts.startMs}`} failed review` });
  }
  return out;
}

describe("parseSince", () => {
  it("parses relative duration shorthands m, h, d, w against now", () => {
    assert.equal(parseSince("30m", NOW), NOW - 30 * 60_000);
    assert.equal(parseSince("24h", NOW), NOW - 24 * HOUR);
    assert.equal(parseSince("48h", NOW), NOW - 48 * HOUR);
    assert.equal(parseSince("7d", NOW), NOW - 7 * DAY);
    assert.equal(parseSince("2w", NOW), NOW - 14 * DAY);
  });

  it("parses ISO dates and timestamps", () => {
    assert.equal(parseSince("2026-12-05T00:00:00Z", NOW), Date.parse("2026-12-05T00:00:00Z"));
    assert.equal(parseSince("2026-12-05", NOW), Date.parse("2026-12-05"));
  });

  it("rejects invalid duration or date strings clearly", () => {
    assert.throws(() => parseSince("yesterday", NOW), /--since: expected/);
    assert.throws(() => parseSince("0h", NOW), /--since: expected/);
  });
});

describe("analyzeJournal", () => {
  it("attaches post-iteration order_closed and async workflow_check_failed to the finished iteration", () => {
    const events: JournalEvent[] = [
      ...iterEvents({ startMs: NOW - 3 * HOUR, durationMin: 30, row: "R-1", agent: "devin", model: "swe-2-high", headEnd: "abc1234", ordersClosed: 2, checkFailed: true }),
      ...iterEvents({ startMs: NOW - 2 * HOUR, durationMin: 20, row: "R-2", agent: "devin", model: "swe-2-high", headEnd: "def5678", ordersClosed: 1 }),
    ];

    const result = analyzeJournal(events, { nowMs: NOW });

    assert.equal(result.byModel.length, 1);
    assert.equal(result.byModel[0]?.model, "devin/swe-2-high");
    assert.equal(result.byModel[0]?.done, 2);
    assert.equal(result.byModel[0]?.revFailPct, 50);
    assert.equal(result.byModel[0]?.cleanPct, 50);
    const r1 = result.byRow.find((r) => r.row === "R-1");
    assert.equal(r1?.ordersClosed, 2);
    assert.equal(r1?.revFail, 1);
  });

  it("tracks model_switched inside an iteration and uses the active model", () => {
    const events: JournalEvent[] = [
      { at: iso(NOW - 2 * HOUR), type: "iteration_started", row: "R-1", head: "a" },
      { at: iso(NOW - 2 * HOUR + 1000), type: "session_started", sessionId: "s1", agent: "claude", model: "sonnet" },
      { at: iso(NOW - 2 * HOUR + 2000), type: "model_switched", to: { agent: "devin", model: "swe-2-high" } },
      { at: iso(NOW - HOUR), type: "iteration_done", head: "b" },
    ];

    const result = analyzeJournal(events, { nowMs: NOW });

    assert.equal(result.byModel[0]?.model, "devin/swe-2-high");
  });

  it("detects review-fail regression, clean-pass drop, ask-churn spike, heavy active row, and high model compaction", () => {
    const events: JournalEvent[] = [];
    // Prior baseline (3–5 days ago): 6 clean iterations, low asks, low compaction
    for (let i = 0; i < 6; i += 1) {
      events.push(...iterEvents({
        startMs: NOW - (4 * DAY) + i * 2 * HOUR,
        durationMin: 25,
        row: "R-THRASH",
        agent: "devin",
        model: "swe-2-high",
        answers: i === 0 ? 1 : 0,
        compactions: 2,
      }));
    }
    // Recent 48h: 6 iterations on a heavy model with high compactions, high asks, and 50% review-fail
    for (let i = 0; i < 6; i += 1) {
      events.push(...iterEvents({
        startMs: NOW - 24 * HOUR + i * 2 * HOUR,
        durationMin: 90,
        row: "R-THRASH",
        agent: "devin",
        model: "swe-2-1-high",
        answers: 2,
        compactions: 15,
        checkFailed: i < 3,
      }));
    }
    // Open iteration on the thrashing row (making 13 total iterations on R-THRASH)
    events.push(...iterEvents({ startMs: NOW - 30 * 60_000, durationMin: 10, row: "R-THRASH", agent: "devin", model: "swe-2-1-high", outcome: "open" }));

    const result = analyzeJournal(events, { nowMs: NOW });

    assert.ok(result.alerts.some((a) => /review-fail regression: 0% -> 50%/.test(a)), `alerts: ${result.alerts.join("; ")}`);
    assert.ok(result.alerts.some((a) => /clean-pass drop: 100% -> 50%/.test(a)), `alerts: ${result.alerts.join("; ")}`);
    assert.ok(result.alerts.some((a) => /ask-churn spike/.test(a)), `alerts: ${result.alerts.join("; ")}`);
    assert.ok(result.alerts.some((a) => /active row R-THRASH heavy load/.test(a)), `alerts: ${result.alerts.join("; ")}`);
    assert.ok(result.alerts.some((a) => /high compaction on devin\/swe-2-1-high: 15\.0 compactions\/iter/.test(a)), `alerts: ${result.alerts.join("; ")}`);
  });

  it("filters byModel and byRow by sinceMs while formatting readable tables", () => {
    const events: JournalEvent[] = [
      ...iterEvents({ startMs: NOW - 10 * DAY, durationMin: 60, row: "OLD-ROW", agent: "claude", model: "opus" }),
      ...iterEvents({ startMs: NOW - 12 * HOUR, durationMin: 30, row: "NEW-ROW", agent: "devin", model: "swe-2-high", ordersClosed: 1 }),
    ];

    const sliced = analyzeJournal(events, { sinceMs: NOW - 48 * HOUR, nowMs: NOW });
    assert.deepEqual(sliced.byModel.map((m) => m.model), ["devin/swe-2-high"]);
    assert.deepEqual(sliced.byRow.map((r) => r.row), ["NEW-ROW"]);

    const modelText = formatModelReport(sliced);
    assert.match(modelText, /devin\/swe-2-high/);
    assert.doesNotMatch(modelText, /claude\/opus/);

    const rowText = formatRowReport(sliced);
    assert.match(rowText, /NEW-ROW/);
    assert.doesNotMatch(rowText, /OLD-ROW/);
  });

  it("emits compact status health lines only when active row has >= 2 iters or drift alerts exist", () => {
    const small = analyzeJournal(
      iterEvents({ startMs: NOW - HOUR, durationMin: 15, row: "R-1", agent: "devin", outcome: "open" }),
      { nowMs: NOW },
    );
    assert.deepEqual(formatStatusHealth(small), []);

    const multi = analyzeJournal([
      ...iterEvents({ startMs: NOW - 3 * HOUR, durationMin: 60, row: "R-2", agent: "devin", answers: 2, ordersClosed: 1 }),
      ...iterEvents({ startMs: NOW - 30 * 60_000, durationMin: 10, row: "R-2", agent: "devin", outcome: "open" }),
    ], { nowMs: NOW });
    const lines = formatStatusHealth(multi);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /^row R-2 load: 2 iters \(1\.\d+h\), 2 asks, 0 replies, 0 rev-fail, 1 orders closed$/);
  });
});
