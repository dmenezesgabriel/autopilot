import { messageOf } from "./error-message.ts";
import type { LoopEvent } from "./event-registry.ts";
import { newOrdersPrompt, orderAppliesTo, type Order } from "./orders.ts";

/** Where the open orders are read from; `OrderBook` is the real one. */
export interface OpenOrderSource {
  openOrders(): Promise<Order[]>;
}

/**
 * The orders one session has been given: the open ones in its opening prompt, and each opened later in
 * the next prompt the loop sends it (a reply, an answer, the resume after background work), since ACP has
 * no way into a turn that is running; each order is given once, and each giving is journaled as
 * `orders_given` so its delay can be measured against the next session's start.
 */
export class SessionOrders {
  private readonly given = new Set<number>();
  private lastError: string | null = null;

  constructor(
    private readonly source: OpenOrderSource,
    private readonly emit: (event: LoopEvent) => Promise<void>,
    private readonly row?: string,
  ) {}

  /**
   * The open orders for the session's opening prompt, each counted as given; none when they cannot be read.
   *
   * @example
   * const orders = await sessionOrders.opening(); // [{ id: 2, text: "Name the files you read.", openedAt: "…" }]
   */
  async opening(): Promise<Order[]> {
    const open = await this.readable();
    for (const order of open) this.given.add(order.id);
    return open;
  }

  /**
   * The prompt text for orders opened since the session was last given any, or null when there are none.
   *
   * @example
   * const text = await orders.news(); // "New orders from the orchestrator, … - 7: Add the relaunch step."
   */
  async news(): Promise<string | null> {
    const fresh = (await this.readable()).filter((order) => !this.given.has(order.id));
    if (fresh.length === 0) return null;
    for (const order of fresh) this.given.add(order.id);
    await this.emit({ type: "orders_given", ids: fresh.map((order) => order.id) });
    return newOrdersPrompt(fresh);
  }

  /**
   * The open orders, or none when they cannot be read. This runs at every turn, so an unreadable file is
   * journaled when its error first appears or changes, not once a turn until someone fixes it.
   */
  private async readable(): Promise<Order[]> {
    try {
      const open = await this.source.openOrders();
      return this.row === undefined ? open : open.filter((order) => orderAppliesTo(order, this.row as string));
    } catch (error) {
      const message = messageOf(error);
      if (message !== this.lastError) await this.emit({ type: "orders_unreadable", error: message });
      this.lastError = message;
      return [];
    }
  }
}
