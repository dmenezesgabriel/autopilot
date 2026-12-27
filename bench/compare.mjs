// Alternates two setups in the same job, back to back, and prints one JSON record per full-suite run.
import { commandArgs } from "./args.mjs";
import { measureOnce } from "./measure.mjs";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";

function headOf(dir) {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function envOf(dir, spec) {
  const env = {};
  for (const entry of spec) {
    if (entry === "") continue;
    const at = entry.indexOf("=");
    const key = entry.slice(0, at);
    const raw = entry.slice(at + 1);
    const value = key === "NODE_COMPILE_CACHE" && !raw.startsWith("/") ? resolve(dir, raw) : raw;
    env[key] = value;
  }
  return env;
}

function clearOf(dir, spec) {
  return spec.filter((entry) => entry !== "").map((entry) => resolve(dir, entry));
}

const args = commandArgs(process.argv.slice(2));
const n = Number(args.get("n") ?? "3");
const a = {
  label: args.get("a-label") ?? "a",
  dir: resolve(args.get("a-dir")),
  flags: args.get("a-flags") ?? "",
  env: envOf(resolve(args.get("a-dir")), args.getAll("a-env")),
  clear: clearOf(resolve(args.get("a-dir")), args.getAll("a-clear")),
  direct: args.get("a-direct") === "true",
};
const b = {
  label: args.get("b-label") ?? "b",
  dir: resolve(args.get("b-dir")),
  flags: args.get("b-flags") ?? "",
  env: envOf(resolve(args.get("b-dir")), args.getAll("b-env")),
  clear: clearOf(resolve(args.get("b-dir")), args.getAll("b-clear")),
  direct: args.get("b-direct") === "true",
};
const name = args.get("name") ?? "compare";

for (let round = 1; round <= n; round += 1) {
  for (const side of round % 2 === 1 ? [a, b] : [b, a]) {
    const record = measureOnce({
      label: side.label,
      dir: side.dir,
      flags: side.flags,
      env: side.env,
      clear: side.clear,
      commit: headOf(side.dir),
      direct: side.direct,
    });
    console.log(`BENCH_JSON ${JSON.stringify({ name, round, ...record })}`);
  }
}
