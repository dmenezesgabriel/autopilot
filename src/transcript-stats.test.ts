import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { readTranscript, readTranscripts } from "./transcript-stats.ts";

const frame = (at: number, message: unknown): string =>
  JSON.stringify({ at, dir: "in", line: JSON.stringify(message) });

const usage = (update: Record<string, unknown>): unknown => ({
  jsonrpc: "2.0",
  method: "session/update",
  params: { update: { sessionUpdate: "usage_update", used: 10, size: 100, ...update } },
});

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "transcript-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("readTranscript", () => {
  it("takes the session id from the answer to session/new and the last Claude cost as the session's", async () => {
    const path = join(dir, "acp-a.jsonl");
    await writeFile(path, [
      frame(1000, { jsonrpc: "2.0", id: 2, method: "session/new", params: {} }),
      frame(1100, { jsonrpc: "2.0", id: 2, result: { sessionId: "sess-1" } }),
      frame(2000, usage({ cost: { amount: 0.5, currency: "USD" } })),
      frame(3000, usage({ cost: { amount: 1.25, currency: "USD" } })),
    ].join("\n"));

    const stats = await readTranscript(path, "acp-a.jsonl");

    assert.equal(stats.sessionId, "sess-1");
    assert.equal(stats.costUsd, 1.25);
    assert.equal(stats.llmCalls, 0);
    assert.deepEqual([stats.firstFrameMs, stats.lastFrameMs], [1000, 3000]);
  });

  it("counts a Devin call once although its usage frame arrives twice, and each finished compaction", async () => {
    const path = join(dir, "acp-b.jsonl");
    const call = { _meta: { "cognition.ai/inputTokens": 500 } };
    await writeFile(path, [
      frame(1000, usage(call)),
      frame(1000, usage({ ...call, _meta: { ...call._meta, "cognition.ai/subagent_context": {} } })),
      frame(2000, usage({ ...call, used: 11 })),
      frame(3000, { method: "_cognition.ai/compaction", params: { status: "started" } }),
      frame(3100, { method: "_cognition.ai/compaction", params: { status: "completed" } }),
      "not json at all",
    ].join("\n"));

    const stats = await readTranscript(path, "acp-b.jsonl");

    assert.equal(stats.llmCalls, 2);
    assert.equal(stats.compactions, 1);
    assert.equal(stats.costUsd, null);
  });

  it("maps agentInfo names, attributes mid-session model switches, and ignores zero cost frames", async () => {
    const path = join(dir, "acp-opencode.jsonl");
    await writeFile(path, [
      frame(100, { id: 1, result: { agentInfo: { name: "OpenCode" }, sessionId: "oc-1" } }),
      frame(110, { method: "session/set_config_option", params: { configId: "model", value: "opencode-go/primary" } }),
      frame(120, { id: 10, method: "session/prompt", params: {} }),
      frame(130, usage({ cost: { amount: 0, currency: "USD" } })),
      frame(220, { id: 10, result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 5000, cachedWriteTokens: 300, thoughtTokens: 50 } } }),
      frame(250, { method: "session/set_config_option", params: { configId: "model", value: "opencode-go/fallback" } }),
      frame(260, { id: 11, method: "session/prompt", params: {} }),
      frame(310, { id: 11, result: { stopReason: "end_turn", usage: { inputTokens: 400, outputTokens: 80 } } }),
    ].join("\n"));

    const stats = await readTranscript(path, "acp-opencode.jsonl");

    assert.equal(stats.agent, "opencode");
    assert.equal(stats.costUsd, null);
    assert.deepEqual(stats.byModel["opencode-go/primary"], {
      prompts: 1,
      promptsWithUsage: 1,
      turnMs: 100,
      tokens: { freshInputTokens: 1000, outputTokens: 200, cachedReadTokens: 5000, cachedWriteTokens: 300, thoughtTokens: 50 },
      skills: {},
    });
    assert.deepEqual(stats.byModel["opencode-go/fallback"], {
      prompts: 1,
      promptsWithUsage: 1,
      turnMs: 50,
      tokens: { freshInputTokens: 400, outputTokens: 80, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0 },
      skills: {},
    });
  });

  it("sums deduplicated Devin calls with fresh input distinct from cached reads and ignores prompt usage even without agentInfo", async () => {
    const path = join(dir, "acp-devin-usage.jsonl");
    const call1 = { used: 100, _meta: { "cognition.ai/inputTokens": 1000, "cognition.ai/cachedReadTokens": 700, "cognition.ai/outputTokens": 40 } };
    const call2 = { used: 200, _meta: { "cognition.ai/inputTokens": 2500, "cognition.ai/cachedReadTokens": 2000, "cognition.ai/outputTokens": 60 } };
    await writeFile(path, [
      frame(10, { id: 5, method: "session/prompt", params: {} }),
      frame(20, usage(call1)),
      frame(20, usage(call1)),
      frame(30, usage(call2)),
      frame(50, { id: 5, result: { stopReason: "end_turn", usage: { inputTokens: 99, outputTokens: 9 } } }),
    ].join("\n"));

    const stats = await readTranscript(path, "acp-devin-usage.jsonl");

    assert.equal(stats.agent, "devin");
    assert.equal(stats.llmCalls, 2);
    assert.deepEqual(stats.byModel["default"], {
      prompts: 1,
      promptsWithUsage: 1,
      turnMs: 40,
      tokens: { freshInputTokens: 800, outputTokens: 100, cachedReadTokens: 2700, cachedWriteTokens: 0, thoughtTokens: 0 },
      skills: {},
    });
  });

  it("extracts skill calls from Claude/Devin rawInput.skill and opencode delayed rawInput.id per active model", async () => {
    const path = join(dir, "acp-skills.jsonl");
    await writeFile(path, [
      frame(1, { id: 1, result: { agentInfo: { name: "custom-acp" }, sessionId: "sk-1" } }),
      frame(2, { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "a", rawInput: { skill: "tdd" } } } }),
      frame(3, { method: "session/set_config_option", params: { configId: "model", value: "m2" } }),
      frame(4, { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "b", title: "skill", rawInput: {} } } }),
      frame(5, { method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "b", rawInput: { id: "prove" } } } }),
      frame(6, { method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "c", rawInput: { id: "not-a-skill" } } } }),
    ].join("\n"));

    const stats = await readTranscript(path, "acp-skills.jsonl");

    assert.equal(stats.agent, "custom-acp");
    assert.deepEqual(stats.byModel["default"]?.skills, { tdd: 1 });
    assert.deepEqual(stats.byModel["m2"]?.skills, { prove: 1 });
  });

  it("keeps unknown agentInfo verbatim and maps claude, affogato, and agy names", async () => {
    const claudePath = join(dir, "acp-c.jsonl");
    await writeFile(claudePath, frame(1, { id: 1, result: { agentInfo: { name: "@agentclientprotocol/claude-agent-acp" }, sessionId: "c1" } }));
    const devinPath = join(dir, "acp-d.jsonl");
    await writeFile(devinPath, frame(1, { id: 1, result: { agentInfo: { name: "affogato" }, sessionId: "d1" } }));
    const agyPath = join(dir, "acp-a.jsonl");
    await writeFile(agyPath, frame(1, { id: 1, result: { agentInfo: { name: "Antigravity ACP Server" }, sessionId: "a1" } }));

    assert.equal((await readTranscript(claudePath, "acp-c.jsonl")).agent, "claude");
    assert.equal((await readTranscript(devinPath, "acp-d.jsonl")).agent, "devin");
    assert.equal((await readTranscript(agyPath, "acp-a.jsonl")).agent, "agy");
  });
});

