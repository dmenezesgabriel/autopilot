// Compares the CPU and wall cost of starting the CLI from TypeScript source against Node's compile cache
// and against JavaScript precompiled into node_modules/.cache (never dist/). Prints JSON records.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseTime } from "./measure.mjs";

const root = resolve(process.argv[2] ?? ".");
const cacheRoot = join(root, "node_modules", ".cache");
const buildDir = join(cacheRoot, "bench-cli-build");
const cacheDir = join(cacheRoot, "bench-compile-cache");
mkdirSync(cacheRoot, { recursive: true });

function runTimed(label, command, env, runs) {
  const dir = mkdtempSync(join(tmpdir(), "bench-cli-"));
  const timeFile = join(dir, "time.txt");
  const script = runs === 1 ? command : `for i in $(seq 1 ${runs}); do ${command}; done`;
  const result = spawnSync("/usr/bin/time", ["-v", "-o", timeFile, "bash", "-c", script], {
    cwd: root,
    env: { ...process.env, XDG_CONFIG_HOME: "/nonexistent", ...env },
    encoding: "utf8",
  });
  const time = parseTime(readFileSync(timeFile, "utf8"));
  rmSync(dir, { recursive: true, force: true });
  const record = {
    label,
    runs,
    exit: result.status,
    cpu_per_start_s: Number((time.cpu_s / runs).toFixed(3)),
    wall_per_start_s: Number((time.wall_s / runs).toFixed(3)),
    user_per_start_s: Number((time.user_s / runs).toFixed(3)),
    sys_per_start_s: Number((time.sys_s / runs).toFixed(3)),
    peak_mb: time.peak_mb,
    output: String(result.stdout ?? "").trim().split(/\r?\n/).at(-1),
    stderr_tail: String(result.stderr ?? "").split(/\r?\n/).filter((line) => line !== "").slice(-3),
  };
  console.log(`BENCH_JSON ${JSON.stringify(record)}`);
}

rmSync(buildDir, { recursive: true, force: true });
mkdirSync(buildDir, { recursive: true });
writeFileSync(join(buildDir, "package.json"), JSON.stringify({ type: "module" }));
const build = spawnSync(
  "/usr/bin/time",
  ["-v", "-o", join(root, "node_modules", ".cache", "bench-tsc-time.txt"), join(root, "node_modules", ".bin", "tsc"), "-p", "tsconfig.build.json", "--outDir", buildDir],
  { cwd: root, env: { ...process.env, XDG_CONFIG_HOME: "/nonexistent" }, encoding: "utf8" },
);
console.log(`BENCH_JSON ${JSON.stringify({ label: "tsc-build", exit: build.status, time: parseTime(readFileSync(join(root, "node_modules", ".cache", "bench-tsc-time.txt"), "utf8")), stderr_tail: String(build.stderr ?? "").split(/\r?\n/).filter((line) => line !== "").slice(-3) })}`);
rmSync(join(root, "node_modules", ".cache", "bench-tsc-time.txt"), { force: true });

rmSync(cacheDir, { recursive: true, force: true });
runTimed("ts-transform-cold", "node --experimental-transform-types --no-warnings src/cli.ts --version", { NODE_COMPILE_CACHE: cacheDir }, 1);
runTimed("ts-transform-warm", "node --experimental-transform-types --no-warnings src/cli.ts --version", { NODE_COMPILE_CACHE: cacheDir }, 10);
runTimed("ts-transform-plain", "node --experimental-transform-types --no-warnings src/cli.ts --version", {}, 10);
runTimed("compiled-js", `node --no-warnings ${join(buildDir, "cli.js")} --version`, {}, 10);
runTimed("strip-types", "node --experimental-strip-types --no-warnings src/cli.ts --version", {}, 1);
