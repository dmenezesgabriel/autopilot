import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { messageOf } from "./error-message.ts";

/** One tool the loop offers an agent. `run` throws to report bad arguments; the model reads the message and may retry. */
export type McpTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(args: unknown): Promise<string>;
};

/** The shape an ACP `session/new` takes for an HTTP MCP server. */
export type McpServerRef = {
  type: "http";
  name: string;
  url: string;
  headers: { name: string; value: string }[];
};

type JsonRpcRequest = { jsonrpc: "2.0"; id?: number | string; method: string; params?: Record<string, unknown> };
type Reply = { result: unknown } | { error: { code: number; message: string } };

const ROUTE = "/mcp";
const MAX_BODY_BYTES = 1_000_000;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
/**
 * How often a call that asked for progress is told the tool is still running. opencode abandons a tool call
 * after about 360 s of silence and the model then asks again; progress notifications reset that clock
 * (measured on 2.0.10: one call stayed alive for 600 s with them, and was abandoned at about 360 s without).
 */
const DEFAULT_KEEP_ALIVE_MS = 30_000;

/**
 * A minimal MCP server (streamable HTTP, JSON replies only) that offers tools to the agent session that
 * holds its token. It binds to the loopback and refuses any request without the bearer token, so nothing
 * else on the host can call the tools. A tool call may take as long as it takes: the reply is sent when
 * `run` settles, and a call that sent a progress token is kept alive with progress notifications meanwhile.
 *
 * @example
 * const server = new McpToolServer([tool]);
 * const ref = await server.start(); // pass `ref` in session/new's mcpServers
 * await server.stop();
 */
export class McpToolServer {
  readonly token = randomBytes(32).toString("hex");
  private readonly http: Server;
  private readonly dispatch: Record<string, (params: Record<string, unknown>) => Promise<Reply>>;

  constructor(
    private readonly tools: McpTool[],
    private readonly name = "autopilot",
    private readonly keepAliveMs = DEFAULT_KEEP_ALIVE_MS,
  ) {
    this.http = createServer((req, res) => void this.handle(req, res));
    this.dispatch = {
      initialize: async (params) => ({ result: initializeResult(params) }),
      ping: async () => ({ result: {} }),
      "tools/list": async () => ({ result: { tools: this.tools.map(describeTool) } }),
      "tools/call": (params) => this.callTool(params),
    };
  }

  async start(): Promise<McpServerRef> {
    await new Promise<void>((resolve) => this.http.listen(0, "127.0.0.1", resolve));
    const { port } = this.http.address() as AddressInfo;
    const headers = [{ name: "authorization", value: `Bearer ${this.token}` }];
    return { type: "http", name: this.name, url: `http://127.0.0.1:${port}${ROUTE}`, headers };
  }

  async stop(): Promise<void> {
    this.http.closeAllConnections();
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.authorized(req)) return end(res, 401);
    if (req.url !== ROUTE) return end(res, 404);
    if (req.method !== "POST") return end(res, 405);
    const body = await readBody(req);
    if (body === null) return end(res, 413);
    const request = parseRequest(body);
    if (request === null) return end(res, 400);
    if (request.id === undefined) return end(res, 202);
    const token = progressTokenOf(request);
    if (token === undefined) return json(res, envelope(request.id, await this.reply(request)));
    return this.replyWithProgress(res, request.id, request, token);
  }

  /** Streams the reply: progress notifications every `keepAliveMs` while the tool runs, then the result, then the end. */
  private async replyWithProgress(res: ServerResponse, id: number | string, request: JsonRpcRequest, token: number | string): Promise<void> {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    let progress = 0;
    const tick = setInterval(() => event(res, progressNotification(token, (progress += 1))), this.keepAliveMs);
    res.on("close", () => clearInterval(tick));
    try {
      event(res, envelope(id, await this.reply(request)));
    } finally {
      clearInterval(tick);
      res.end();
    }
  }

  private authorized(req: IncomingMessage): boolean {
    const given = Buffer.from(req.headers.authorization ?? "");
    const wanted = Buffer.from(`Bearer ${this.token}`);
    return given.length === wanted.length && timingSafeEqual(given, wanted);
  }

  private async reply(request: JsonRpcRequest): Promise<Reply> {
    const handler = this.dispatch[request.method];
    if (!handler) return { error: { code: METHOD_NOT_FOUND, message: `method ${request.method} is not served; expected one of ${Object.keys(this.dispatch).join(", ")}` } };
    return handler(request.params ?? {});
  }

  private async callTool(params: Record<string, unknown>): Promise<Reply> {
    const tool = this.tools.find((candidate) => candidate.name === params["name"]);
    if (!tool) {
      const known = this.tools.map((candidate) => candidate.name).join(", ");
      return { error: { code: INVALID_PARAMS, message: `unknown tool ${JSON.stringify(params["name"])}; expected one of ${known}` } };
    }
    try {
      return { result: { content: [{ type: "text", text: await tool.run(params["arguments"]) }] } };
    } catch (error) {
      const message = messageOf(error);
      return { result: { isError: true, content: [{ type: "text", text: message }] } };
    }
  }
}

function envelope(id: number | string, reply: Reply): Record<string, unknown> {
  return { jsonrpc: "2.0", id, ...reply };
}

function progressNotification(token: number | string, progress: number): Record<string, unknown> {
  return { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress, message: "waiting for the tool" } };
}

/** The token a client sends to say it wants progress for this call, or undefined. */
function progressTokenOf(request: JsonRpcRequest): number | string | undefined {
  const token = (request.params?.["_meta"] as { progressToken?: unknown } | undefined)?.progressToken;
  return typeof token === "number" || typeof token === "string" ? token : undefined;
}

function initializeResult(params: Record<string, unknown>): unknown {
  return { protocolVersion: params["protocolVersion"], capabilities: { tools: {} }, serverInfo: { name: "autopilot", version: "1" } };
}

function describeTool(tool: McpTool): Record<string, unknown> {
  return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema };
}

/** The whole body, or null when it is over the limit (the rest is still read and dropped, so the client can be answered). */
async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  return size > MAX_BODY_BYTES ? null : Buffer.concat(chunks).toString("utf8");
}

function parseRequest(body: string): JsonRpcRequest | null {
  try {
    const parsed: unknown = JSON.parse(body);
    const request = parsed as Partial<JsonRpcRequest>;
    const isRequest = typeof parsed === "object" && parsed !== null && typeof request.method === "string";
    return isRequest ? (request as JsonRpcRequest) : null;
  } catch {
    return null;
  }
}

function end(res: ServerResponse, status: number): void {
  res.writeHead(status).end();
}

function event(res: ServerResponse, message: unknown): void {
  res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
}

function json(res: ServerResponse, body: unknown): void {
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
}
