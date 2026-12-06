import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { formatTranscriptTail, latestTranscriptIn, readTranscriptTail } from "./transcript-tail.ts";

const frame = (at: number, message: unknown): string =>
  JSON.stringify({ at, dir: "in", line: JSON.stringify(message) });

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tail-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("latestTranscriptIn", () => {
  it("picks the newest transcript across raw and gzipped files and returns null when none exist", async () => {
    assert.equal(await latestTranscriptIn(dir), null);
    await writeFile(join(dir, "acp-2026-12-01T00-00-00.000Z.jsonl.gz"), gzipSync(""));
    await writeFile(join(dir, "acp-2026-12-02T00-00-00.000Z.jsonl"), "");
    await writeFile(join(dir, "acp-2026-12-02T00-00-00.000Z.jsonl.gz"), gzipSync(""));
    await writeFile(join(dir, "events.jsonl"), "");

    assert.equal(await latestTranscriptIn(dir), "acp-2026-12-02T00-00-00.000Z.jsonl");
  });
});

describe("readTranscriptTail", () => {
  it("extracts prompts, merged tool calls, assistant narration with breaks across tools, and stop reasons", async () => {
    const path = join(dir, "acp-2026-12-06T10-00-00.000Z.jsonl");
    await writeFile(path, [
      frame(1000, { id: 1, method: "session/prompt", params: { prompt: [{ type: "text", text: "Plan the fix" }] } }),
      frame(1100, { method: "session/update", params: { update: { sessionUpdate: "agent_thought_chunk", content: { text: "secret thinking" } } } }),
      frame(1200, { method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "Checking tests." } } } }),
      frame(1300, { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "shell", status: "pending", rawInput: {} } } }),
      frame(1400, { method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawInput: { command: "npm test" } } } }),
      frame(1500, { method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "All green." } } } }),
      frame(1600, { id: 1, result: { stopReason: "end_turn" } }),
      frame(2000, { id: 2, method: "session/prompt", params: { prompt: [{ type: "text", text: "Ship it" }] } }),
      frame(2100, { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "t2", title: "edit", rawInput: { path: "src/app.ts" } } } }),
    ].join("\n"));

    const tail = await readTranscriptTail(path, "acp-2026-12-06T10-00-00.000Z.jsonl");

    assert.equal(tail.totalTurns, 2);
    assert.equal(tail.turns[0]?.stopReason, "end_turn");
    assert.equal(tail.turns[0]?.message, "Checking tests.\nAll green.");
    assert.deepEqual(tail.turns[0]?.tools, [{ id: "t1", title: "shell", target: "npm test", status: "completed" }]);
    assert.equal(tail.turns[1]?.stopReason, null);
    assert.deepEqual(tail.turns[1]?.tools, [{ id: "t2", title: "edit", target: "src/app.ts", status: "in_progress" }]);

    const formatted = formatTranscriptTail(tail, { maxTurns: 2, maxTools: 10, maxChars: 500 });
    assert.match(formatted, /turn #1.*end_turn/);
    assert.match(formatted, /\[completed\] shell: npm test/);
    assert.match(formatted, /Checking tests\.\nAll green\./);
    assert.match(formatted, /turn #2.*in progress/);
    assert.doesNotMatch(formatted, /secret thinking/);
  });

  it("reads gzipped transcripts transparently and truncates long messages and tool lists", async () => {
    const path = join(dir, "acp-2026-12-05T10-00-00.000Z.jsonl.gz");
    await writeFile(path, gzipSync([
      frame(1000, { id: 1, method: "session/prompt", params: { prompt: [{ type: "text", text: "Work" }] } }),
      frame(1100, { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "a", title: "t1" } } }),
      frame(1200, { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "b", title: "t2" } } }),
      frame(1300, { method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "x".repeat(120) } } } }),
      frame(1400, { id: 1, error: { message: "rate limited" } }),
    ].join("\n")));

    const tail = await readTranscriptTail(path, "acp-2026-12-05T10-00-00.000Z.jsonl.gz");
    const formatted = formatTranscriptTail(tail, { maxTurns: 1, maxTools: 1, maxChars: 40 });

    assert.equal(tail.turns[0]?.error, "rate limited");
    assert.match(formatted, /error: rate limited/);
    assert.match(formatted, /1 earlier tool call/);
    assert.match(formatted, /truncated 80 chars/);
  });
});
