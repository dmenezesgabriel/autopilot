import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { orderCommand } from "./order-commands.ts";
import { OrderBook } from "./orders.ts";

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "order-commands-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("orderCommand", () => {
  // An orchestrator typed `autopilot order --help` and `autopilot order list` to read the usage, and each
  // became an order every later session would have been given.
  for (const args of [["--help"], ["-h"], ["list"], ["help"]]) {
    it(`refuses ${JSON.stringify(args)} as an order's text and opens nothing`, async () => {
      await assert.rejects(orderCommand(dir, args), /autopilot order takes/);
      assert.deepEqual(await new OrderBook(dir).openOrders(), []);
    });
  }

  it("opens an order whose text is a sentence", async () => {
    assert.equal(await orderCommand(dir, ["Fix", "DEF-201", "first."]), "opened order 1");
  });
});
