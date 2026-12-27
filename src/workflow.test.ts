import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { executeModeOf, loadWorkflow, parseWorkflow, WORKFLOW_SCHEMA_VERSION } from "./workflow.ts";

/** A workflow with the schema version stated, as every real file has; `parseRaw` is for the cases about the version itself. */
const parse = (yaml: string) => parseWorkflow(`version: 1\n${yaml}`, "autopilot.yaml");
const parseRaw = (yaml: string) => parseWorkflow(yaml, "autopilot.yaml");

describe("parseWorkflow defaults and sections", () => {
  it("fills every key a repository leaves out with the loop's default", () => {
    const workflow = parse("");

    assert.equal(workflow.prompt, "prompt-execution.md");
    assert.equal(workflow.runDir, ".autopilot-run");
    assert.deepEqual(workflow.backlog, { source: "markdown", file: "docs/backlog.md", marker: "← next" });
    assert.equal(workflow.hostCheck, true);
    assert.equal(workflow.harness, null);
    assert.deepEqual(workflow.harnesses, {});
    assert.equal(workflow.planFollowUp, null);
    assert.deepEqual(workflow.rules, []);
    assert.deepEqual(workflow.leftover, { rules: [], wrappers: [] });
    assert.equal(workflow.limitProbe, "none");
    assert.equal(workflow.fallback, null);
    assert.deepEqual(workflow.handlers, []);
  });

  it("reads a file that holds only its version as the defaults", () => {
    assert.equal(parseRaw("version: 1").prompt, "prompt-execution.md");
  });

  it("reads each section a repository sets", () => {
    const workflow = parse(`
prompt: PROMPT.md
run_dir: scripts/loop/.run
backlog: { file: BACKLOG.md, marker: "**open ← next" }
harness: devin
harnesses:
  claude: { model: sonnet, effort: high, command: /opt/bin/claude-agent-acp }
  devin: { model: swe-2-high }
plan: { follow_up: "/engineering-mode" }
rules:
  - Rule one.
  - Rule two.
preflight:
  wrappers:
    - program: jobq
      ignore_args: [--status]
      hint: stop it with {{pid}}
  leftover:
    - match: '\\b(vite|vitest)\\b'
    - { match: '\\bchrome\\b', also_match: '--headless' }
limits: { probe: cam }
wake: [needs_answer, loop_halted]
`);

    assert.equal(workflow.runDir, "scripts/loop/.run");
    assert.deepEqual(workflow.backlog, { source: "markdown", file: "BACKLOG.md", marker: "**open ← next" });
    assert.equal(workflow.harness, "devin");
    assert.deepEqual(workflow.harnesses["claude"], { model: "sonnet", effort: "high", command: "/opt/bin/claude-agent-acp" });
    assert.deepEqual(workflow.harnesses["devin"], { model: "swe-2-high", effort: null, command: null });
    assert.equal(workflow.planFollowUp, "/engineering-mode");
    assert.deepEqual(workflow.rules, ["Rule one.", "Rule two."]);
    assert.deepEqual(workflow.leftover.wrappers, [{ program: "jobq", ignoreArgs: ["--status"], hint: "stop it with {{pid}}" }]);
    assert.equal(workflow.leftover.rules[0]?.match.test("node vitest run"), true);
    assert.equal(workflow.leftover.rules[1]?.alsoMatch?.test("chrome --headless"), true);
    assert.equal(workflow.limitProbe, "cam");
    assert.deepEqual(workflow.wake, ["needs_answer", "loop_halted"]);
  });

  it("wakes an orchestrator for decisions and escalations unless the workflow says otherwise", () => {
    const wake = parse("").wake;

    assert.ok(wake.includes("needs_reply") && wake.includes("iteration_stalled"));
    assert.equal(wake.includes("iteration_done"), false);
  });

  it("applies +event and -event relative modifiers onto default wake events without dropping defaults", () => {
    const defaults = parse("").wake;
    const added = parse("wake: [+iteration_done]").wake;
    assert.equal(added.length, defaults.length + 1);
    assert.ok(added.includes("iteration_done"));
    for (const event of defaults) assert.ok(added.includes(event), `expected default ${event}`);

    const removed = parse("wake: [-needs_answer_overdue]").wake;
    assert.equal(removed.length, defaults.length - 1);
    assert.equal(removed.includes("needs_answer_overdue"), false);

    assert.deepEqual(parse('wake: "+iteration_done"').wake, added);
    assert.deepEqual(parse("wake: [+iteration_done, -iteration_done]").wake, defaults);
    assert.deepEqual(parse("wake: [+needs_answer]").wake, defaults);
    assert.deepEqual(parse("wake: [-iteration_done]").wake, defaults);
    assert.deepEqual(parse("wake: []").wake, []);
  });

  it("refuses mixed bare and modifier entries, blanks, bare prefixes, and unknown modifier events", () => {
    assert.throws(() => parse("wake: [needs_answer, +iteration_done]"), /cannot mix \+event\/-event modifiers/);
    assert.throws(() => parse('wake: [""]'), /wake: unknown event ""/);
    assert.throws(() => parse('wake: ["+"]'), /wake: unknown event ""/);
    assert.throws(() => parse('wake: ["-"]'), /wake: unknown event ""/);
    assert.throws(() => parse("wake: [+iteration_dnoe]"), /wake: unknown event "iteration_dnoe".*autopilot events/);
  });

  it("takes a single string for rules as one line", () => {
    assert.deepEqual(parse("rules: Only one.").rules, ["Only one."]);
  });
});

