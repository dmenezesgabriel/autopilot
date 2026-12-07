import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractDecisions, formatDecisions, searchDecisions } from "./decisions.ts";
import type { JournalEvent } from "./journal-summary.ts";

const EVENTS: JournalEvent[] = [
  { at: "2026-12-01T10:00:00Z", type: "iteration_started", row: "ROW-10", head: "a1" },
  {
    at: "2026-12-01T10:05:00Z",
    type: "needs_answer",
    id: "q1",
    questions: [{ header: "Validation", question: "Use zod or valibot?", options: [{ label: "zod" }, { label: "valibot" }] }],
  },
  {
    at: "2026-12-01T10:06:00Z",
    type: "answer_received",
    id: "q1",
    answer: ["zod"],
    why: "ADR-0004 standardizes on zod for schema validation",
  },
  { at: "2026-12-02T11:00:00Z", type: "iteration_started", row: "ROW-22", head: "a2" },
  {
    at: "2026-12-02T11:10:00Z",
    type: "needs_reply",
    id: "r1",
    why: "no_commit",
    lastMessage: "Device disconnected over adb; cannot run hardware smoke test.",
  },
  {
    at: "2026-12-02T11:12:00Z",
    type: "reply_received",
    id: "r1",
    answer: "Re-run with mock transport and commit; hardware verified on CI.",
    why: "USB cable dropped during tablet test; unit mock suffices for this slice",
  },
  { at: "2026-12-03T12:00:00Z", type: "iteration_started", row: "ROW-10", head: "a3" },
  {
    at: "2026-12-03T12:05:00Z",
    type: "needs_answer",
    id: "q2",
    questions: [{ header: "Timeout", question: "Keep 30s default?", options: [{ label: "yes" }, { label: "no" }] }],
  },
  {
    at: "2026-12-03T12:06:00Z",
    type: "answer_defaulted",
    id: "q2",
    answer: ["yes"],
  },
  {
    at: "2026-12-03T12:15:00Z",
    type: "needs_reply",
    id: "r2",
    why: "no_commit",
    lastMessage: "Tests pass, ready to commit.",
  },
  {
    at: "2026-12-03T12:16:00Z",
    type: "reply_received",
    id: "r2",
    answer: "Commit and advance backlog.",
    why: "All zod validation tests passed",
  },
];

describe("extractDecisions", () => {
  it("pairs answer_received and reply_received with their originating prompt and row, skipping defaulted timeouts", () => {
    const records = extractDecisions(EVENTS);

    assert.equal(records.length, 3);
    assert.equal(records[0]?.id, "q1");
    assert.equal(records[0]?.kind, "answer");
    assert.equal(records[0]?.row, "ROW-10");
    assert.match(records[0]?.prompt ?? "", /Validation: Use zod or valibot\?/);
    assert.equal(records[0]?.why, "ADR-0004 standardizes on zod for schema validation");

    assert.equal(records[1]?.id, "r1");
    assert.equal(records[1]?.kind, "reply");
    assert.equal(records[1]?.row, "ROW-22");
    assert.match(records[1]?.prompt ?? "", /no_commit.*Device disconnected over adb/);
  });
});

describe("searchDecisions", () => {
  it("returns newest decisions first up to --last when no query is given", () => {
    const records = extractDecisions(EVENTS);
    const hits = searchDecisions(records, { last: 2 });

    assert.deepEqual(hits.map((h) => h.id), ["r2", "r1"]);
  });

  it("filters by row case-insensitively", () => {
    const records = extractDecisions(EVENTS);
    const hits = searchDecisions(records, { row: "row-10" });

    assert.deepEqual(hits.map((h) => h.id), ["r2", "q1"]);
  });

  it("ranks query matches by token overlap across prompt, answer, why, and row, breaking ties by recency", () => {
    const records = extractDecisions(EVENTS);

    const adbHits = searchDecisions(records, { query: "adb tablet disconnected" });
    assert.deepEqual(adbHits.map((h) => h.id), ["r1"]);

    const zodHits = searchDecisions(records, { query: "zod schema" });
    assert.equal(zodHits[0]?.id, "q1");
    assert.equal(zodHits[1]?.id, "r2");
  });

  it("formats results and empty states cleanly", () => {
    const records = extractDecisions(EVENTS);
    const text = formatDecisions(searchDecisions(records, { query: "adb" }), { total: records.length, query: "adb" });
    assert.match(text, /decisions \(showing 1 of 3, query="adb"\)/);
    assert.match(text, /\[ROW-22\]/);
    assert.match(text, /why: USB cable dropped/);

    const empty = formatDecisions([], { total: records.length, query: "nonexistent" });
    assert.match(empty, /no matching decisions \(0 of 3 total\)/);
  });
});
