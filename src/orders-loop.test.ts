import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

  // An order used to wait for the next session: three of one repository's orders waited 217 to 608 minutes while the
  // running session passed turn boundaries where the loop was prompting it anyway (2026-12-04).
  it("gives an order opened mid-session to that session's next prompt, once, and journals it", async () => {
    const result = await runLoop({
      workflow: "",
      beforeStart: async (dir) => void (await autopilot(dir, "order", "Fix DEF-201 first.")),
      sessions: [{ plan: "Ship R-1.", silentFirstTurn: "I will wait for my job.", work: shipRow("R-1", null, "ship R-1") }],
      during: async (live) => {
        const asked = await live.waitForEvent("needs_reply");
        await live.cli("order", "Add the relaunch step.");
        await live.cli("reply", String(asked["id"]), "Your job is still running; wait for it in this turn.");
      },
    });
    results.push(result);

    const prompts = (await result.state("prompts-1.log")).split(/\n(?=New orders from the orchestrator)/);
    assert.equal(prompts.length, 2, "the new order is given exactly once");
    assert.match(prompts[1] ?? "", /^New orders from the orchestrator, opened while you worked\.[\s\S]*- 2: Add the relaunch step\./);
    assert.doesNotMatch(prompts[1] ?? "", /- 1: Fix DEF-201/);
    const given = result.events.filter((event) => event["type"] === "orders_given");
    assert.deepEqual(given.map((event) => event["ids"]), [[2]]);
    assert.equal(result.exitCode, 0);
  });

  // Devin appends its own sign-off paragraph after the worker's message, and git reads trailers only from the
  // last paragraph, so `Order-Done` there was never seen and two orders stayed open (a live loop, 2026-12-04).
  it("closes the order even when the harness appends its own sign-off paragraph after the trailer", async () => {
    const signOff = `-m "Generated with [Devin](https://devin.ai)" -m "Co-Authored-By: Devin <bot@users.noreply.github.com>"`;
    const result = await runLoop({
      workflow: "",
      beforeStart: async (dir) => void (await autopilot(dir, "order", "Fix DEF-201 first.")),
      sessions: [{ plan: "Ship R-1.", work: `${shipRow("R-1", null, "ship R-1")}; git ${GIT_AUTHOR} commit -q --amend -m "ship R-1" -m "Order-Done: 1" ${signOff}` }],
    });
    results.push(result);

    const closed = result.events.find((event) => event["type"] === "order_closed");
    assert.equal(closed?.["id"], 1);
    assert.equal(result.exitCode, 0);
  });
});

describe("orders the loop cannot use", () => {
  it("journals a trailer that names no order instead of dropping it, and goes on", async () => {
    const result = await runLoop({
      workflow: "",
      beforeStart: async (dir) => void (await autopilot(dir, "order", "Fix DEF-201 first.")),
      sessions: [{ plan: "Ship R-1.", work: `${shipRow("R-1", null, "ship R-1")}; git ${GIT_AUTHOR} commit -q --amend -m "ship R-1" -m "Order-Done: 7"` }],
    });
    results.push(result);

    const unknown = result.events.find((event) => event["type"] === "order_trailer_unknown");
    assert.equal(unknown?.["id"], 7);
    assert.match(String(unknown?.["commit"]), /^[0-9a-f]{40}$/);
    assert.equal(result.events.some((event) => event["type"] === "order_closed"), false);
    assert.equal(result.exitCode, 0);
  });

  it("journals orders it cannot read and runs the session without them, instead of crashing", async () => {
    const result = await runLoop({
      workflow: "",
      beforeStart: async (dir) => void (await mkdir(join(dir, ".run", "orders", "1.json"), { recursive: true })),
      sessions: [{ plan: "Ship R-1.", work: `${shipRow("R-1", null, "ship R-1")}; git ${GIT_AUTHOR} commit -q --amend -m "ship R-1" -m "Order-Done: 1"` }],
    });
    results.push(result);

    const unreadable = result.events.filter((event) => event["type"] === "orders_unreadable");
    assert.ok(unreadable.length >= 1);
    assert.match(String(unreadable[0]?.["error"]), /EISDIR/);
    assert.doesNotMatch(await result.state("prompts-1.log"), /Open orders from the orchestrator/);
    assert.deepEqual(result.commits, ["ship R-1"]);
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
