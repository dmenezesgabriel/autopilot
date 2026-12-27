import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { AGENT_NAMES } from "./agents/index.ts";
import { EVENT_NAMES } from "./event-registry.ts";
import { WORKFLOW_DEFAULTS } from "./workflow-defaults.ts";
import {
  WORKFLOW_OPTIONS,
  buildWorkflowJsonSchema,
  formatWorkflowSchema,
  renderResolvedWorkflowYaml,
} from "./workflow-schema.ts";
import { WORKFLOW_TOP_KEYS, parseWorkflow } from "./workflow.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA_FILE = join(ROOT, "schema", "autopilot.v1.schema.json");

describe("workflow schema and defaults single source of truth", () => {
  it("keeps WORKFLOW_DEFAULTS aligned with parsing a minimal version-only file", () => {
    const wf = parseWorkflow("version: 1\n", "autopilot.yaml");

    assert.equal(wf.schemaVersion, WORKFLOW_DEFAULTS.schemaVersion);
    assert.equal(wf.prompt, WORKFLOW_DEFAULTS.prompt);
    assert.equal(wf.runDir, WORKFLOW_DEFAULTS.runDir);
    assert.deepEqual(wf.backlog, {
      source: WORKFLOW_DEFAULTS.backlog.source,
      file: WORKFLOW_DEFAULTS.backlog.file,
      marker: WORKFLOW_DEFAULTS.backlog.marker,
    });
    assert.equal(wf.hostCheck, WORKFLOW_DEFAULTS.preflight.hostCheck);
    assert.equal(wf.memoryStallPct, WORKFLOW_DEFAULTS.preflight.memoryStallPct);
    assert.equal(wf.minFreeGb, WORKFLOW_DEFAULTS.preflight.minFreeGb);
    assert.equal(wf.minAvailableGb, WORKFLOW_DEFAULTS.preflight.minAvailableGb);
    assert.equal(wf.limitProbe, WORKFLOW_DEFAULTS.limits.probe);
    assert.equal(wf.finish.maxRetries, WORKFLOW_DEFAULTS.finish.maxRetries);
    assert.deepEqual(wf.finish.checks, []);
    assert.deepEqual(wf.sessionGuards, []);
    assert.deepEqual(wf.answers, { onTimeout: WORKFLOW_DEFAULTS.answers.onTimeout });
  });

  it("matches every top-level key accepted by parseWorkflow in the JSON Schema", () => {
    const schema = buildWorkflowJsonSchema();
    const props = Object.keys(schema["properties"] as Record<string, unknown>).sort();

    assert.deepEqual(props, [...WORKFLOW_TOP_KEYS].sort());
    assert.equal(schema["additionalProperties"], false);
    assert.deepEqual(schema["required"], ["version"]);
  });

  it("matches every harness and reactable event in the JSON Schema", () => {
    const schema = buildWorkflowJsonSchema();
    const props = schema["properties"] as Record<string, Record<string, unknown>>;
    const harnesses = Object.keys(props["harnesses"]!["properties"] as Record<string, unknown>);
    const onEvents = Object.keys(props["on"]!["properties"] as Record<string, unknown>);

    assert.deepEqual(harnesses, [...AGENT_NAMES]);
    assert.deepEqual(onEvents, EVENT_NAMES.filter((name) => !name.startsWith("workflow_")));
  });

  it("keeps schema/autopilot.v1.schema.json in sync with buildWorkflowJsonSchema()", () => {
    const expected = `${JSON.stringify(buildWorkflowJsonSchema(), null, 2)}\n`;
    const actual = readFileSync(SCHEMA_FILE, "utf8");

    assert.equal(actual, expected, "regenerate schema/autopilot.v1.schema.json from buildWorkflowJsonSchema()");
  });

  it("describes bare and +event/-event modifier forms for wake without allowing mixed arrays", () => {
    const schema = buildWorkflowJsonSchema();
    const wakeProp = (schema["properties"] as Record<string, Record<string, unknown>>)["wake"]!;
    const branches = wakeProp["oneOf"] as Array<Record<string, unknown>>;

    assert.equal(branches.length, 4);
    const bareString = branches[0]!;
    const modString = branches[1]!;
    const bareArray = branches[2]!;
    const modArray = branches[3]!;
    assert.ok((bareString["enum"] as string[]).includes("iteration_done"));
    assert.equal((bareString["enum"] as string[]).includes("+iteration_done"), false);
    assert.ok((modString["enum"] as string[]).includes("+iteration_done"));
    assert.ok((modString["enum"] as string[]).includes("-needs_answer_overdue"));
    assert.equal(bareArray["minItems"], undefined);
    assert.equal(modArray["minItems"], 1);
    assert.ok(((modArray["items"] as Record<string, unknown>)["enum"] as string[]).includes("+iteration_done"));
    assert.match(formatWorkflowSchema(), /\+event.*-event/);
  });

  it("covers every top-level key in WORKFLOW_OPTIONS and formats cleanly for the CLI", () => {
    const coveredTopKeys = new Set(WORKFLOW_OPTIONS.map((option) => option.path.split(".")[0]));
    for (const key of WORKFLOW_TOP_KEYS) {
      assert.ok(coveredTopKeys.has(key), `WORKFLOW_OPTIONS is missing top-level key "${key}"`);
    }

    const text = formatWorkflowSchema();
    assert.match(text, /\[Core & Composition\]/);
    assert.match(text, /\[Pre-Finish Invariants\]/);
    assert.match(text, /\[Session Guards\]/);
    assert.match(text, /run_dir .*\[startup-only\]/);
    assert.match(text, /autopilot schema --json/);
    assert.match(text, /autopilot validate --resolved/);
  });

  it("round-trips renderResolvedWorkflowYaml cleanly through parseWorkflow", () => {
    const original = parseWorkflow(
      `version: 1
prompt: custom-prompt.md
run_dir: .run-custom
env:
  REVIEW_MODEL: fast
backlog:
  source: command
  command: ["node", "scripts/next-row.mjs"]
  timeout_seconds: 15
harness: opencode
harnesses:
  opencode: { model: opencode-go/deepseek-v4.1-flash, effort: high, modes: { execute: build } }
  devin: { model: swe-2-high }
plan:
  stages:
    plan: {}
    execute:
      after: plan
      send: "Carry out the plan."
rules:
  - "Run tests before committing."
preflight:
  host_check: false
  memory_stall_pct: 12
  min_free_gb: 2
  min_available_gb: 3.5
  wrappers:
    - program: jobq
      ignore_args: [--status]
      hint: "cancel {{pid}}"
  leftover:
    - { match: "\\\\bvitest\\\\b", also_match: "--watch" }
  reap_ignore:
    - match: "\\\\badb\\\\b"
limits:
  probe: cam
  fallback:
    min_wait_minutes: 15
    retry_after_minutes: 45
    chain:
      - { harness: opencode, model: opencode-go/deepseek-v4.1-flash, effort: high }
      - { harness: devin, model: swe-2-high }
finish:
  max_retries: 3
  checks:
    - name: doc-drift
      command: ["python3", "check.py", "{{head}}"]
      timeout_seconds: 20
      when_changed: ["^docs/"]
session:
  guards:
    - name: cleanup
      capture: "echo base"
      restore: "echo restore"
      verify: "echo verify"
      timeout_seconds: 12
answers:
  on_timeout: wait
wake: [needs_answer, loop_halted]
on:
  needs_reply:
    - name: no-wait
      when:
        any:
          - { why: no_commit }
          - { not: { lastMessage: { contains: "done" } } }
      why: keep moving
      do:
        - reply: "Continue."
  iteration_done:
    - name: notify
      do:
        - check:
            command: ["echo", "{{head}}"]
            timeout_seconds: 90
            retry: { attempts: 2, delay_seconds: 3 }
`,
      "autopilot.yaml",
    );

    const rendered = renderResolvedWorkflowYaml(original, "autopilot.yaml");
    const reparsed = parseWorkflow(rendered, "resolved.yaml");

    assert.equal(reparsed.prompt, original.prompt);
    assert.equal(reparsed.runDir, original.runDir);
    assert.deepEqual(reparsed.env, original.env);
    assert.deepEqual(reparsed.backlog, original.backlog);
    assert.equal(reparsed.harness, original.harness);
    assert.equal(reparsed.planFollowUp, original.planFollowUp);
    assert.deepEqual(reparsed.rules, original.rules);
    assert.equal(reparsed.hostCheck, original.hostCheck);
    assert.equal(reparsed.memoryStallPct, original.memoryStallPct);
    assert.equal(reparsed.minFreeGb, original.minFreeGb);
    assert.equal(reparsed.minAvailableGb, original.minAvailableGb);
    assert.deepEqual(reparsed.leftover.wrappers, original.leftover.wrappers);
    assert.equal(reparsed.leftover.rules[0]?.match.source, original.leftover.rules[0]?.match.source);
    assert.equal(reparsed.leftover.rules[0]?.alsoMatch?.source, original.leftover.rules[0]?.alsoMatch?.source);
    assert.equal(reparsed.reapIgnore[0]?.match.source, original.reapIgnore[0]?.match.source);
    assert.equal(reparsed.limitProbe, original.limitProbe);
    assert.deepEqual(reparsed.fallback, original.fallback);
    assert.equal(reparsed.finish.maxRetries, original.finish.maxRetries);
    assert.equal(reparsed.finish.checks[0]?.name, original.finish.checks[0]?.name);
    assert.equal(reparsed.finish.checks[0]?.whenChanged[0]?.source, original.finish.checks[0]?.whenChanged[0]?.source);
    assert.deepEqual(reparsed.sessionGuards, original.sessionGuards);
    assert.deepEqual(reparsed.answers, original.answers);
    assert.deepEqual(reparsed.wake, original.wake);
    assert.equal(reparsed.handlers.length, original.handlers.length);
  });
});
