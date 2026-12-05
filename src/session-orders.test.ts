import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LoopEvent } from "./event-registry.ts";
import type { Order } from "./orders.ts";
import { SessionOrders, type OpenOrderSource } from "./session-orders.ts";

/** The orders file as the orchestrator leaves it between two reads: a list to return, or an error to raise. */
class FakeOrderSource implements OpenOrderSource {
  open: Order[] = [];
  failure: Error | null = null;

  async openOrders(): Promise<Order[]> {
    if (this.failure !== null) throw this.failure;
    return this.open;
  }
}

/** The journal, kept in memory. */
class FakeJournal {
  readonly events: LoopEvent[] = [];
  readonly emit = async (event: LoopEvent): Promise<void> => void this.events.push(event);
}

const order = (id: number, text: string): Order => ({ id, text, openedAt: "2026-12-04T20:55:53.879Z" });

describe("SessionOrders", () => {
  it("gives nothing while no order was opened since the session's opening prompt", async () => {
    const source = new FakeOrderSource();
    source.open = [order(1, "Fix DEF-201 first.")];
    const journal = new FakeJournal();
    const orders = new SessionOrders(source, journal.emit);

    assert.deepEqual(await orders.opening(), source.open);
    assert.equal(await orders.news(), null);
    assert.deepEqual(journal.events, []);
  });

  it("gives an order opened mid-session once, and journals which", async () => {
    const source = new FakeOrderSource();
    const journal = new FakeJournal();
    const orders = new SessionOrders(source, journal.emit);
    await orders.opening();
    source.open = [order(7, "Add the relaunch step.")];

    const first = await orders.news();
    const second = await orders.news();

    assert.match(first ?? "", /- 7: Add the relaunch step\./);
    assert.equal(second, null);
    assert.deepEqual(journal.events, [{ type: "orders_given", ids: [7] }]);
  });

  it("journals an unreadable orders file once per distinct error, from the opening prompt through every turn", async () => {
    const source = new FakeOrderSource();
    const journal = new FakeJournal();
    const orders = new SessionOrders(source, journal.emit);
    source.failure = new Error("orders/3.json: Unexpected end of JSON input");

    assert.deepEqual(await orders.opening(), []);
    assert.equal(await orders.news(), null);
    assert.equal(await orders.news(), null);
    source.failure = new Error("orders/4.json: Unexpected token");
    await orders.news();

    assert.deepEqual(journal.events.map((event) => event["error"]), [
      "orders/3.json: Unexpected end of JSON input",
      "orders/4.json: Unexpected token",
    ]);
  });

  it("delivers only orders that apply to the session's active row, both at start and mid-session", async () => {
    const source = new FakeOrderSource();
    source.open = [
      order(1, "Global work."),
      { ...order(2, "Wait for SL-082."), forRow: "SL-082" },
      { ...order(3, "Wait until SL-081 finishes."), afterRow: "SL-081" },
    ];
    const journal = new FakeJournal();
    const orders = new SessionOrders(source, journal.emit, "SL-081");

    assert.deepEqual((await orders.opening()).map((o) => o.id), [1]);
    source.open = [
      ...source.open,
      { ...order(4, "Also for SL-082."), forRow: "SL-082" },
      { ...order(5, "For SL-081 now."), forRow: "SL-081" },
    ];
    const mid = await orders.news();

    assert.match(mid ?? "", /- 5: For SL-081 now\./);
    assert.doesNotMatch(mid ?? "", /SL-082/);
    assert.deepEqual(journal.events, [{ type: "orders_given", ids: [5] }]);
  });
});
