import { randomUUID } from "node:crypto";
import { link, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { listDirIfPresent } from "./optional-file.ts";
import { ensurePrivateDir } from "./private-dir.ts";

/**
 * Orders: work the orchestrator hands the worker, kept open until a commit or the orchestrator closes it.
 * They replace one-time orders written into `rules:` with a prose expiry: one repository's workflow carried 19 of
 * them (32.6K characters in every session's prompt) after four days in which none was dropped, while each
 * session spent its opening re-deriving which still held (docs/rationale.md).
 *
 * Each order is one file and each close another, both created exclusively and never rewritten, so the loop
 * and `autopilot order` can write at the same time without losing either's write.
 */

/** The git trailer a worker's commit carries for each order it completes, as `Order-Done: 3`. */
export const ORDER_TRAILER = "Order-Done";

/** Optional backlog-row filter so future-slice orders wait out of the active session's prompt. */
export type OrderScope = { forRow?: string; afterRow?: string };
export type Order = { id: number; text: string; openedAt: string; forRow?: string; afterRow?: string };
export type OrderClosure = { id: number; result: string; by: string; closedAt: string };
export type CloseOutcome = "closed" | "already closed" | "unknown";

/** Whether `order` should be delivered to a session working on `row`. */
export function orderAppliesTo(order: Order, row: string): boolean {
  if (order.forRow !== undefined && order.forRow !== row) return false;
  if (order.afterRow !== undefined && order.afterRow === row) return false;
  return true;
}

const OPEN_FILE = /^(\d+)\.json$/;
const CLOSED_FILE = /^(\d+)\.closed\.json$/;

/** The orders of one run directory, under its `orders/`. */
export class OrderBook {
  private readonly dir: string;

  constructor(runDir: string) {
    this.dir = join(runDir, "orders");
  }

  /**
   * Opens an order with the next free number.
   *
   * @example
   * await new OrderBook(".autopilot-run").open("Fix DEF-201 before the next slice.", new Date()); // { id: 1, ... }
   */
  async open(text: string, now: Date, scope: OrderScope = {}): Promise<Order> {
    await ensurePrivateDir(this.dir);
    return this.claimNumber(text, now, scope, (await this.numbers(OPEN_FILE)).reduce((max, id) => Math.max(max, id), 0) + 1);
  }

  /** Closes an order with what shows it done; the first close stands and a later one changes nothing. */
  async close(id: number, how: { result: string; by: string }, now: Date): Promise<CloseOutcome> {
    if (!(await this.numbers(OPEN_FILE)).includes(id)) return "unknown";
    const closure: OrderClosure = { id, ...how, closedAt: now.toISOString() };
    const written = await createOnly(join(this.dir, `${id}.closed.json`), JSON.stringify(closure));
    return written ? "closed" : "already closed";
  }

  /** The orders still open, oldest first: what the next session is given. */
  async openOrders(): Promise<Order[]> {
    const closed = new Set(await this.numbers(CLOSED_FILE));
    const open = (await this.numbers(OPEN_FILE)).filter((id) => !closed.has(id));
    return Promise.all(open.map((id) => this.read<Order>(`${id}.json`)));
  }

  /** How each closed order was closed, oldest order first. */
  async closedOrders(): Promise<OrderClosure[]> {
    return Promise.all((await this.numbers(CLOSED_FILE)).map((id) => this.read<OrderClosure>(`${id}.closed.json`)));
  }

  /** Two orders opened at once may pick the same number; the one whose file exists first keeps it. */
  private async claimNumber(text: string, now: Date, scope: OrderScope, id: number): Promise<Order> {
    const order: Order = {
      id,
      text,
      openedAt: now.toISOString(),
      ...(scope.forRow === undefined ? {} : { forRow: scope.forRow }),
      ...(scope.afterRow === undefined ? {} : { afterRow: scope.afterRow }),
    };
    if (await createOnly(join(this.dir, `${id}.json`), JSON.stringify(order))) return order;
    return this.claimNumber(text, now, scope, id + 1);
  }

  private async numbers(pattern: RegExp): Promise<number[]> {
    const names = await listDirIfPresent(this.dir);
    const ids = names.flatMap((name) => pattern.exec(name)?.slice(1, 2) ?? []);
    return ids.map(Number).sort((a, b) => a - b);
  }

  private async read<T>(name: string): Promise<T> {
    return JSON.parse(await readFile(join(this.dir, name), "utf8")) as T;
  }
}

/**
 * Writes a file that must not exist yet; false when it does. The text is written whole under a temporary name
 * and then linked into place: `writeFile` with `wx` creates the file before it writes it, so a session starting
 * at that moment read the order half written and failed to parse it. `link` refuses a name that exists, as `wx` did.
 */
async function createOnly(path: string, text: string): Promise<boolean> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, text);
  try {
    await link(temporary, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}

/** One commit's `Order-Done` trailer, as git prints it: the values of several trailers joined by commas. */
export type OrderTrailer = { commit: string; value: string };

/**
 * Each order a commit range says it completed, with the commit that says so, oldest commit first. A value that
 * is not an order number names no order.
 *
 * @example
 * ordersDone([{ commit: "a1b2", value: "3, 4" }]); // [{ id: 3, commit: "a1b2" }, { id: 4, commit: "a1b2" }]
 */
export function ordersDone(trailers: OrderTrailer[]): Array<{ id: number; commit: string }> {
  return trailers.flatMap(({ commit, value }) =>
    value
      .split(",")
      .map((part) => part.trim())
      .filter((part) => /^\d+$/.test(part))
      .map((part) => ({ id: Number(part), commit })),
  );
}

/**
 * The prompt block that gives a session the open orders, or null with none open. Its wording was tried on the
 * worker model before it shipped: two runs of opencode-go/deepseek-v4.1-flash each put the trailer on the one
 * commit that completed its order, left an order whose condition did not hold open, and said why.
 */
export function ordersPrompt(orders: Order[]): string | null {
  if (orders.length === 0) return null;
  return ["Open orders from the orchestrator. Each binds until it is closed.", ...orderLines(orders)].join("\n");
}

/**
 * The orders opened while a session ran, for the next prompt the loop sends it. Without this a new order
 * waited for the next session: three of one repository's orders waited 217 to 608 minutes (2026-12-04).
 *
 * @example
 * newOrdersPrompt([{ id: 7, text: "Add the relaunch step.", openedAt: "…" }]); // "New orders … - 7: Add the relaunch step."
 */
export function newOrdersPrompt(orders: Order[]): string {
  return [
    "New orders from the orchestrator, opened while you worked. Each binds from now until it is closed, as the orders you were given at the start do.",
    ...orderLines(orders),
  ].join("\n");
}

function orderLines(orders: Order[]): string[] {
  return [
    `When a commit of yours completes one, end that commit's message with a trailer line \`${ORDER_TRAILER}: <number>\`, one per order it completes, after a blank line, and say in the body what shows it done.`,
    "Never add the trailer for an order the commit does not complete. An order you cannot complete now stays open: say why in your last message.",
    ...orders.map((order) => `- ${order.id}: ${order.text}`),
  ];
}
