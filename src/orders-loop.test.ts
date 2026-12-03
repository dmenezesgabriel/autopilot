import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, it } from "node:test";
import { GIT_AUTHOR, runLoop, shipRow, type LoopResult } from "./testing/loop-harness.ts";

const run = promisify(execFile);
const CLI = new URL("./cli.ts", import.meta.url).pathname;

/** Runs `autopilot <args> --repo <dir>` as an orchestrator would, and returns what it printed. */
async function autopilot(dir: string, ...args: string[]): Promise<string> {
  return (await run(process.execPath, ["--experimental-transform-types", "--no-warnings", CLI, ...args, "--repo", dir])).stdout;
}

const results: LoopResult[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const result of results.splice(0)) await result.cleanup();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("orders in a running loop", () => {
  it("gives each session the open orders and closes the one a commit's trailer names", async () => {
    const result = await runLoop({
      workflow: "",
      beforeStart: async (dir) => {
        await autopilot(dir, "order", "Fix DEF-201 first.");
        await autopilot(dir, "order", "Name the files you read.");
      },
      sessions: [
        { plan: "Ship R-1.", work: `${shipRow("R-1", "R-2", "ship R-1")}; git ${GIT_AUTHOR} commit -q --amend -m "ship R-1" -m "DEF-201 fixed." -m "Order-Done: 1"` },
        { plan: "Ship R-2.", work: shipRow("R-2", null, "ship R-2") },
      ],
    });
    results.push(result);

    assert.match(await result.state("prompts-1.log"), /- 1: Fix DEF-201 first\.\n- 2: Name the files you read\./);
    const closed = result.events.find((event) => event["type"] === "order_closed");
    assert.equal(closed?.["id"], 1);
    assert.match(String(closed?.["commit"]), /^[0-9a-f]{40}$/);
    const second = await result.state("prompts-2.log");
    assert.match(second, /- 2: Name the files you read\./);
    assert.doesNotMatch(second, /- 1: Fix DEF-201/);
    assert.equal(result.exitCode, 0);
  });
});

describe("autopilot order and orders", () => {
  it("opens, lists and closes orders with the orchestrator's evidence, with no loop running", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orders-cli-"));
    dirs.push(dir);
    await writeFile(join(dir, "autopilot.yaml"), "version: 1\nrun_dir: .run\n");

    assert.equal((await autopilot(dir, "order", "Fix DEF-201 first.")).trim(), "opened order 1");
    await autopilot(dir, "order", "Name the files you read.");
    assert.equal((await autopilot(dir, "order", "close", "2", "--why", "named in 7a8be5ba")).trim(), "closed order 2");
    assert.equal((await autopilot(dir, "order", "close", "2", "--why", "again")).trim(), "order 2 was already closed");

    const listed = await autopilot(dir, "orders");
    assert.match(listed, /open\n {2}1 {2}Fix DEF-201 first\./);
    assert.match(listed, /closed\n {2}2 {2}by the orchestrator: named in 7a8be5ba/);
  });
});
