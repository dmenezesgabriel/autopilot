import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { newOrdersPrompt, orderAppliesTo, OrderBook, ordersDone, ordersPrompt, ORDER_TRAILER } from "./orders.ts";

let dir = "";
const NOW = new Date("2026-12-03T20:00:00Z");

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orders-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("OrderBook", () => {
  it("numbers orders from 1 and lists the open ones oldest first", async () => {
    const book = new OrderBook(dir);

    await book.open("Fix DEF-201 first.", NOW);
    await book.open("Name the files you read.", NOW);

    assert.deepEqual(
      (await book.openOrders()).map(({ id, text }) => ({ id, text })),
      [{ id: 1, text: "Fix DEF-201 first." }, { id: 2, text: "Name the files you read." }],
    );
  });

  it("gives orders opened at the same time different numbers", async () => {
    const book = new OrderBook(dir);

    const opened = await Promise.all(["a", "b", "c", "d"].map((text) => book.open(text, NOW)));

    assert.deepEqual(opened.map((order) => order.id).sort(), [1, 2, 3, 4]);
  });

  it("never shows a reader an order or a close that is not written whole", async () => {
    const book = new OrderBook(dir);
    // A long text widens the time a non-atomic write leaves the file part written.
    const text = "x ".repeat(2_000_000);
    const writes = Promise.all(Array.from({ length: 10 }, async (_, at) => {
      const order = await book.open(text, NOW);
      if (at % 2 === 0) await book.close(order.id, { result: "done", by: "a test" }, NOW);
    }));
    let writing = true;
    const reads = (async () => {
      while (writing) await Promise.all([book.openOrders(), book.closedOrders()]);
    })();

    await writes.finally(() => (writing = false));
    await reads;
    assert.equal((await book.openOrders()).length, 5);
  });

  it("drops a closed order from the open ones and keeps its result", async () => {
    const book = new OrderBook(dir);
    await book.open("Fix DEF-201 first.", NOW);
    await book.open("Name the files you read.", NOW);

    const outcome = await book.close(1, { result: "commit abc123", by: "worker" }, NOW);

    assert.equal(outcome, "closed");
    assert.deepEqual((await book.openOrders()).map((order) => order.id), [2]);
    assert.deepEqual((await book.closedOrders()).map(({ id, result, by }) => ({ id, result, by })), [{ id: 1, result: "commit abc123", by: "worker" }]);
  });

  it("keeps the first close of an order and says a second one changed nothing", async () => {
    const book = new OrderBook(dir);
    await book.open("Fix DEF-201 first.", NOW);
    await book.close(1, { result: "commit abc123", by: "worker" }, NOW);

    const again = await book.close(1, { result: "by hand", by: "orchestrator" }, NOW);

    assert.equal(again, "already closed");
    assert.equal((await book.closedOrders())[0]?.result, "commit abc123");
  });

  it("refuses to close an order that was never opened", async () => {
    const book = new OrderBook(dir);

    assert.equal(await book.close(9, { result: "x", by: "worker" }, NOW), "unknown");
  });

  it("has no orders before the first one is opened", async () => {
    assert.deepEqual(await new OrderBook(join(dir, "never-made")).openOrders(), []);
  });

  it("persists optional row scope (--for / --after) and filters which row an order applies to", async () => {
    const book = new OrderBook(dir);
    const global = await book.open("Applies everywhere.", NOW);
    const only82 = await book.open("Web parity pass.", NOW, { forRow: "SL-082" });
    const after81 = await book.open("Reorder backlog after SL-081.", NOW, { afterRow: "SL-081" });

    assert.equal(orderAppliesTo(global, "SL-081"), true);
    assert.equal(orderAppliesTo(only82, "SL-081"), false);
    assert.equal(orderAppliesTo(only82, "SL-082"), true);
    assert.equal(orderAppliesTo(after81, "SL-081"), false);
    assert.equal(orderAppliesTo(after81, "SL-072"), true);

    const read = await book.openOrders();
    assert.deepEqual(read.map(({ id, forRow, afterRow }) => ({ id, forRow, afterRow })), [
      { id: 1, forRow: undefined, afterRow: undefined },
      { id: 2, forRow: "SL-082", afterRow: undefined },
      { id: 3, forRow: undefined, afterRow: "SL-081" },
    ]);
  });
});

describe("ordersDone", () => {
  it("pairs each order number a trailer names with its commit, in commit order, and skips what is not a number", () => {
    const done = ordersDone([
      { commit: "aaa", value: "3" },
      { commit: "bbb", value: "4, 5" },
      { commit: "ccc", value: "#6 done" },
    ]);

    assert.deepEqual(done, [
      { id: 3, commit: "aaa" },
      { id: 4, commit: "bbb" },
      { id: 5, commit: "bbb" },
    ]);
  });
});

describe("ordersPrompt", () => {
  it("lists each open order with its number and says how a commit closes one", () => {
    const text = ordersPrompt([
      { id: 3, text: "Fix DEF-201 first.", openedAt: NOW.toISOString() },
      { id: 5, text: "Name the files you read.", openedAt: NOW.toISOString() },
    ]);

    assert.match(text ?? "", /- 3: Fix DEF-201 first\.\n- 5: Name the files you read\.$/);
    assert.match(text ?? "", new RegExp(`\`${ORDER_TRAILER}: <number>\``));
  });

  it("is nothing when no order is open", () => {
    assert.equal(ordersPrompt([]), null);
  });
});

describe("newOrdersPrompt", () => {
  it("says the orders arrived during the session and keeps the closing rule and the list", () => {
    const text = newOrdersPrompt([{ id: 7, text: "Add the relaunch step.", openedAt: NOW.toISOString() }]);

    assert.match(text, /^New orders from the orchestrator, opened while you worked\./);
    assert.match(text, new RegExp(`\`${ORDER_TRAILER}: <number>\``));
    assert.match(text, /- 7: Add the relaunch step\.$/);
  });
});
