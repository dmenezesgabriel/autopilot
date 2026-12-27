// Plants one bug patch in a throwaway old and new checkout, runs the relevant test file in each, and
// reverses the patch; confirms git sees src restored. Prints one JSON record per side.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { commandArgs } from "./args.mjs";

const args = commandArgs(process.argv.slice(2));
const patch = resolve(args.get("patch"));
const testFile = args.get("test");
const pattern = args.get("pattern") ?? "";
const sides = [
  { label: "old", dir: resolve(args.get("old-dir")) },
  { label: "new", dir: resolve(args.get("new-dir")) },
];

function git(dir, argv) {
  return spawnSync("git", argv, { cwd: dir, encoding: "utf8" });
}

function runSide(side) {
  const applied = git(side.dir, ["apply", patch]);
  if (applied.status !== 0) throw new Error(`apply failed for ${side.label}: ${applied.stderr}`);
  const testArgs = ["--experimental-transform-types", "--no-warnings", "--test"];
  if (pattern !== "") testArgs.push("--test-name-pattern", pattern);
  testArgs.push(testFile);
  const started = Date.now();
  const ran = spawnSync(process.execPath, testArgs, {
    cwd: side.dir,
    env: { ...process.env, XDG_CONFIG_HOME: "/nonexistent" },
    encoding: "utf8",
    timeout: 240_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const wall = Number(((Date.now() - started) / 1000).toFixed(1));
  const reversed = git(side.dir, ["apply", "-R", patch]);
  const clean = git(side.dir, ["diff", "--exit-code", "--", "src"]).status === 0;
  if (reversed.status !== 0 || !clean) throw new Error(`${side.label}: reverse or clean check failed`);
  const output = `${ran.stdout ?? ""}\n${ran.stderr ?? ""}`;
  const failing = output.split(/\r?\n/).filter((line) => /^\s*(not ok|✖)/.test(line)).slice(0, 8);
  const summary = /ℹ fail (\d+)/.exec(output)?.[1] ?? /# fail (\d+)/.exec(output)?.[1] ?? "";
  console.log(`BENCH_JSON ${JSON.stringify({
    bug: patch.split("/").at(-1)?.replace(/\.patch$/, ""),
    side: side.label,
    exit: ran.status,
    timed_out: ran.error?.code === "ETIMEDOUT",
    caught: ran.status !== 0,
    fail_count: summary === "" ? null : Number(summary),
    wall_s: wall,
    failing,
    src_clean_after_reverse: clean,
  })}`);
}

for (const side of sides) runSide(side);