describe("parseWorkflow refusals", () => {
  it("names an unknown key and the keys it expected, so a typo never runs a default", () => {
    assert.throws(() => parse("backlg: {}"), /autopilot\.yaml: unknown key "backlg"; expected one of version, prompt/);
    assert.throws(() => parse("backlog: { mark: x }"), /autopilot\.yaml\.backlog: unknown key "mark"; expected one of source, file, marker/);
  });

  it("refuses a value of the wrong shape and quotes it", () => {
    assert.throws(() => parse("limits: { probe: cmd }"), /limits\.probe: expected one of cam, none, got "cmd"/);
    assert.throws(() => parse("rules: [1]"), /rules: expected a list of strings, got \[1\]/);
    assert.throws(() => parse("harness: gpt"), /harness: expected one of claude, devin, opencode, agy, got "gpt"/);
    assert.throws(() => parse("harnesses: { gpt: {} }"), /harnesses\.gpt: expected a known harness \(claude, devin, opencode, agy\), got "gpt"/);
    assert.throws(() => parse("harnesses: { devin: { modle: x } }"), /harnesses\.devin: unknown key "modle"; expected one of model, effort, command/);
  });

  it("refuses text that is not YAML, a pattern that is not a regular expression, and an event it never emits", () => {
    assert.throws(() => parse("a: [1"), /not valid YAML/);
    assert.throws(() => parse("preflight: { leftover: [{ match: '(' }] }"), /leftover\[0\]\.match: not a valid regular expression/);
    assert.throws(() => parse("wake: [iteration_dnoe]"), /wake: unknown event "iteration_dnoe".*autopilot events/);
  });
});

