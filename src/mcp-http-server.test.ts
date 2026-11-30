import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { McpToolServer, type McpTool } from "./mcp-http-server.ts";

const ECHO: McpTool = {
  name: "echo",
  description: "Returns its text.",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  run: async (args) => {
    const { text } = args as { text?: unknown };
    if (typeof text !== "string") throw new Error(`text: expected a string, got ${JSON.stringify(text)}`);
    return `echo:${text}`;
  },
};

let running: McpToolServer | null = null;
afterEach(async () => {
  await running?.stop();
  running = null;
});

async function start(tools: McpTool[] = [ECHO], keepAliveMs = 30_000) {
  running = new McpToolServer(tools, "autopilot", keepAliveMs);
  const ref = await running.start();
  const post = (body: unknown, token: string | null = running!.token) =>
    fetch(ref.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
      body: JSON.stringify(body),
    });
  return { ref, post };
}

const rpc = (method: string, params: unknown = {}) => ({ jsonrpc: "2.0", id: 1, method, params });
const notification = (method: string) => ({ jsonrpc: "2.0", method, params: {} });

/** What a reply carries, as the tests read it. */
type Body = {
  result: { protocolVersion?: string; capabilities?: unknown; tools?: { name: string }[]; isError?: boolean; content: { text: string }[] };
  error: { message: string };
};
const read = async (response: Response): Promise<Body> => (await response.json()) as Body;

describe("McpToolServer", () => {
  it("offers itself to an ACP agent as an http server on the loopback, with a bearer header", async () => {
    const { ref } = await start();

    assert.match(ref.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.equal(ref.type, "http");
    assert.deepEqual(ref.headers, [{ name: "authorization", value: `Bearer ${running!.token}` }]);
  });

  it("answers initialize with the protocol version the client asked for and a tools capability", async () => {
    const { post } = await start();

    const body = await read(await post(rpc("initialize", { protocolVersion: "2025-06-18" })));

    assert.equal(body.result.protocolVersion, "2025-06-18");
    assert.deepEqual(body.result.capabilities, { tools: {} });
  });

  it("lists its tools and runs one, returning its text", async () => {
    const { post } = await start();

    const listed = await read(await post(rpc("tools/list")));
    const called = await read(await post(rpc("tools/call", { name: "echo", arguments: { text: "hi" } })));

    assert.deepEqual(listed.result.tools?.map((tool) => tool.name), ["echo"]);
    assert.deepEqual(called.result, { content: [{ type: "text", text: "echo:hi" }] });
  });

  it("reports a tool that rejects its arguments as an error result the model can read and retry", async () => {
    const { post } = await start();

    const body = await read(await post(rpc("tools/call", { name: "echo", arguments: { text: 3 } })));

    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0]?.text ?? "", /text: expected a string, got 3/);
  });

  it("refuses a request without the session's token, and every other route and method", async () => {
    const { ref, post } = await start();

    assert.equal((await post(rpc("tools/list"), null)).status, 401);
    assert.equal((await post(rpc("tools/list"), "wrong")).status, 401);
    assert.equal((await fetch(ref.url, { headers: { authorization: `Bearer ${running!.token}` } })).status, 405);
    assert.equal((await fetch(ref.url.replace("/mcp", "/other"), { method: "POST", headers: { authorization: `Bearer ${running!.token}` } })).status, 404);
  });

  it("acknowledges a notification with no body, and refuses an unknown method or tool by name", async () => {
    const { post } = await start();

    assert.equal((await post(notification("notifications/initialized"))).status, 202);
    const unknownMethod = await read(await post(rpc("resources/list")));
    const unknownTool = await read(await post(rpc("tools/call", { name: "nope", arguments: {} })));

    assert.match(unknownMethod.error.message, /resources\/list/);
    assert.match(unknownTool.error.message, /unknown tool "nope"; expected one of echo/);
  });

  it("refuses a body that is not JSON-RPC, and one over the size limit", async () => {
    const { ref, post } = await start();

    assert.equal((await post("not an object")).status, 400);
    const big = await fetch(ref.url, { method: "POST", headers: { authorization: `Bearer ${running!.token}` }, body: "x".repeat(2_000_000) });
    assert.equal(big.status, 413);
  });

  it("waits for a tool that takes its time, since an orchestrator may take minutes to answer", async () => {
    const slow: McpTool = { ...ECHO, name: "slow", run: () => new Promise((resolve) => setTimeout(() => resolve("late"), 150)) };
    const { post } = await start([slow]);

    const body = await read(await post(rpc("tools/call", { name: "slow", arguments: {} })));

    assert.equal(body.result.content[0]?.text, "late");
  });

  it("stops cleanly when it was never started, as a session that failed before it opened must", async () => {
    const never = new McpToolServer([ECHO]);

    await assert.doesNotReject(never.stop());
  });

  it("keeps a call alive with progress notifications while its tool runs, when the client asked for them", async () => {
    const slow: McpTool = { ...ECHO, name: "slow", run: () => new Promise((resolve) => setTimeout(() => resolve("late"), 150)) };
    const { post } = await start([slow], 20);

    const response = await post({ ...rpc("tools/call", { name: "slow", arguments: {} }), params: { name: "slow", arguments: {}, _meta: { progressToken: 7 } } });
    const events = (await response.text()).split("\n\n").filter((chunk) => chunk !== "").map((chunk) => JSON.parse(chunk.replace(/^.*\ndata: /s, "")) as { id?: number; method?: string; params?: { progressToken: number; progress: number }; result?: Body["result"] });

    assert.equal(response.headers.get("content-type"), "text/event-stream");
    const progress = events.filter((event) => event.method === "notifications/progress");
    assert.ok(progress.length >= 2, `expected at least 2 progress events, got ${progress.length}`);
    assert.deepEqual(progress.map((event) => event.params?.progress), progress.map((_, at) => at + 1));
    assert.ok(progress.every((event) => event.params?.progressToken === 7));
    assert.equal(events.at(-1)?.id, 1);
    assert.equal(events.at(-1)?.result?.content[0]?.text, "late");
  });

  it("answers with plain JSON when the client asked for no progress", async () => {
    const { post } = await start([ECHO], 20);

    const response = await post(rpc("tools/call", { name: "echo", arguments: { text: "hi" } }));

    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
  });
});

