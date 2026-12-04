import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LoopEvent } from "./event-registry.ts";
import { summarizeJournal, type JournalEvent } from "./journal-summary.ts";
import { MAX_RESUMES, resumableOf, resumeToUse, whyNotResume, type Resumable } from "./session-resume.ts";

const at = (type: string, fields: Record<string, unknown> = {}): JournalEvent => ({ at: "2026-12-04T00:00:00.000Z", type, ...fields });
const KILLED: JournalEvent[] = [
  at("loop_started"),
  at("iteration_started", { row: "R-1", head: "abc" }),
  at("session_started", { sessionId: "s-1", agent: "devin", model: "swe", effort: null }),
  at("mode_changed", { mode: "accept-edits" }),
];
const RESUMABLE: Resumable = { sessionId: "s-1", agent: "devin", row: "R-1", head: "abc", mode: "accept-edits", resumes: 0 };

describe("resumableOf", () => {
  it("is the open iteration's session, harness, row, starting head and last mode", () => {
    assert.deepEqual(resumableOf(summarizeJournal(KILLED).open, KILLED), RESUMABLE);
  });

  it("counts how often that session was reopened already", () => {
    const events = [...KILLED, at("session_resumed", { sessionId: "s-1" }), at("session_resumed", { sessionId: "other" })];
    assert.equal(resumableOf(summarizeJournal(events).open, events)?.resumes, 1);
  });

  it("is null when nothing was open, or the loop died before the session started", () => {
    const finished = [...KILLED, at("iteration_done", { head: "def" })];
    const beforeSession = KILLED.slice(0, 2);
    assert.equal(resumableOf(summarizeJournal(finished).open, finished), null);
    assert.equal(resumableOf(summarizeJournal(beforeSession).open, beforeSession), null);
  });

  it("is null for a journal from before iterations recorded their head", () => {
    const old = [at("iteration_started", { row: "R-1" }), ...KILLED.slice(2)];
    assert.equal(resumableOf(summarizeJournal(old).open, old), null);
  });
});

describe("whyNotResume", () => {
  it("lets the same row on the same harness reopen", () => {
    assert.equal(whyNotResume(RESUMABLE, "R-1", "devin"), null);
  });

  it("names the reason for another row, another harness, or one reopened too often", () => {
    assert.equal(whyNotResume(RESUMABLE, "R-2", "devin"), "the next row is R-2, not R-1");
    assert.equal(whyNotResume(RESUMABLE, "R-1", "claude"), "the next session runs on claude, not devin");
    assert.equal(whyNotResume({ ...RESUMABLE, resumes: MAX_RESUMES }, "R-1", "devin"), `it was reopened ${MAX_RESUMES} times already`);
  });
});

describe("resumeToUse", () => {
  it("journals why it starts fresh instead of reopening, and says nothing when there was nothing to reopen", async () => {
    const events: LoopEvent[] = [];
    const emit = async (event: LoopEvent): Promise<void> => void events.push(event);

    assert.equal(await resumeToUse(RESUMABLE, "R-1", "devin", emit), RESUMABLE);
    assert.equal(await resumeToUse(null, "R-1", "devin", emit), null);
    assert.equal(await resumeToUse(RESUMABLE, "R-2", "devin", emit), null);

    assert.deepEqual(events, [{ type: "session_resume_skipped", sessionId: "s-1", why: "the next row is R-2, not R-1" }]);
  });
});
