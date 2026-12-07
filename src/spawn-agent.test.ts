import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { spawnAcpAgent } from "./spawn-agent.ts";

describe("spawnAcpAgent environment", () => {
  it("starts the agent with the launch variables on top of the inherited environment", async () => {
    const dir = await mkdtemp(join(tmpdir(), "spawn-env-"));
    const spawned = spawnAcpAgent(dir, join(dir, "t.jsonl"), process.execPath, ["-e", "console.log(process.env.AP_LAUNCH + ':' + typeof process.env.PATH)"], { AP_LAUNCH: "yes" });

    const line = await new Promise<string>((resolve) => spawned.channel.onLine(resolve));
    await spawned.stop();
    await rm(dir, { recursive: true });

    assert.equal(line, "yes:string");
  });

  it("captures ENOENT spawn failure cleanly without an unhandled error event and closes the channel", async () => {
    const dir = await mkdtemp(join(tmpdir(), "spawn-missing-"));
    try {
      const spawned = spawnAcpAgent(dir, join(dir, "t.jsonl"), "definitely-missing-agent-xyz", ["acp"]);
      let closed = false;
      const onClosed = new Promise<void>((resolve) => spawned.channel.onClose(() => { closed = true; resolve(); }));
      spawned.channel.send('{"jsonrpc":"2.0","id":1,"method":"initialize"}');
      await onClosed;
      await spawned.stop();

      assert.equal(closed, true);
      assert.match(spawned.spawnError()?.message ?? "", /ENOENT/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