describe("loadWorkflow", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "workflow-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("falls back to the defaults when an optional file is absent, and fails when a named one is", async () => {
    assert.equal((await loadWorkflow(join(dir, "absent.yaml"), false)).prompt, "prompt-execution.md");
    await assert.rejects(() => loadWorkflow(join(dir, "absent.yaml"), true), /workflow file .*absent\.yaml does not exist; `autopilot init` writes a starter one/);
  });

  it("reads JSON too, since JSON is YAML", async () => {
    const path = join(dir, "autopilot.yaml");
    await writeFile(path, '{"version": 1, "run_dir": ".run"}');

    assert.equal((await loadWorkflow(path, true)).runDir, ".run");
  });

  it("refuses a file that exists but states no version, naming the file", async () => {
    const path = join(dir, "autopilot.yaml");
    await writeFile(path, '{"run_dir": ".run"}');

    await assert.rejects(() => loadWorkflow(path, true), (error: Error) => error.message.includes(path) && error.message.includes("version is missing"));
    await assert.rejects(() => loadWorkflow(path, false), /version is missing/, "an optional file that exists is still checked");
  });

  it("merges extends bases with child overrides, concatenates rules/preflight, puts child handlers first, and loads rules_files", async () => {
    await writeFile(join(dir, "base.yaml"), [
      "version: 1",
      "harness: devin",
      "harnesses:",
      "  devin: { model: swe-2-high }",
      "  claude: { model: sonnet }",
      "env:",
      "  REVIEW_MODEL: base-model",
      "  SHARED_FLAG: '1'",
      "rules: ['Base rule.']",
      "preflight:",
      "  wrappers: [{ program: jobq }]",
      "on:",
      "  iteration_done:",
      "    - name: base-review",
      "      do: { run: ['echo', 'base'] }",
    ].join("\n"));
    await writeFile(join(dir, "extra-rules.md"), "Rule from markdown file.\n");
    const child = join(dir, "autopilot.yaml");
    await writeFile(child, [
      "version: 1",
      "extends: base.yaml",
      "harness: opencode",
      "harnesses:",
      "  devin: { effort: high }",
      "  opencode: { model: fast }",
      "env:",
      "  REVIEW_MODEL: repo-model",
      "rules_files: [extra-rules.md]",
      "rules: ['Repo rule.']",
      "preflight:",
      "  reap_ignore: [{ match: 'adb' }]",
      "on:",
      "  iteration_done:",
      "    - name: repo-notify",
      "      do: { run: ['echo', 'repo'] }",
    ].join("\n"));

    const wf = await loadWorkflow(child, true);

    assert.equal(wf.harness, "opencode");
    assert.deepEqual(wf.harnesses["devin"], { model: "swe-2-high", effort: "high", command: null });
    assert.deepEqual(wf.harnesses["claude"], { model: "sonnet", effort: null, command: null });
    assert.deepEqual(wf.harnesses["opencode"], { model: "fast", effort: null, command: null });
    assert.deepEqual(wf.env, { REVIEW_MODEL: "repo-model", SHARED_FLAG: "1" });
    assert.deepEqual(wf.rules, ["Rule from markdown file.", "Base rule.", "Repo rule."]);
    assert.equal(wf.leftover.wrappers.length, 1);
    assert.equal(wf.reapIgnore.length, 1);
    assert.deepEqual(wf.handlers.map((h) => h.name), ["repo-notify", "base-review"]);
  });

  it("rejects extends cycles and missing rules_files clearly", async () => {
    await writeFile(join(dir, "a.yaml"), "version: 1\nextends: b.yaml\n");
    await writeFile(join(dir, "b.yaml"), "version: 1\nextends: a.yaml\n");
    await assert.rejects(() => loadWorkflow(join(dir, "a.yaml"), true), /extends cycle/);

    const bad = join(dir, "missing-rules.yaml");
    await writeFile(bad, "version: 1\nrules_files: [no-such-rules.md]\n");
    await assert.rejects(() => loadWorkflow(bad, true), /rules_files.*no-such-rules\.md/);
  });
});

