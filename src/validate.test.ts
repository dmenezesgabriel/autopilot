import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { schemaCommand, validate } from "./workflow-commands.ts";
import { parseWorkflow } from "./workflow.ts";

describe("autopilot validate: what it says of a file and of the next session", () => {
  let repo = "";
  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), "validate-next-"));
  });
  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it("names the missing file and the command that writes one, instead of a bare ENOENT", async () => {
    await assert.rejects(() => validate(["--repo", repo]), /workflow file .*autopilot\.yaml does not exist; `autopilot init` writes a starter one/);
  });

  it("says what the next session will run on, and that an override in choice.json outranks the workflow", async () => {
    await writeFile(join(repo, "autopilot.yaml"), "version: 1\nharness: devin\n");
    assert.match(await validate(["--repo", repo]), /\n  next session: devin, model default, effort default \(from the workflow\)/);

    await mkdir(join(repo, ".autopilot-run"));
    await writeFile(join(repo, ".autopilot-run/choice.json"), '{"agent":"claude","model":"haiku","effort":null}');

    assert.match(await validate(["--repo", repo]), /next session: claude, model haiku, effort default\n  override in choice\.json/);
  });

  // It printed "execute mode default" for a devin session that runs in `bypass`; agy has a mode named `default`.
  it("names the mode an approved plan runs in, the harness's own when the workflow sets none", async () => {
    await writeFile(join(repo, "autopilot.yaml"), "version: 1\nharnesses:\n  devin: { model: swe-2-high }\n  claude: { modes: { execute: acceptEdits } }\n");

    const said = await validate(["--repo", repo]);

    assert.match(said, /devin: model swe-2-high, effort default, execute mode bypass \(the harness's own\)/);
    assert.match(said, /claude: model default, effort default, execute mode acceptEdits\)/);
  });

  it("surfaces explicit preflight defaults, finish/session state, and extends provenance", async () => {
    await writeFile(join(repo, "base.yaml"), "version: 1\nenv: { BASE_KEY: '1' }\n");
    await writeFile(join(repo, "autopilot.yaml"), "version: 1\nextends: base.yaml\n");

    const said = await validate(["--repo", repo]);

    assert.match(said, /extends: base\.yaml/);
    assert.match(said, /env: BASE_KEY/);
    assert.match(said, /preflight: host_check on \(memory stall 5%, min free 1 GiB, min available memory 1 GiB\), 0 leftover, 0 wrappers, 0 reap_ignore; limit probe none/);
    assert.match(said, /finish: none \(max retries 2\); session guards: none/);
    assert.match(said, /answers: on_timeout default/);
  });

  it("reports answers: on_timeout wait when configured", async () => {
    await writeFile(join(repo, "autopilot.yaml"), "version: 1\nanswers:\n  on_timeout: wait\n");

    const said = await validate(["--repo", repo]);

    assert.match(said, /answers: on_timeout wait/);
  });

  it("supports --resolved (explicit merged YAML) and --json (structured resolved config)", async () => {
    await writeFile(join(repo, "base.yaml"), "version: 1\nrules: ['Base rule.']\n");
    await writeFile(join(repo, "autopilot.yaml"), "version: 1\nextends: base.yaml\nharness: opencode\n");

    const resolvedYaml = await validate(["--repo", repo, "--resolved"]);
    assert.match(resolvedYaml, /# Merged extends: base\.yaml/);
    const reparsed = parseWorkflow(resolvedYaml, "resolved.yaml");
    assert.equal(reparsed.harness, "opencode");
    assert.equal(reparsed.hostCheck, true);
    assert.equal(reparsed.memoryStallPct, 5);
    assert.equal(reparsed.minFreeGb, 1);
    assert.deepEqual(reparsed.rules, ["Base rule."]);

    const asJson = JSON.parse(await validate(["--repo", repo, "--json"])) as {
      schemaVersion: number;
      extends: string[];
      resolved: { harness: string; preflight: { host_check: boolean; memory_stall_pct: number; min_free_gb: number } };
    };
    assert.equal(asJson.schemaVersion, 1);
    assert.deepEqual(asJson.extends, ["base.yaml"]);
    assert.equal(asJson.resolved.harness, "opencode");
    assert.equal(asJson.resolved.preflight.host_check, true);
    assert.equal(asJson.resolved.preflight.memory_stall_pct, 5);
    assert.equal(asJson.resolved.preflight.min_free_gb, 1);

    await assert.rejects(() => validate(["--repo", repo, "--resolved", "--json"]), /either --resolved or --json/);
    await assert.rejects(() => validate(["--repo", repo, "--bogus"]), /unknown argument/);
  });

  it("expands wake modifiers in validate, --resolved, and --json including across extends", async () => {
    await writeFile(join(repo, "base.yaml"), "version: 1\nwake: [+iteration_done]\n");
    await writeFile(join(repo, "autopilot.yaml"), "version: 1\nextends: base.yaml\nwake: [-needs_answer_overdue]\n");

    const plain = await validate(["--repo", repo]);
    assert.match(plain, /wake: .*iteration_done/);
    assert.doesNotMatch(plain, /wake: .*needs_answer_overdue/);

    const resolvedYaml = await validate(["--repo", repo, "--resolved"]);
    const reparsed = parseWorkflow(resolvedYaml, "resolved.yaml");
    assert.ok(reparsed.wake.includes("iteration_done"));
    assert.ok(reparsed.wake.includes("needs_answer"));
    assert.equal(reparsed.wake.includes("needs_answer_overdue"), false);

    const asJson = JSON.parse(await validate(["--repo", repo, "--json"])) as {
      resolved: { wake: string[] };
    };
    assert.equal(asJson.resolved.wake.length, 24);
    assert.ok(asJson.resolved.wake.includes("iteration_done"));
    assert.equal(asJson.resolved.wake.includes("needs_answer_overdue"), false);
  });

  it("exposes schemaCommand in human and --json JSON Schema formats", () => {
    const human = schemaCommand([]);
    assert.match(human, /autopilot\.yaml schema \(version 1\)/);
    assert.match(human, /preflight\.memory_stall_pct/);

    const parsed = JSON.parse(schemaCommand(["--json"])) as { $schema: string; properties: Record<string, unknown> };
    assert.equal(parsed.$schema, "https://json-schema.org/draft/2020-12/schema");
    assert.ok("finish" in parsed.properties);
    assert.ok("session" in parsed.properties);

    assert.throws(() => schemaCommand(["--bogus"]), /unknown argument/);
  });
});
