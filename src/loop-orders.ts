import { messageOf } from "./error-message.ts";
import type { LoopContext } from "./loop-context.ts";
import { OrderBook, ORDER_TRAILER, ordersDone } from "./orders.ts";

/**
 * Closing the orders an iteration's commits say they completed (giving them is `SessionOrders`). It may not
 * end the loop: trailers or orders it cannot read are journaled as `orders_unreadable` for the orchestrator,
 * as a corrupt `rotation.json` counts as no marks.
 */

/**
 * Closes each open order that a commit since `from` names in its `Order-Done` trailer, and journals the close;
 * a trailer naming an order that was never opened is journaled too, since the worker believes it closed one.
 * Any outcome counts, since a yielded or stalled iteration may still have committed the work.
 *
 * @example
 * await closeDoneOrders(context, startHead); // journals order_closed { id: 1, commit: "a1b2…" }
 */
export async function closeDoneOrders(context: LoopContext, from: string): Promise<void> {
  try {
    await closeEach(context, from);
  } catch (error) {
    await context.emit({ type: "orders_unreadable", error: messageOf(error) });
  }
}

async function closeEach(context: LoopContext, from: string): Promise<void> {
  const trailers = await context.git.trailerValues(from, await context.git.head(), ORDER_TRAILER);
  const book = new OrderBook(context.runDir.path);
  for (const { id, commit } of ordersDone(trailers)) {
    const outcome = await book.close(id, { result: `commit ${commit}`, by: "the worker" }, new Date());
    if (outcome === "closed") await context.emit({ type: "order_closed", id, commit });
    if (outcome === "unknown") await context.emit({ type: "order_trailer_unknown", id, commit });
  }
}