describe("parseWorkflow wrapper rules", () => {
  it("takes a program alone, with no ignored arguments and no hint", () => {
    assert.deepEqual(parse("preflight: { wrappers: [{ program: taskq }] }").leftover.wrappers, [{ program: "taskq", ignoreArgs: [], hint: null }]);
  });

  it("refuses a rule with no program, or an unknown key, naming the path", () => {
    assert.throws(() => parse("preflight: { wrappers: [{ ignore_args: [-h] }] }"), /wrappers\[0\]\.program: expected a non-empty string/);
    assert.throws(() => parse("preflight: { wrappers: [{ program: q, ignore: [] }] }"), /wrappers\[0\]: unknown key "ignore"/);
    assert.throws(() => parse("preflight: { wrapper: true }"), /preflight: unknown key "wrapper"; expected one of leftover, wrappers, reap_ignore, host_check, max_load, memory_stall_pct, min_free_gb, min_available_gb, queue/);
  });

  it("reads preflight.reap_ignore patterns with optional also_match", () => {
    const wf = parse("preflight:\n  reap_ignore:\n    - { match: '\\badb\\b', also_match: 'fork-server' }\n    - { match: 'GradleDaemon' }\n");
    assert.equal(wf.reapIgnore.length, 2);
    assert.ok(wf.reapIgnore[0]?.match.test("adb fork-server"));
    assert.ok(wf.reapIgnore[0]?.alsoMatch?.test("adb fork-server"));
    assert.equal(wf.reapIgnore[1]?.alsoMatch, null);
  });
});

describe("parseWorkflow backlog sources", () => {
  it("reads a markdown source by default, with its file and marker", () => {
    assert.deepEqual(parse("").backlog, { source: "markdown", file: "docs/backlog.md", marker: "← next" });
    assert.deepEqual(parse("backlog: { source: markdown, file: TODO.md, marker: NEXT }").backlog, { source: "markdown", file: "TODO.md", marker: "NEXT" });
  });

  it("reads a command source as a shell text or an argument list, with its own timeout", () => {
    assert.deepEqual(parse("backlog: { source: command, command: ls todo | head -1 }").backlog, { source: "command", command: "ls todo | head -1", timeoutMs: 30_000 });
    assert.deepEqual(
      parse("backlog: { source: command, command: [./next-task.sh, --id], timeout_seconds: 5 }").backlog,
      { source: "command", command: ["./next-task.sh", "--id"], timeoutMs: 5_000 },
    );
  });

  it("refuses a key that belongs to the other source, saying which source it belongs to, rather than letting one win", () => {
    assert.throws(
      () => parse("backlog: { command: ls }"),
      /backlog: "command" belongs to source "command" but source is "markdown"; set source: command, or remove "command"/,
    );
    assert.throws(
      () => parse("backlog: { source: command, command: ls, marker: x }"),
      /backlog: "marker" belongs to source "markdown" but source is "command"; set source: markdown, or remove "marker"/,
    );
  });

  it("refuses a command source with no command, a bad command, an unknown source and a timeout that is not above zero", () => {
    assert.throws(() => parse("backlog: { source: command }"), /backlog\.command: expected a shell text or a non-empty argument list, got undefined/);
    assert.throws(() => parse("backlog: { source: command, command: 3 }"), /backlog\.command: expected a shell text or a non-empty argument list, got 3/);
    assert.throws(() => parse("backlog: { source: command, command: [] }"), /backlog\.command: expected a shell text/);
    assert.throws(() => parse("backlog: { source: queue }"), /backlog\.source: expected one of markdown, command, got "queue"/);
    assert.throws(() => parse("backlog: { source: command, command: ls, timeout_seconds: 0 }"), /backlog\.timeout_seconds: expected a number above 0, got 0/);
  });

  it("checks the host by default and lets a repository turn that off", () => {
    assert.equal(parse("").hostCheck, true);
    assert.equal(parse("preflight: { host_check: false }").hostCheck, false);
    assert.throws(() => parse("preflight: { host_check: 'no' }"), /preflight\.host_check: expected true or false, got "no"/);
  });

  it("lets a memory stall of 5% of the last minute through by default, and takes the limit from the repository", () => {
    assert.equal(parse("").memoryStallPct, 5);
    assert.equal(parse("preflight: { memory_stall_pct: 0 }").memoryStallPct, 0);
    assert.equal(parse("preflight: { memory_stall_pct: 12.5 }").memoryStallPct, 12.5);
    assert.throws(() => parse("preflight: { memory_stall_pct: -1 }"), /preflight\.memory_stall_pct: expected a number from 0 to 100, got -1/);
    assert.throws(() => parse("preflight: { memory_stall_pct: 101 }"), /preflight\.memory_stall_pct: expected a number from 0 to 100, got 101/);
    assert.throws(() => parse("preflight: { memory_stall_pct: high }"), /preflight\.memory_stall_pct: expected a number, got "high"/);
  });

  it("requires 1 GiB free disk space by default, accepts 0 to disable, and refuses negative values", () => {
    assert.equal(parse("").minFreeGb, 1);
    assert.equal(parse("preflight: { min_free_gb: 0 }").minFreeGb, 0);
    assert.equal(parse("preflight: { min_free_gb: 2.5 }").minFreeGb, 2.5);
    assert.throws(() => parse("preflight: { min_free_gb: -0.5 }"), /preflight\.min_free_gb: expected a number 0 or above, got -0.5/);
    assert.throws(() => parse("preflight: { min_free_gb: plenty }"), /preflight\.min_free_gb: expected a number, got "plenty"/);
  });

  it("reads preflight.min_available_gb with a default, and refuses a negative or non-numeric floor", () => {
    assert.equal(parse("").minAvailableGb, 1);
    assert.equal(parse("preflight: { min_available_gb: 0 }").minAvailableGb, 0);
    assert.equal(parse("preflight: { min_available_gb: 4 }").minAvailableGb, 4);
    assert.throws(() => parse("preflight: { min_available_gb: -1 }"), /preflight\.min_available_gb: expected a number 0 or above, got -1/);
    assert.throws(() => parse("preflight: { min_available_gb: plenty }"), /preflight\.min_available_gb: expected a number, got "plenty"/);
  });
});

