import assert from "node:assert/strict";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { cli } from "./cli.ts";

const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

/** Runs the CLI as a person would, returning its exit code and what it printed. */
async function run(argv: string[]): Promise<{ code: number; printed: string }> {
  const lines: string[] = [];
  const log = mock.method(console, "log", (line: string) => void lines.push(line));
  try {
    return { code: await cli(argv), printed: lines.join("\n") };
  } finally {
    log.mock.restore();
  }
}

describe("autopilot <command> --help", () => {
  let repo = "";
  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), "cli-help-"));
    await writeFile(join(repo, "autopilot.yaml"), "version: 1\nrun_dir: .run\n");
  });
  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  // An orchestrator ran `autopilot steer --help` to read its usage, and "--help" went to the worker as an
  // instruction, costing a turn (2026-12-11); `run --help` started a loop.
  for (const argv of [["steer", "--help"], ["reply", "r1", "--help"], ["answer", "q1", "-h"], ["order", "--help"]]) {
    it(`prints the usage for \`${argv.join(" ")}\` and sends nothing`, async () => {
      const { code, printed } = await run([...argv, "--repo", repo]);

      assert.equal(code, 0);
      assert.match(printed, /\n {2}steer /);
      assert.equal(await exists(join(repo, ".run")), false, "nothing was written to the run directory");
    });
  }

  it("prints the usage for `run --help` and starts no loop", async () => {
    const { code, printed } = await run(["run", "--help", "--repo", repo]);

    assert.equal(code, 0);
    assert.match(printed, /\n {2}run \[flags\]/);
    assert.equal(await exists(join(repo, ".run")), false, "no loop wrote a journal");
  });

  it("still sends a sentence that merely mentions --help", async () => {
    await assert.rejects(() => run(["steer", "explain what --help prints", "--repo", repo]), /no loop runs here/);
  });
});
