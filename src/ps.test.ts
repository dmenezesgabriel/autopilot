import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  formatPs,
  inspectWorker,
  parseRunProc,
  parseSystemdUnit,
  readLiveTranscript,
} from "./ps.ts";

const frame = (at: number, message: unknown): string =>
  JSON.stringify({ at, dir: "in", line: JSON.stringify(message) });

describe("parseRunProc", () => {
  it("recognizes autopilot run processes and resolves --repo, --workflow, and --run-dir against cwd", () => {
    assert.deepEqual(
      parseRunProc(101, "/work/app", ["node", "/usr/bin/autopilot", "run", "--repo", "."]),
      { pid: 101, repoRoot: "/work/app", workflowFlag: null, runDirFlag: null, source: "proc" },
    );
    assert.deepEqual(
      parseRunProc(102, "/home/u", [
        "node",
        "/opt/autopilot/dist/cli.js",
        "run",
        "--repo",
        "/work/other",
        "--workflow",
        "ci.yaml",
        "--run-dir",
        "/tmp/r",
      ]),
      { pid: 102, repoRoot: "/work/other", workflowFlag: "ci.yaml", runDirFlag: "/tmp/r", source: "proc" },
    );
  });

  it("ignores non-run autopilot commands and shell wrappers", () => {
    assert.equal(parseRunProc(201, "/work/app", ["node", "/usr/bin/autopilot", "watch", "--repo", "."]), null);
    assert.equal(parseRunProc(202, "/work/app", ["sh", "-c", "autopilot run --repo ."]), null);
    assert.equal(parseRunProc(203, "/work/app", ["node", "other-tool.js", "run"]), null);
  });
});

describe("parseSystemdUnit", () => {
  it("extracts repoRoot and flags from a generated autopilot systemd unit", () => {
    const unit = [
      "[Service]",
      "WorkingDirectory=/work/app",
      "ExecStart=/usr/bin/node /opt/autopilot/dist/cli.js run --repo /work/app --workflow custom.yaml",
    ].join("\n");

    assert.deepEqual(parseSystemdUnit(unit), {
      pid: null,
      repoRoot: "/work/app",
      workflowFlag: "custom.yaml",
      runDirFlag: null,
      source: "systemd",
    });
  });
});

describe("readLiveTranscript", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ps-transcript-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("extracts latest context usage, cost, active tool (resolved by toolCallId), and last message from the tail", async () => {
    const file = join(dir, "acp-live.jsonl");
    await writeFile(file, [
      frame(1_000, { method: "session/update", params: { update: { sessionUpdate: "usage_update", used: 50_000, size: 200_000, cost: { amount: 0.42 } } } }),
      frame(2_000, { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read file", rawInput: { path: "src/app.ts" } } } }),
      frame(2_500, { method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } } }),
      frame(3_000, { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "t2", title: "Bash", rawInput: { command: "pnpm test:unit" } } } }),
      frame(3_100, { method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "t2", status: "in_progress" } } }),
      frame(3_500, { method: "session/update", params: { update: { sessionUpdate: "usage_update", used: 112_000, size: 262_000 } } }),
      frame(4_000, { method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "Running unit tests now." } } } }),
    ].join("\n"));

    const info = await readLiveTranscript(file, "acp-live.jsonl");

    assert.equal(info.lastFrameAtMs, 4_000);
    assert.equal(info.contextUsed, 112_000);
    assert.equal(info.contextSize, 262_000);
    assert.equal(info.contextPct, 43);
    assert.equal(info.costUsd, 0.42);
    assert.match(info.activeTool ?? "", /pnpm test:unit/);
    assert.equal(info.lastMessage, "Running unit tests now.");
  });

  it("resolves completed tool titles via toolCallId when no tool is currently in progress", async () => {
    const file = join(dir, "acp-done-tool.jsonl");
    await writeFile(file, [
      frame(1_000, { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "t9", title: "Edit", rawInput: { file_path: "src/foo.ts" } } } }),
      frame(2_000, { method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "t9", status: "completed" } } }),
    ].join("\n"));

    const info = await readLiveTranscript(file, "acp-done-tool.jsonl");

    assert.equal(info.activeTool, null);
    assert.match(info.lastTool ?? "", /src\/foo\.ts/);
  });

  it("drops a partial leading line when reading only the tail of a large transcript", async () => {
    const file = join(dir, "acp-big.jsonl");
    const padding = frame(1_000, { method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "x".repeat(400) } } } });
    const latest = frame(9_000, { method: "session/update", params: { update: { sessionUpdate: "usage_update", used: 45_000, size: 100_000 } } });
    await writeFile(file, [padding, padding, latest].join("\n") + "\n");

    const info = await readLiveTranscript(file, "acp-big.jsonl", 300);

    assert.equal(info.lastFrameAtMs, 9_000);
    assert.equal(info.contextUsed, 45_000);
    assert.equal(info.contextSize, 100_000);
    assert.equal(info.contextPct, 45);
  });

  it("recovers the latest usage_update from earlier in the transcript when large tool output pushes it past the tail", async () => {
    const file = join(dir, "acp-wide-usage.jsonl");
    const usage = frame(1_000, { method: "session/update", params: { update: { sessionUpdate: "usage_update", used: 78_933, size: 1_000_000, cost: { amount: 0.15 } } } });
    const bigToolOutput = frame(2_000, { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Bash", rawInput: { command: "echo hi", output: "y".repeat(2_000) } } } });
    await writeFile(file, [usage, bigToolOutput].join("\n") + "\n");

    const info = await readLiveTranscript(file, "acp-wide-usage.jsonl", 512);

    assert.equal(info.contextUsed, 78_933);
    assert.equal(info.contextSize, 1_000_000);
    assert.equal(info.contextPct, 8);
    assert.equal(info.costUsd, 0.15);
  });
});