describe("parseWorkflow limits.fallback", () => {
  const fb = (yaml: string) => parse(`limits: { fallback: ${yaml} }`).fallback;

  it("reads the chain in order, with the default waits", () => {
    const fallback = fb(`{ chain: [{ harness: devin, model: swe-2-high }, { harness: devin, model: swe-2-flash-high }, { harness: claude, model: sonnet, effort: high }] }`);

    assert.deepEqual(fallback?.chain, [
      { agent: "devin", model: "swe-2-high", effort: null },
      { agent: "devin", model: "swe-2-flash-high", effort: null },
      { agent: "claude", model: "sonnet", effort: "high" },
    ]);
    assert.equal(fallback?.minWaitMs, 10 * 60_000);
    assert.equal(fallback?.retryAfterMs, 30 * 60_000);
  });

  it("takes a model and effort an entry leaves out from the harnesses table, as `use` does", () => {
    const fallback = parse(`
harnesses:
  devin: { model: swe-2-high }
  claude: { model: sonnet, effort: high }
limits: { fallback: { chain: [{ harness: devin }, { harness: claude }] } }
`).fallback;

    assert.deepEqual(fallback?.chain, [
      { agent: "devin", model: "swe-2-high", effort: null },
      { agent: "claude", model: "sonnet", effort: "high" },
    ]);
  });

  it("takes its own waits in minutes", () => {
    const fallback = fb(`{ min_wait_minutes: 25, retry_after_minutes: 90, chain: [{ harness: devin }, { harness: claude }] }`);

    assert.equal(fallback?.minWaitMs, 25 * 60_000);
    assert.equal(fallback?.retryAfterMs, 90 * 60_000);
  });

  it("refuses a chain of one or one that repeats a choice, and a harness the loop cannot drive", () => {
    assert.throws(
      () => fb(`{ chain: [{ harness: devin }] }`),
      /limits\.fallback\.chain: expected at least two choices to rotate between/,
    );
    assert.throws(
      () => fb(`{ chain: [{ harness: devin }, { harness: devin }] }`),
      /limits\.fallback\.chain\[0\]: expected a choice no later entry repeats/,
    );
    assert.throws(
      () => fb(`{ chain: [{ harness: devin }, { harness: gpt }] }`),
      /limits\.fallback\.chain\[1\]\.harness: expected one of claude, devin, opencode, agy, got "gpt"/,
    );
  });

  it("refuses an unknown key, a key on an entry, and a negative wait, naming the path", () => {
    assert.throws(() => fb(`{ chains: [] }`), /limits\.fallback: unknown key "chains"; expected one of min_wait_minutes, retry_after_minutes, chain/);
    assert.throws(() => fb(`{ chain: [{ harness: devin, model: m, timeout: 1 }, { harness: claude }] }`), /chain\[0\]: unknown key "timeout"/);
    assert.throws(() => fb(`{ min_wait_minutes: -1, chain: [{ harness: devin }, { harness: claude }] }`), /min_wait_minutes: expected a number of minutes, 0 or more, got -1/);
  });
});

