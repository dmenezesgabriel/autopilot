import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { HarnessDefaults } from "./agent-choice.ts";
import { describeNextSession } from "./next-session.ts";
import { markLimited, type FallbackChain } from "./rotation.ts";
import { RunDir } from "./run-dir.ts";

const NO_HARNESS: HarnessDefaults = { harness: null, harnesses: {} };
const DEVIN_IN_WORKFLOW: HarnessDefaults = {
  harness: "devin",
  harnesses: { devin: { model: "swe-2-high", effort: null, command: null }, claude: { model: "sonnet", effort: "high", command: null } },
};
const DEVIN_FALLBACK: HarnessDefaults & { fallback: FallbackChain } = {
  ...DEVIN_IN_WORKFLOW,
  fallback: {
    minWaitMs: 10 * 60_000,
    retryAfterMs: 30 * 60_000,
    chain: [
      { agent: "devin", model: "swe-2-high", effort: null },
      { agent: "devin", model: "swe-2-flash-high", effort: null },
    ],
  },
};

let dir = "";
let runDir: RunDir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "next-session-"));
  runDir = new RunDir(dir);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("describeNextSession", () => {
  it("is the workflow's choice, said to come from it, when nothing overrides", async () => {
    assert.deepEqual(await describeNextSession(runDir, DEVIN_IN_WORKFLOW), ["next session: devin, model swe-2-high, effort default (from the workflow)"]);
  });

  it("is the harness's own default when the workflow says nothing", async () => {
    assert.deepEqual(await describeNextSession(runDir, NO_HARNESS), ["next session: claude, model default, effort default (from the workflow)"]);
  });

  it("shows an `autopilot use` made after the journal's last line, and how to take it back", async () => {
    await runDir.writeChoice({ agent: "devin", model: "swe-2-flash-high", effort: null });

    const lines = await describeNextSession(runDir, DEVIN_IN_WORKFLOW);

    assert.equal(lines[0], "next session: devin, model swe-2-flash-high, effort default");
    assert.equal(lines[1], "  override in choice.json (harness devin, model swe-2-flash-high); `autopilot use --reset` returns it to the workflow");
  });

  it("takes the workflow's model and effort of the harness an override switches to, never the old harness's", async () => {
    await runDir.writeChoice({ agent: "claude", model: null, effort: null });

    const [first] = await describeNextSession(runDir, DEVIN_IN_WORKFLOW);

    assert.equal(first, "next session: claude, model sonnet, effort high");
  });

  it("says the current choice stays when the file cannot be read, as the loop does, and names why", async () => {
    await writeFile(join(dir, "choice.json"), "{not json");

    const [first] = await describeNextSession(runDir, DEVIN_IN_WORKFLOW);

    assert.match(first ?? "", /^next session: the current choice stays, because choice file .*choice\.json is not valid JSON/);
  });

  it("says the current choice stays for a harness the loop cannot drive", async () => {
    await writeFile(join(dir, "choice.json"), '{"agent":"gemini","model":null,"effort":null}');

    assert.deepEqual(await describeNextSession(runDir, DEVIN_IN_WORKFLOW), ['next session: the current choice stays, because harness "gemini" is not one of claude, devin, opencode, agy']);
  });

  it("says nothing of a chain the resolved choice is not part of", async () => {
    const lines = await describeNextSession(runDir, {
      harness: "claude",
      harnesses: DEVIN_IN_WORKFLOW.harnesses,
      fallback: DEVIN_FALLBACK.fallback,
    });

    assert.deepEqual(lines, ["next session: claude, model sonnet, effort high (from the workflow)"]);
  });

  it("names the element a marked current rotates to", async () => {
    const state = { limited: {} };
    markLimited(state, DEVIN_FALLBACK.fallback.chain[0]!, new Date(Date.now() + 60 * 60_000));
    await runDir.writeRotation(state);

    const lines = await describeNextSession(runDir, DEVIN_FALLBACK);

    assert.equal(lines[1], "  fallback: marked choices are skipped; the session runs on devin, model swe-2-flash-high, effort default");
  });

  it("names the wait when every chain element is marked", async () => {
    const state = { limited: {} };
    const until = new Date(Date.now() + 60 * 60_000);
    markLimited(state, DEVIN_FALLBACK.fallback.chain[0]!, until);
    markLimited(state, DEVIN_FALLBACK.fallback.chain[1]!, until);
    await runDir.writeRotation(state);

    const lines = await describeNextSession(runDir, DEVIN_FALLBACK);

    assert.match(lines[1] ?? "", /^  fallback: every chain choice is marked limited; it waits for .*, then runs devin, model swe-2-high, effort default$/);
  });

  it("says the chain cannot be read when rotation.json is not one, so nothing rotates", async () => {
    await writeFile(join(dir, "rotation.json"), "{not json");

    const lines = await describeNextSession(runDir, DEVIN_FALLBACK);

    assert.match(lines[1] ?? "", /^  fallback: the chain cannot be read, so nothing rotates: rotation file .*rotation\.json is not valid JSON/);
  });
});