describe("inspectWorker and formatPs", () => {
  let repo = "";
  let runDir = "";
  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), "ps-repo-"));
    runDir = join(repo, ".autopilot-run");
    await mkdir(runDir, { recursive: true });
    await writeFile(join(repo, "autopilot.yaml"), "version: 1\nharness: devin\n");
  });
  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it("builds a complete worker snapshot with model, effort, context, compactions, and current activity", async () => {
    const now = Date.parse("2026-12-07T22:00:00Z");
    await writeFile(join(runDir, "events.jsonl"), [
      { at: "2026-12-07T21:00:00Z", type: "loop_started", pid: process.pid },
      { at: "2026-12-07T21:10:00Z", type: "iteration_started", row: "SL-42", head: "aaa" },
      { at: "2026-12-07T21:10:05Z", type: "session_started", sessionId: "sess-1", agent: "devin", model: "swe-2-high", effort: "high" },
      { at: "2026-12-07T21:15:00Z", type: "mode_changed", mode: "bypass" },
      { at: "2026-12-07T21:30:00Z", type: "agent_signal", method: "_cognition.ai/compaction", params: { status: "completed" } },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");
    await writeFile(join(runDir, "acp-2026-12-07T21-10-00.000Z.jsonl"), [
      frame(now - 15_000, { method: "session/update", params: { update: { sessionUpdate: "usage_update", used: 100_000, size: 250_000 } } }),
      frame(now - 5_000, { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "c1", title: "Bash", rawInput: { command: "npm test" } } } }),
    ].join("\n"));

    const worker = await inspectWorker(
      { pid: process.pid, repoRoot: repo, workflowFlag: null, runDirFlag: null, source: "proc" },
      now,
    );

    assert.equal(worker.alive, true);
    assert.equal(worker.state, "working");
    assert.equal(worker.row, "SL-42");
    assert.equal(worker.harness, "devin");
    assert.equal(worker.model, "swe-2-high");
    assert.equal(worker.effort, "high");
    assert.equal(worker.mode, "bypass");
    assert.deepEqual(worker.context, { used: 100_000, size: 250_000, pct: 40 });
    assert.equal(worker.compactions, 1);
    assert.match(worker.activity, /npm test/);

    const text = formatPs([worker]);
    assert.match(text, /active autopilot workers: 1/);
    assert.match(text, /SL-42/);
    assert.match(text, /devin \/ swe-2-high \(effort high, mode bypass\)/);
    assert.match(text, /100k \/ 250k \(40%\), 1 compaction/);
    assert.match(text, /npm test/);
  });

  it("reports waiting and paused states accurately", async () => {
    const now = Date.parse("2026-12-07T22:00:00Z");
    await writeFile(join(runDir, "events.jsonl"), [
      { at: "2026-12-07T21:00:00Z", type: "loop_started", pid: process.pid },
      { at: "2026-12-07T21:10:00Z", type: "iteration_started", row: "SL-99", head: "bbb" },
      { at: "2026-12-07T21:12:00Z", type: "needs_answer", id: "q4", questions: [] },
      { at: "2026-12-07T21:50:00Z", type: "needs_answer_overdue", id: "q4" },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");

    const waiting = await inspectWorker(
      { pid: process.pid, repoRoot: repo, workflowFlag: null, runDirFlag: null, source: "proc" },
      now,
    );
    assert.equal(waiting.state, "waiting");
    assert.equal(waiting.pending, 1);
    assert.match(waiting.activity, /waiting on question q4 \(OVERDUE\)/);

    await writeFile(join(runDir, "PAUSE"), JSON.stringify({ reason: "checking device", at: "2026-12-07T21:55:00Z" }));
    const paused = await inspectWorker(
      { pid: process.pid, repoRoot: repo, workflowFlag: null, runDirFlag: null, source: "proc" },
      now,
    );
    assert.equal(paused.state, "paused");
    assert.match(paused.activity, /paused \(checking device\)/);
  });

  it("keeps showing working state and live tool when pause is armed mid-iteration, noting it pauses next", async () => {
    const now = Date.parse("2026-12-07T22:00:00Z");
    await writeFile(join(runDir, "events.jsonl"), [
      { at: "2026-12-07T21:00:00Z", type: "loop_started", pid: process.pid },
      { at: "2026-12-07T21:10:00Z", type: "iteration_started", row: "SL-84", head: "ccc" },
      { at: "2026-12-07T21:10:05Z", type: "session_started", sessionId: "sess-2", agent: "opencode", model: "deepseek", effort: "high" },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");
    await writeFile(join(runDir, "acp-2026-12-07T21-10-00.000Z.jsonl"), [
      frame(now - 2_000, { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "c1", title: "Bash", rawInput: { command: "pnpm test" } } } }),
    ].join("\n"));
    await writeFile(join(runDir, "PAUSE"), JSON.stringify({ reason: "user asked to pause", at: "2026-12-07T21:12:00Z" }));

    const worker = await inspectWorker(
      { pid: process.pid, repoRoot: repo, workflowFlag: null, runDirFlag: null, source: "proc" },
      now,
    );

    assert.equal(worker.state, "working");
    assert.equal(worker.pausedReason, "user asked to pause");
    assert.match(worker.activity, /pnpm test/);
    assert.match(formatPs([worker]), /paused:\s+after this iteration \(user asked to pause\)/);
  });

  it("formats an empty worker list cleanly", () => {
    assert.match(formatPs([]), /no active autopilot workers/);
    assert.match(formatPs([], { all: true }), /no autopilot workers found/);
  });
});
