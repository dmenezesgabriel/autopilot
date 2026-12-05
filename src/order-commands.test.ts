import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { listOrders, orderCommand } from "./order-commands.ts";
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

  it("closes an order whether --why precedes or follows the order number", async () => {
    await orderCommand(dir, ["Fix", "DEF-201", "first."]);
    await orderCommand(dir, ["Fix", "DEF-202", "next."]);

    assert.equal(await orderCommand(dir, ["close", "1", "--why", "done in abc"]), "closed order 1");
    assert.equal(await orderCommand(dir, ["close", "--why", "superseded by 3", "2"]), "closed order 2");
    const closed = await new OrderBook(dir).closedOrders();
    assert.deepEqual(closed.map(({ id, result }) => ({ id, result })), [
      { id: 1, result: "done in abc" },
      { id: 2, result: "superseded by 3" },
    ]);
  });

  it("supports --for <row> and --after <row> scope flags and shows them in orders output", async () => {
    assert.equal(await orderCommand(dir, ["--for", "SL-082", "Write the web parity PRD."]), "opened order 1");
    assert.equal(await orderCommand(dir, ["Reorder the backlog.", "--after", "SL-081"]), "opened order 2");
    await assert.rejects(
      orderCommand(dir, ["--for", "SL-081", "--after", "SL-081", "Contradictory order."]),
      /cannot both be/,
    );

    const listing = await listOrders(dir);
    assert.match(listing, /1\s+\[for SL-082\] Write the web parity PRD\./);
    assert.match(listing, /2\s+\[after SL-081\] Reorder the backlog\./);
  });
});