describe("readTranscripts", () => {
  it("indexes a directory's transcripts by session id and skips other files", async () => {
    await writeFile(join(dir, "acp-1.jsonl"), [
      frame(1, { id: 1, method: "session/new" }),
      frame(2, { id: 1, result: { sessionId: "x" } }),
    ].join("\n"));
    await writeFile(join(dir, "events.jsonl"), "{}");

    const bySession = await readTranscripts(dir);

    assert.deepEqual([...bySession.keys()], ["x"]);
  });

  it("reads gzipped transcripts transparently alongside raw ones", async () => {
    const gzContent = [
      frame(100, { id: 1, method: "session/new" }),
      frame(150, { id: 1, result: { sessionId: "old-gz" } }),
      frame(200, usage({ cost: { amount: 0.75, currency: "USD" } })),
    ].join("\n");
    await writeFile(join(dir, "acp-2026-01-01.jsonl.gz"), gzipSync(gzContent));
    await writeFile(join(dir, "acp-2026-01-02.jsonl"), [
      frame(300, { id: 1, method: "session/new" }),
      frame(350, { id: 1, result: { sessionId: "new-raw" } }),
    ].join("\n"));

    const bySession = await readTranscripts(dir);

    assert.deepEqual([...bySession.keys()].sort(), ["new-raw", "old-gz"]);
    assert.equal(bySession.get("old-gz")?.costUsd, 0.75);
    assert.equal(bySession.get("old-gz")?.agent, "claude");
  });

  it("reads one transcript when both raw and gzipped siblings exist for the same stamp", async () => {
    const content = [
      frame(10, { id: 1, method: "session/new" }),
      frame(20, { id: 1, result: { sessionId: "dup" } }),
    ].join("\n");
    await writeFile(join(dir, "acp-same.jsonl"), content);
    await writeFile(join(dir, "acp-same.jsonl.gz"), gzipSync(content));

    const bySession = await readTranscripts(dir);

    assert.deepEqual([...bySession.keys()], ["dup"]);
    assert.equal(bySession.get("dup")?.file, "acp-same.jsonl");
  });

  it("caches parsed transcript stats by file size and mtime, and re-parses when a file grows", async () => {
    const file = join(dir, "acp-live.jsonl");
    await writeFile(file, [
      frame(100, { id: 1, method: "session/new" }),
      frame(150, { id: 1, result: { sessionId: "live-1" } }),
      frame(200, usage({ cost: { amount: 0.4, currency: "USD" } })),
    ].join("\n"));

    const first = await readTranscripts(dir);
    assert.equal(first.get("live-1")?.costUsd, 0.4);

    // Cache file must exist with exact entry for acp-live.jsonl.
    const cachePath = join(dir, "transcript-stats.cache.json");
    const cached = JSON.parse(await readFile(cachePath, "utf8")) as {
      version: number;
      entries: Record<string, { size: number; mtimeMs: number; stats: { costUsd: number | null } }>;
    };
    assert.equal(cached.version, 2);
    assert.equal(cached.entries["acp-live.jsonl"]?.stats.costUsd, 0.4);

    // Mutate cached value while leaving file size & mtime unchanged: second read must hit cache.
    cached.entries["acp-live.jsonl"]!.stats.costUsd = 9.99;
    await writeFile(cachePath, JSON.stringify(cached));
    const hit = await readTranscripts(dir);
    assert.equal(hit.get("live-1")?.costUsd, 9.99);

    // Append a new cost frame to the transcript (changes size & mtime): cache must miss and re-parse.
    await writeFile(file, [
      frame(100, { id: 1, method: "session/new" }),
      frame(150, { id: 1, result: { sessionId: "live-1" } }),
      frame(200, usage({ cost: { amount: 0.4, currency: "USD" } })),
      frame(300, usage({ cost: { amount: 1.85, currency: "USD" } })),
    ].join("\n"));
    const updatedStat = await stat(file);
    await utimes(file, new Date(updatedStat.atimeMs), new Date(updatedStat.mtimeMs + 1000));

    const miss = await readTranscripts(dir);
    assert.equal(miss.get("live-1")?.costUsd, 1.85);
  });

  it("recovers cleanly from a corrupt cache file and prunes entries for deleted transcripts", async () => {
    const f1 = join(dir, "acp-one.jsonl");
    const f2 = join(dir, "acp-two.jsonl");
    await writeFile(f1, [frame(1, { id: 1, method: "session/new" }), frame(2, { id: 1, result: { sessionId: "s1" } })].join("\n"));
    await writeFile(f2, [frame(1, { id: 1, method: "session/new" }), frame(2, { id: 1, result: { sessionId: "s2" } })].join("\n"));
    const cachePath = join(dir, "transcript-stats.cache.json");
    await writeFile(cachePath, "{not valid json");

    const rebuilt = await readTranscripts(dir);
    assert.deepEqual([...rebuilt.keys()].sort(), ["s1", "s2"]);

    await rm(f2);
    const pruned = await readTranscripts(dir);
    assert.deepEqual([...pruned.keys()], ["s1"]);
    const after = JSON.parse(await readFile(cachePath, "utf8")) as { entries: Record<string, unknown> };
    assert.deepEqual(Object.keys(after.entries), ["acp-one.jsonl"]);
  });
});
