import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Mailbox, nextAskNumber } from "./mailbox.ts";
import { FakeClock, FakeMailboxFiles } from "./testing/fake-mailbox.ts";
import {
  assertContains,
  assertContainsEqual,
  assertPartial,
} from "./testing/assertions.ts";

const TIMING = { pollMs: 1_000, overdueAfterMs: 5_000, defaultAfterMs: 10_000 };
const QUESTIONS = [
  {
    header: "Library",
    question: "Which library?",
    options: [{ label: "zod" }, { label: "valibot (Recommended)" }],
  },
];

describe("Mailbox.askQuestions", () => {
  it("returns the orchestrator's answer as soon as its file appears", async () => {
    const files = new FakeMailboxFiles();
    const clock = new FakeClock((now) => {
      if (now >= 2_000) files.answers.set("q1", { answer: ["zod"] });
    });

    const answers = await new Mailbox(files, clock, TIMING).askQuestions(
      QUESTIONS,
    );

    assert.deepEqual(answers, ["zod"]);
    assert.deepEqual(files.eventTypes(), ["needs_answer", "answer_received"]);
    assert.equal(files.answers.has("q1"), false);
  });

  it("journals the decision with the reason the orchestrator gave", async () => {
    const files = new FakeMailboxFiles();
    const clock = new FakeClock(() =>
      files.answers.set("q1", { answer: ["zod"], why: "ADR-0004" }),
    );

    await new Mailbox(files, clock, TIMING).askQuestions(QUESTIONS);

    assertContainsEqual(files.events, {
      type: "answer_received",
      id: "q1",
      answer: ["zod"],
      why: "ADR-0004",
    });
  });

  it("flags the question overdue, then defaults to the Recommended option at the deadline", async () => {
    const files = new FakeMailboxFiles();
    const clock = new FakeClock();

    const answers = await new Mailbox(files, clock, TIMING).askQuestions(
      QUESTIONS,
    );

    assert.deepEqual(answers, ["valibot (Recommended)"]);
    assert.deepEqual(files.eventTypes(), [
      "needs_answer",
      "needs_answer_overdue",
      "answer_defaulted",
    ]);
  });

  it("defaults to the first option when none is marked Recommended", async () => {
    const files = new FakeMailboxFiles();
    const questions = [
      {
        header: "H",
        question: "Q?",
        options: [{ label: "a" }, { label: "b" }],
      },
    ];

    const answers = await new Mailbox(
      files,
      new FakeClock(),
      TIMING,
    ).askQuestions(questions);

    assert.deepEqual(answers, ["a"]);
  });

  it("numbers each question so answers cannot cross", async () => {
    const files = new FakeMailboxFiles();
    const mailbox = new Mailbox(files, new FakeClock(), TIMING);

    await mailbox.askQuestions(QUESTIONS);
    await mailbox.askQuestions(QUESTIONS);

    const ids = files.events
      .filter((e) => e.type === "needs_answer")
      .map((e) => e.id);
    assert.deepEqual(ids, ["q1", "q2"]);
  });
});

describe("Mailbox.askReply", () => {
  it("returns the orchestrator's text and shows it what the agent last said", async () => {
    const files = new FakeMailboxFiles();
    const clock = new FakeClock(() =>
      files.answers.set("r1", { answer: "Use the existing helper." }),
    );

    const reply = await new Mailbox(files, clock, TIMING).askReply(
      "no_commit",
      "Shall I add a helper?",
    );

    assert.equal(reply, "Use the existing helper.");
    assertContains(files.eventTypes(), "reply_received");
    assertPartial(files.events[0], {
      type: "needs_reply",
      why: "no_commit",
      lastMessage: "Shall I add a helper?",
    });
  });

  it("sends the fixed nudge for the reason when nobody answers", async () => {
    const files = new FakeMailboxFiles();

    const reply = await new Mailbox(files, new FakeClock(), TIMING).askReply(
      "plan_not_exited",
      "",
    );

    assertContains(reply, "exit_plan_mode");
    assertContains(files.eventTypes(), "reply_defaulted");
  });

  it("freezes overdue and default timeouts while paused, then still delivers a reply when it arrives", async () => {
    const files = new FakeMailboxFiles();
    let paused = true;
    const clock = new FakeClock((now) => {
      // Stays paused well past defaultAfterMs (60s in TIMING), then replies while still paused.
      if (now >= 5 * 60_000) files.answers.set("r1", { answer: "tablet is back, continue" });
    });

    const reply = await new Mailbox(files, clock, TIMING, 1, async () => paused).askReply(
      "no_commit",
      "Waiting for tablet.",
    );

    assert.equal(reply, "tablet is back, continue");
    assert.equal(files.eventTypes().includes("needs_answer_overdue"), false);
    assert.equal(files.eventTypes().includes("reply_defaulted"), false);
  });
});

