import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CamLimitProbe, limitProbeFor, readingOfCamStatus } from "./limit-probe.ts";

const status = (usage: unknown, usageStatus = "ok"): string =>
  JSON.stringify({ schemaVersion: 1, active: { managedAs: "a", usageStatus, usage } });

const window = (pct: number): { pct: number; resetsAt: string } => ({
  pct,
  resetsAt: "2026-11-17T19:30:00+00:00",
});

describe("readingOfCamStatus", () => {
  it("is usable while both windows are under 100%", () => {
    assert.deepEqual(readingOfCamStatus(status({ fiveHour: window(13), sevenDay: window(2), scoped: [] })), { kind: "usable" });
    assert.deepEqual(readingOfCamStatus(status({ fiveHour: window(99), sevenDay: window(99.5), scoped: [] })), { kind: "usable" });
  });

  it("is limited when either window is exhausted", () => {
    assert.deepEqual(readingOfCamStatus(status({ fiveHour: window(100), sevenDay: window(2), scoped: [] })), { kind: "limited" });
    assert.deepEqual(readingOfCamStatus(status({ fiveHour: window(10), sevenDay: window(100), scoped: [] })), { kind: "limited" });
  });

  it("counts a scoped window too", () => {
    const usage = { fiveHour: window(10), sevenDay: window(10), scoped: [window(100)] };

    assert.deepEqual(readingOfCamStatus(status(usage)), { kind: "limited" });
  });

  it("cannot tell when cam reports no usage, a usage error, or output it does not know, and says which", () => {
    const why = (text: string): string => {
      const reading = readingOfCamStatus(text);
      assert.equal(reading.kind, "unknown");
      return reading.kind === "unknown" ? reading.why : "";
    };
    assert.match(why(status(undefined)), /usageStatus "ok" and no usage/);
    assert.match(why(status({ fiveHour: window(1), sevenDay: window(1) }, "error")), /usageStatus "error"/);
    assert.match(why(status({ fiveHour: window(1) })), /no fiveHour and sevenDay percentages/);
    assert.match(why("not json"), /not JSON: not json/);
    assert.match(why("{}"), /no active account/);
  });
});

describe("CamLimitProbe", () => {
  it("asks `cam status --json` and reads its answer", async () => {
    const calls: string[][] = [];
    const probe = new CamLimitProbe(async (command, args) => {
      calls.push([command, ...args]);
      return status({ fiveHour: window(5), sevenDay: window(5), scoped: [] });
    });

    assert.deepEqual(await probe.read(), { kind: "usable" });
    assert.deepEqual(calls, [["cam", "status", "--json"]]);
  });

  it("cannot tell when cam is missing or fails, and says how it failed", async () => {
    const probe = new CamLimitProbe(async () => {
      throw new Error("spawn cam ENOENT");
    });

    assert.deepEqual(await probe.read(), { kind: "unknown", why: "`cam status --json` failed: spawn cam ENOENT" });
  });
});

describe("limitProbeFor", () => {
  it("gives no probe for `none` and a cam probe for `cam`", () => {
    assert.equal(limitProbeFor("none"), null);
    assert.ok(limitProbeFor("cam") instanceof CamLimitProbe);
  });
});