describe("the schema version", () => {
  it("is read from the file and kept on the workflow", () => {
    assert.equal(parseRaw("version: 1").schemaVersion, 1);
    assert.equal(WORKFLOW_SCHEMA_VERSION, 1);
  });

  it("is required, with the line to add, because a file that does not say which schema it is for is ambiguous", () => {
    assert.throws(() => parseRaw("prompt: P.md"), /autopilot\.yaml: version is missing; add "version: 1" as the first key/);
    assert.throws(() => parseRaw(""), /version is missing/);
    assert.throws(() => parseRaw("{}"), /version is missing/);
  });

  it("refuses a file from a newer schema, and says to upgrade rather than guessing what its keys mean", () => {
    assert.throws(() => parseRaw("version: 2\nprompt: P.md"), /autopilot\.yaml\.version: 2 is newer than the schema this autopilot reads \(1\); upgrade autopilot/);
    assert.throws(() => parseRaw("version: 99"), /99 is newer/);
  });

  it("refuses a version that is not the integer 1, quoting what it found", () => {
    for (const bad of ["0", "-1", '"1"', "1.5", "true", "null", "[1]"]) {
      assert.throws(() => parseRaw(`version: ${bad}`), /version: expected the integer 1, got /, bad);
    }
  });

  it("reads the same whichever order the keys are in", () => {
    assert.equal(parseRaw("prompt: P.md\nversion: 1").prompt, "P.md");
  });

  it("is what a missing optional file defaults to, so a repository with no autopilot.yaml still runs", async () => {
    const workflow = await loadWorkflow("/nonexistent/autopilot.yaml", false);

    assert.equal(workflow.schemaVersion, 1);
  });
});

describe("executeModeOf", () => {
  it("is the workflow's modes.execute when set, else the harness's own, and says which", () => {
    const workflow = parse("harnesses:\n  claude: { modes: { execute: acceptEdits } }\n");

    assert.deepEqual(executeModeOf(workflow, "claude"), { mode: "acceptEdits", own: false });
    assert.deepEqual(executeModeOf(workflow, "agy"), { mode: "default", own: true });
    assert.deepEqual(executeModeOf(workflow, "devin"), { mode: "bypass", own: true });
  });
});

