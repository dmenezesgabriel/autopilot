import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { systemClock } from "../clock.ts";
import "./fast-clock.ts";

/** How far the loop's clock and the real one moved during a wait of `ms`. */
async function moved(ms: number): Promise<{ clockMs: number; realMs: number }> {
  const [clockAt, realAt] = [systemClock.now(), Date.now()];
  await systemClock.sleep(ms);
  return { clockMs: systemClock.now() - clockAt, realMs: Date.now() - realAt };
}

describe("the fast test clock", () => {
  it("passes a minute's wait at once, yet the loop's clock says a minute went by", async () => {
    const { clockMs, realMs } = await moved(60_000);

    assert.ok(clockMs >= 60_000, `clock moved ${clockMs} ms`);
    assert.ok(realMs < 30_000, `took ${realMs} ms`);
  });

  it("does not move the clock ahead for a wait of seconds, which a real reset time is compared with", async () => {
    const { clockMs, realMs } = await moved(3_000);

    assert.ok(Math.abs(clockMs - realMs) < 1_000, `clock moved ${clockMs} ms in ${realMs} ms`);
  });
});