describe("ask ids stay unique for the life of a run directory", () => {
  it("starts after the highest id the journal holds, across questions and replies", () => {
    const events = [
      { type: "needs_answer", id: "q1" },
      { type: "needs_answer", id: "q4" },
      { type: "needs_reply", id: "r2" },
      { type: "answer_received", id: "q9" },
    ];

    assert.equal(nextAskNumber(events), 5);
  });

  it("starts at 1 for a journal with no ask, and ignores an id it cannot read", () => {
    assert.equal(nextAskNumber([]), 1);
    assert.equal(nextAskNumber([{ type: "needs_answer", id: "weird" }]), 1);
  });

  it("asks under the number it was given, so a restart does not reuse q1", async () => {
    const files = new FakeMailboxFiles();
    const clock = new FakeClock(() => files.answers.set("q5", { answer: ["zod"] }));

    await new Mailbox(files, clock, TIMING, 5).askQuestions(QUESTIONS);

    assertContainsEqual(files.events, { type: "needs_answer", id: "q5", questions: QUESTIONS });
  });

  it("does not take an answer left for an id of an earlier process as the answer to a new question", async () => {
    const files = new FakeMailboxFiles();
    files.answers.set("q1", { answer: ["zod"] });
    const clock = new FakeClock((now) => {
      if (now >= 2_000) files.answers.set("q2", { answer: ["valibot (Recommended)"] });
    });

    const answers = await new Mailbox(files, clock, TIMING, 2).askQuestions(QUESTIONS);

    assert.deepEqual(answers, ["valibot (Recommended)"]);
  });
});

describe("answer timeout policy", () => {
  it("waits past defaultAfterMs when policy is wait, emitting needs_answer_overdue once and never answer_defaulted", async () => {
    const files = new FakeMailboxFiles();
    const clock = new FakeClock((now) => {
      if (now >= TIMING.defaultAfterMs * 3) {
        files.answers.set("q1", { answer: ["zod"], why: "human replied late" });
      }
    });

    const answers = await new Mailbox(
      files,
      clock,
      TIMING,
      1,
      async () => false,
      () => "wait",
    ).askQuestions(QUESTIONS);

    assert.deepEqual(answers, ["zod"]);
    assert.deepEqual(files.eventTypes(), [
      "needs_answer",
      "needs_answer_overdue",
      "answer_received",
    ]);
  });

  it("keeps the default timeout for replies even when question policy is wait", async () => {
    const files = new FakeMailboxFiles();

    const reply = await new Mailbox(
      files,
      new FakeClock(),
      TIMING,
      1,
      async () => false,
      () => "wait",
    ).askReply("no_commit", "Shall I commit?");

    assert.match(reply, /commit/i);
    assert.deepEqual(files.eventTypes(), [
      "needs_reply",
      "needs_answer_overdue",
      "reply_defaulted",
    ]);
  });

  it("reads the policy on each ask so a workflow reload takes effect on the next question", async () => {
    const files = new FakeMailboxFiles();
    let policy: "default" | "wait" = "default";
    const clock = new FakeClock((now) => {
      if (now >= TIMING.defaultAfterMs * 3 && policy === "wait") {
        files.answers.set("q2", { answer: ["zod"] });
      }
    });
    const mailbox = new Mailbox(
      files,
      clock,
      TIMING,
      1,
      async () => false,
      () => policy,
    );

    const first = await mailbox.askQuestions(QUESTIONS);
    policy = "wait";
    const second = await mailbox.askQuestions(QUESTIONS);

    assert.deepEqual(first, ["valibot (Recommended)"]);
    assert.deepEqual(second, ["zod"]);
    assert.deepEqual(files.eventTypes(), [
      "needs_answer",
      "needs_answer_overdue",
      "answer_defaulted",
      "needs_answer",
      "needs_answer_overdue",
      "answer_received",
    ]);
  });
});
