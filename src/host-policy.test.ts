import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { hostPolicyPath } from "./host-policy.ts";
import { loadWorkflow } from "./workflow.ts";
import { validate } from "./workflow-commands.ts";

describe("host policy", () => {
  const configHome = process.env["XDG_CONFIG_HOME"];
  let dir = "";
  let repoFile = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "host-policy-"));
    repoFile = join(dir, "autopilot.yaml");
    await mkdir(join(dir, "autopilot"));
    process.env["XDG_CONFIG_HOME"] = dir;
  });
  afterEach(async () => {
    if (configHome === undefined) delete process.env["XDG_CONFIG_HOME"];
    else process.env["XDG_CONFIG_HOME"] = configHome;
    await rm(dir, { recursive: true, force: true });
  });
  const writeHost = (source: string): Promise<void> => writeFile(hostPolicyPath(), source);

  it("lives under XDG_CONFIG_HOME, else ~/.config", () => {
    assert.equal(hostPolicyPath({ XDG_CONFIG_HOME: "/x" }), "/x/autopilot/host.yaml");
    assert.equal(hostPolicyPath({}), join(homedir(), ".config/autopilot/host.yaml"));
  });

  it("goes underneath the repository and its bases: rules come first, and the repository's own values win", async () => {
    await writeHost("version: 1\nrules: [Host rule.]\npreflight: { min_available_gb: 4, max_load: 24 }\n");
    await writeFile(join(dir, "base.yaml"), "version: 1\nrules: [Base rule.]\npreflight: { max_load: 12 }\n");
    await writeFile(repoFile, "version: 1\nextends: base.yaml\nrules: [Repo rule.]\n");

    const workflow = await loadWorkflow(repoFile, true);

    assert.deepEqual(workflow.rules, ["Host rule.", "Base rule.", "Repo rule."]);
    assert.equal(workflow.minAvailableGb, 4);
    assert.equal(workflow.maxLoad, 12);
    assert.deepEqual(workflow.extends, [hostPolicyPath(), "base.yaml"]);
  });

  it("reaches a repository with no workflow file, and changes nothing on a host without a policy", async () => {
    assert.deepEqual((await loadWorkflow(repoFile, false)).rules, []);
    assert.deepEqual((await loadWorkflow(repoFile, false)).extends, []);

    await writeHost("version: 1\nrules: [Host rule.]\n");

    assert.deepEqual((await loadWorkflow(repoFile, false)).rules, ["Host rule."]);
    await assert.rejects(() => loadWorkflow(repoFile, true), /autopilot\.yaml does not exist/);
  });

  it("says a rule once when the repository, or a resolved copy of its workflow, already states it", async () => {
    await writeHost("version: 1\nrules: [Host rule., Shared rule.]\n");
    await writeFile(repoFile, "version: 1\nrules: [Shared rule., Repo rule.]\n");
    const resolved = await validate(["--repo", dir, "--resolved"]);

    assert.match(resolved, new RegExp(`# Merged extends: ${hostPolicyPath()}`));
    await writeFile(repoFile, resolved);

    assert.deepEqual((await loadWorkflow(repoFile, true)).rules, ["Host rule.", "Shared rule.", "Repo rule."]);
  });

  it("refuses a key that belongs to one repository, a bad value and a missing version, naming the host file", async () => {
    await writeFile(repoFile, "version: 1\n");
    for (const [source, message] of [
      ["version: 1\nharness: claude\n", /host\.yaml: unknown key "harness"/],
      ["version: 1\npreflight: { min_available_gb: -1 }\n", /host\.yaml\.preflight\.min_available_gb: expected a number 0 or above/],
      ["rules: [x]\n", /host\.yaml: version is missing/],
    ] as const) {
      await writeHost(source);
      await assert.rejects(() => loadWorkflow(repoFile, true), message);
    }
  });
});
