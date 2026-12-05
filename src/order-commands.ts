import { splitFlag } from "./flags.ts";
import { OrderBook, type CloseOutcome, type Order, type OrderScope } from "./orders.ts";

/**
 * `autopilot order [--for <row>] [--after <row>] <text>` opens an order and
 * `autopilot order close <number> [--why <evidence>]` closes one;
 * a running session is given a matching order at the next prompt the loop sends it, and every new session is given
 * every open order that applies to its row. Neither needs the loop to be running.
 *
 * @example
 * await orderCommand(".autopilot-run", ["Fix", "DEF-201", "first."]); // "opened order 1"
 */
export async function orderCommand(runDir: string, args: string[]): Promise<string> {
  const book = new OrderBook(runDir);
  if (args[0] === "close") return closeByOrchestrator(book, args.slice(1));
  const { scope, rest } = splitOrderScope(args);
  return `opened order ${(await book.open(orderText(rest), new Date(), scope)).id}`;
}

function splitOrderScope(args: string[]): { scope: OrderScope; rest: string[] } {
  const { value: forRow, rest: afterFor } = splitFlag(args, "--for", "a backlog row id");
  const { value: afterRow, rest } = splitFlag(afterFor, "--after", "a backlog row id");
  if (forRow !== null && afterRow !== null && forRow === afterRow) {
    throw new Error(`--for and --after cannot both be ${JSON.stringify(forRow)}: such an order can never apply`);
  }
  return {
    scope: {
      ...(forRow === null ? {} : { forRow }),
      ...(afterRow === null ? {} : { afterRow }),
    },
    rest,
  };
}

/**
 * The order's text, refusing a flag or a lone word: `--help` and `list` typed to read the usage each became an
 * order that every later session would have been given.
 */
function orderText(args: string[]): string {
  const text = args.join(" ").trim();
  if (text.startsWith("-") || !/\s/.test(text)) {
    throw new Error(`autopilot order takes [--for <row>] [--after <row>] <text> as a sentence, or close <number> [--why <evidence>]; \`autopilot orders\` lists them; got ${JSON.stringify(args)}`);
  }
  return text;
}

async function closeByOrchestrator(book: OrderBook, args: string[]): Promise<string> {
  const { value, rest } = splitFlag(args, "--why", "evidence for the journal");
  const [number = "", ...trailing] = rest;
  if (!/^\d+$/.test(number)) throw new Error(`autopilot order close takes an order number, got ${JSON.stringify(number)}`);
  const result = value === null ? "closed by the orchestrator" : [value, ...trailing].join(" ");
  const outcome = await book.close(Number(number), { result, by: "the orchestrator" }, new Date());
  if (outcome === "unknown") throw new Error(`no order ${number} was ever opened; \`autopilot orders\` lists them`);
  return CLOSE_LINES[outcome](number);
}

const CLOSE_LINES: Record<Exclude<CloseOutcome, "unknown">, (id: string) => string> = {
  closed: (id) => `closed order ${id}`,
  "already closed": (id) => `order ${id} was already closed`,
};

function scopeLabel(order: Order): string {
  const parts = [
    ...(order.forRow === undefined ? [] : [`for ${order.forRow}`]),
    ...(order.afterRow === undefined ? [] : [`after ${order.afterRow}`]),
  ];
  return parts.length === 0 ? "" : `[${parts.join(", ")}] `;
}

/**
 * `autopilot orders`: what is open, then what was closed, by whom and on what evidence.
 *
 * @example
 * await listOrders(".autopilot-run"); // "open\n  2  Name the files you read.\nclosed\n  1  by the worker: commit a1b2…"
 */
export async function listOrders(runDir: string): Promise<string> {
  const book = new OrderBook(runDir);
  const open = (await book.openOrders()).map((order) => `  ${order.id}  ${scopeLabel(order)}${order.text}`);
  const closed = (await book.closedOrders()).map((closure) => `  ${closure.id}  by ${closure.by}: ${closure.result}`);
  if (open.length + closed.length === 0) return "no orders: `autopilot order <text>` opens one";
  return [...(open.length > 0 ? ["open", ...open] : []), ...(closed.length > 0 ? ["closed", ...closed] : [])].join("\n");
}
