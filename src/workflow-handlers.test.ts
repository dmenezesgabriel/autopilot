import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { answersFirst, givesAnswer, yieldTemplate } from "./workflow-handlers.ts";
import { parseWorkflow } from "./workflow.ts";

const handlers = (on: string) => parseWorkflow(`version: 1\non:\n${on}`, "w.yaml").handlers;

describe("handlers", () => {
  it("reads a handler with a name, conditions and a list of actions, in order", () => {
    const [handler] = handlers(`
  needs_reply:
    - name: stop-waiting
      why: the wait rule says so
      when:
        why: { in: [no_commit, dirty_tree] }
        lastMessage: { matches: "[Ww]ait" }
      do:
        - reply: "Continue. Do not end your turn to wait."
        - run: ["notify-send", "autopilot", "{{why}}"]
`);

    assert.equal(handler?.name, "stop-waiting");
    assert.equal(handler?.why, "the wait rule says so");
    assert.equal(handler?.when.length, 2);
    assert.deepEqual(handler?.actions.map((action) => action.kind), ["reply", "run"]);
  });

  it("names a handler after its event and position when it has no name, and takes one action without a list", () => {
    const [first, second] = handlers(`
  iteration_done:
    - do: { stop: true }
    - do: { use: { harness: claude } }
`);

    assert.equal(first?.name, "iteration_done#0");
    assert.equal(second?.name, "iteration_done#1");
    assert.deepEqual(second?.actions, [{ kind: "use", agent: "claude", model: null, effort: null }]);
  });

  it("reads each way to run a command, with a timeout when given", () => {
    const [handler] = handlers(`
  loop_halted:
    - do:
        - run: ./notify.sh
        - run: { command: [./notify.sh, "{{reason}}"], timeout_seconds: 5 }
`);

    assert.deepEqual(handler?.actions[0], { kind: "run", command: "./notify.sh", timeoutMs: 60_000 });
    assert.deepEqual(handler?.actions[1], { kind: "run", command: ["./notify.sh", "{{reason}}"], timeoutMs: 5_000 });
  });

  it("reads a check in each form a run takes, so its exit 1 is read as findings rather than a broken workflow", () => {
    const [handler] = handlers(`
  iteration_done:
    - do:
        - check: ./review.sh
        - check: { command: [./review.sh, "{{head}}"], timeout_seconds: 1800 }
`);

    assert.deepEqual(handler?.actions[0], { kind: "check", command: "./review.sh", timeoutMs: 60_000 });
    assert.deepEqual(handler?.actions[1], { kind: "check", command: ["./review.sh", "{{head}}"], timeoutMs: 1_800_000 });
  });

  it("reads optional env, cwd, retry, outputs placeholders, and not/any combinators on handlers", () => {
    const [handler] = handlers(`
  iteration_done:
    - name: review-with-opts
      when:
        not: { head: "0000000" }
      do:
        - run:
            command: ["./prep.sh", "{{head}}"]
            cwd: scripts
            env: { MODEL: "fast" }
            retry: { attempts: 3, delay_seconds: 2 }
        - check: ["./review.sh", "{{outputs.report_path}}"]
`);

    assert.deepEqual(handler?.actions[0], {
      kind: "run",
      command: ["./prep.sh", "{{head}}"],
      timeoutMs: 60_000,
      cwd: "scripts",
      env: { MODEL: "fast" },
      retry: { attempts: 3, delayMs: 2_000 },
    });
    assert.deepEqual(handler?.actions[1], {
      kind: "check",
      command: ["./review.sh", "{{outputs.report_path}}"],
      timeoutMs: 60_000,
    });
  });

  it("reads the three ways to answer", () => {
    const [recommended, first, chosen] = handlers(`
  needs_answer:
    - do: { answer: recommended }
    - do: { answer: first }
    - do: { answer: { choose: "^stag" } }
`);

    assert.deepEqual(recommended?.actions, [{ kind: "answer", choice: "recommended" }]);
    assert.deepEqual(first?.actions, [{ kind: "answer", choice: "first" }]);
    assert.equal((chosen?.actions[0] as { choice: { choose: RegExp } }).choice.choose.test("staging"), true);
  });

  it("refuses an event the loop never emits, and the workflow's own records", () => {
    assert.throws(() => handlers("  iteration_dnoe:\n    - do: { stop: true }"), /on\.iteration_dnoe: expected an event name/);
    assert.throws(() => handlers("  workflow_error:\n    - do: { stop: true }"), /workflow_\* events are its own record/);
  });

  it("refuses an action on an event where the loop would never read its result", () => {
    assert.throws(() => handlers("  iteration_done:\n    - do: { answer: first }"), /answer only on needs_answer, got "iteration_done"/);
    assert.throws(() => handlers("  needs_answer:\n    - do: { reply: hello }"), /reply only on needs_reply/);
    assert.throws(() => handlers("  iteration_done:\n    - do: { yield: now }"), /yield only on rate_limited/);
  });

  it("refuses a when or placeholder that names a field the event does not have, listing the ones it has", () => {
    assert.throws(() => handlers("  needs_reply:\n    - when: { reason: x }\n      do: { stop: true }"), /when\.reason: expected a field of needs_reply \(type, at, id, why, lastMessage\), got "reason"/);
    assert.throws(() => handlers("  needs_reply:\n    - do: { reply: 'see {{nothing}}' }"), /\{\{nothing\}\}: expected a field of needs_reply/);
  });

  it("refuses a field placeholder in a shell string, because the agent wrote those fields", () => {
    assert.throws(() => handlers("  needs_reply:\n    - do: { run: 'echo {{lastMessage}}' }"), /a shell text without \{\{field\}\}/);
  });

  it("refuses a handler with no actions, an action it does not know, two actions in one item, and an unknown agent", () => {
    assert.throws(() => handlers("  iteration_done:\n    - when: {}"), /\.do: expected an action or a list of actions/);
    assert.throws(() => handlers("  iteration_done:\n    - do: { explode: true }"), /expected one action: answer, reply, run, check, use, stop, yield/);
    assert.throws(() => handlers("  iteration_done:\n    - do: { stop: true, run: x }"), /expected one action/);
    assert.throws(() => handlers("  iteration_done:\n    - do: { use: { harness: gpt } }"), /use\.harness: expected one of claude, devin, opencode, agy, got "gpt"/);
  });
});

describe("what a handler does", () => {
  const [replies] = handlers(`
  needs_reply:
    - do:
        - run: ["notify-send", "first"]
        - reply: "Continue."
        - stop: true
`);
  const [yields] = handlers(`
  rate_limited:
    - do:
        - yield: "limited until {{wakeAt}}"
`);

  it("says whether it answers its event, so nobody else need", () => {
    assert.equal(replies !== undefined && givesAnswer(replies), true);
    assert.equal(yields !== undefined && givesAnswer(yields), false);
  });

  it("puts its answer or reply before its other actions, keeping the written order of each", () => {
    const split = replies === undefined ? null : answersFirst(replies);
    assert.deepEqual(split?.answers.map((action) => action.kind), ["reply"]);
    assert.deepEqual(split?.rest.map((action) => action.kind), ["run", "stop"]);
  });

  it("gives the reason template of its yield, or null when it has none", () => {
    assert.equal(yields === undefined ? undefined : yieldTemplate(yields), "limited until {{wakeAt}}");
    assert.equal(replies === undefined ? undefined : yieldTemplate(replies), null);
  });
});