describe("finish checks and session guards with extends", () => {
  it("parses and concatenates finish.checks and session.guards across extends bases", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wf-invariants-"));
    try {
      await writeFile(
        join(dir, "base.yaml"),
        [
          "version: 1",
          "finish:",
          "  max_retries: 2",
          "  checks:",
          "    - name: doc-drift",
          "      command: ['python3', 'drift.py', '--rev', '{{head}}']",
          "session:",
          "  guards:",
          "    - name: base-guard",
          "      restore: 'true'",
        ].join("\n"),
      );
      await writeFile(
        join(dir, "child.yaml"),
        [
          "version: 1",
          "extends: base.yaml",
          "finish:",
          "  max_retries: 3",
          "  checks:",
          "    - name: receipt",
          "      command: 'test -f receipt.json'",
          "      when_changed: ['^src/']",
          "session:",
          "  guards:",
          "    - name: child-guard",
          "      capture: 'echo ok'",
          "      verify: 'test \"$AUTOPILOT_GUARD_BASELINE\" = ok'",
        ].join("\n"),
      );

      const workflow = await loadWorkflow(join(dir, "child.yaml"), true);

      assert.equal(workflow.finish.maxRetries, 3);
      assert.deepEqual(workflow.finish.checks.map((c) => c.name), ["doc-drift", "receipt"]);
      assert.deepEqual(workflow.sessionGuards.map((g) => g.name), ["base-guard", "child-guard"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("parses preflight.max_load and preflight.queue and merges queue per-key across extends", async () => {
    assert.equal(parse("").maxLoad, null);
    assert.equal(parse("preflight: { max_load: 0 }").maxLoad, 0);
    assert.equal(parse("preflight: { max_load: 24 }").maxLoad, 24);
    assert.throws(() => parse("preflight: { max_load: -1 }"), /preflight\.max_load/);

    assert.equal(parse("").queue, null);
    assert.equal(parse("preflight: { queue: { slots: 0, priority: 2 } }").queue, null);
    const q = parse("preflight: { queue: { slots: 4, priority: 2, max_wait_minutes: 60, dir: /tmp/custom-q } }").queue;
    assert.deepEqual(q, { dir: "/tmp/custom-q", slots: 4, priority: 2, maxWaitMinutes: 60 });
    assert.throws(() => parse("preflight: { queue: { slots: -1 } }"), /preflight\.queue\.slots/);

    const dir = await mkdtemp(join(tmpdir(), "wf-queue-extends-"));
    try {
      await writeFile(join(dir, "base.yaml"), "version: 1\npreflight:\n  max_load: 24\n  queue: { slots: 4, max_wait_minutes: 45, dir: /tmp/shared-q }\n");
      await writeFile(join(dir, "autopilot.yaml"), "version: 1\nextends: base.yaml\npreflight:\n  queue: { priority: 3 }\n");
      const merged = await loadWorkflow(join(dir, "autopilot.yaml"), true);
      assert.equal(merged.maxLoad, 24);
      assert.deepEqual(merged.queue, { dir: "/tmp/shared-q", slots: 4, priority: 3, maxWaitMinutes: 45 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("parses answers.on_timeout, rejects invalid keys/values, and merges per-key across extends", async () => {
    assert.deepEqual(parse("").answers, { onTimeout: "default" });
    assert.deepEqual(parse("answers: { on_timeout: default }").answers, { onTimeout: "default" });
    assert.deepEqual(parse("answers: { on_timeout: wait }").answers, { onTimeout: "wait" });
    assert.throws(() => parse("answers: { on_timeout: fail }"), /answers\.on_timeout/);
    assert.throws(() => parse("answers: { bogus: wait }"), /answers/);

    const dir = await mkdtemp(join(tmpdir(), "wf-answers-extends-"));
    try {
      await writeFile(join(dir, "base.yaml"), "version: 1\nanswers: { on_timeout: wait }\n");
      await writeFile(join(dir, "child.yaml"), "version: 1\nextends: base.yaml\n");
      assert.deepEqual((await loadWorkflow(join(dir, "child.yaml"), true)).answers, { onTimeout: "wait" });

      await writeFile(join(dir, "override.yaml"), "version: 1\nextends: base.yaml\nanswers: { on_timeout: default }\n");
      assert.deepEqual((await loadWorkflow(join(dir, "override.yaml"), true)).answers, { onTimeout: "default" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("composes wake modifiers across single, chained, and multi-base extends files", async () => {
    const defaults = parse("").wake;
    const dir = await mkdtemp(join(tmpdir(), "wf-wake-extends-"));
    try {
      // Base omits, child adds
      await writeFile(join(dir, "empty-base.yaml"), "version: 1\n");
      await writeFile(join(dir, "child-add.yaml"), "version: 1\nextends: empty-base.yaml\nwake: [+iteration_done]\n");
      assert.equal((await loadWorkflow(join(dir, "child-add.yaml"), true)).wake.length, defaults.length + 1);

      // Base adds, child omits
      await writeFile(join(dir, "mod-base.yaml"), "version: 1\nwake: [+iteration_done]\n");
      await writeFile(join(dir, "child-inherit.yaml"), "version: 1\nextends: mod-base.yaml\n");
      assert.ok((await loadWorkflow(join(dir, "child-inherit.yaml"), true)).wake.includes("iteration_done"));

      // Base adds, child removes another default and cancels / keeps
      await writeFile(join(dir, "child-mod.yaml"), "version: 1\nextends: mod-base.yaml\nwake: [-needs_answer_overdue]\n");
      const modMerged = (await loadWorkflow(join(dir, "child-mod.yaml"), true)).wake;
      assert.equal(modMerged.length, defaults.length);
      assert.ok(modMerged.includes("iteration_done"));
      assert.equal(modMerged.includes("needs_answer_overdue"), false);

      await writeFile(join(dir, "child-cancel.yaml"), "version: 1\nextends: mod-base.yaml\nwake: [-iteration_done]\n");
      assert.deepEqual((await loadWorkflow(join(dir, "child-cancel.yaml"), true)).wake, defaults);

      // Base replacement + child modifier
      await writeFile(join(dir, "replace-base.yaml"), "version: 1\nwake: [needs_answer, loop_halted]\n");
      await writeFile(join(dir, "child-on-replace.yaml"), "version: 1\nextends: replace-base.yaml\nwake: [+iteration_done, -needs_answer]\n");
      assert.deepEqual((await loadWorkflow(join(dir, "child-on-replace.yaml"), true)).wake, ["loop_halted", "iteration_done"]);

      // Base modifiers + child replacement (including empty list)
      await writeFile(join(dir, "child-replace.yaml"), "version: 1\nextends: mod-base.yaml\nwake: [needs_answer]\n");
      assert.deepEqual((await loadWorkflow(join(dir, "child-replace.yaml"), true)).wake, ["needs_answer"]);
      await writeFile(join(dir, "child-empty.yaml"), "version: 1\nextends: mod-base.yaml\nwake: []\n");
      assert.deepEqual((await loadWorkflow(join(dir, "child-empty.yaml"), true)).wake, []);

      // Multi-base mixin: modifier base applies on top of replacement base
      await writeFile(join(dir, "mixin-add.yaml"), "version: 1\nwake: [+iteration_done]\n");
      await writeFile(join(dir, "multi-mixin.yaml"), "version: 1\nextends: [replace-base.yaml, mixin-add.yaml]\nwake: [-needs_answer]\n");
      assert.deepEqual((await loadWorkflow(join(dir, "multi-mixin.yaml"), true)).wake, ["loop_halted", "iteration_done"]);

      // Multi-base replacement after modifier base replaces it
      await writeFile(join(dir, "multi-replace.yaml"), "version: 1\nextends: [mod-base.yaml, replace-base.yaml]\nwake: [+order_closed]\n");
      assert.deepEqual((await loadWorkflow(join(dir, "multi-replace.yaml"), true)).wake, ["needs_answer", "loop_halted", "order_closed"]);

      // Invalid base wake fails fast even when child replaces wake
      await writeFile(join(dir, "bad-base.yaml"), "version: 1\nwake: [+not_an_event]\n");
      await writeFile(join(dir, "child-hides-bad.yaml"), "version: 1\nextends: bad-base.yaml\nwake: [needs_answer]\n");
      await assert.rejects(() => loadWorkflow(join(dir, "child-hides-bad.yaml"), true), /bad-base\.yaml\.wake: unknown event "not_an_event"/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
