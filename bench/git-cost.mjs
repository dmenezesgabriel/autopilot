// Measures per-case git setup cost: fresh init+add+commit against copying a prepared .git directory.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseTime } from "./measure.mjs";

const root = resolve(process.argv[2] ?? ".");
const base = join(root, "node_modules", ".cache", "git-cost");
const runs = 10;

function measure(label, script) {
  rmSync(base, { recursive: true, force: true });
  mkdirSync(base, { recursive: true });
  const timeFile = join(mkdtempSync(join(tmpdir(), "bench-git-")), "time.txt");
  const result = spawnSync("/usr/bin/time", ["-v", "-o", timeFile, "bash", "-c", script], {
    cwd: base,
    env: { ...process.env, XDG_CONFIG_HOME: "/nonexistent" },
    encoding: "utf8",
  });
  const time = parseTime(readFileSync(timeFile, "utf8"));
  rmSync(base, { recursive: true, force: true });
  rmSync(join(timeFile, ".."), { recursive: true, force: true });
  console.log(`BENCH_JSON ${JSON.stringify({
    label,
    runs,
    exit: result.status,
    cpu_per_case_s: Number((time.cpu_s / runs).toFixed(3)),
    wall_per_case_s: Number((time.wall_s / runs).toFixed(3)),
    peak_mb: time.peak_mb,
    stderr_tail: String(result.stderr ?? "").split(/\r?\n/).filter((line) => line !== "").slice(-3),
  })}`);
}

const files = (dir) => `
  mkdir -p "${dir}/docs"
  printf 'x\\n' > "${dir}/docs/backlog.md"
  printf 'y\\n' > "${dir}/autopilot.yaml"
  printf '.run/\\n' > "${dir}/.gitignore"
  git -C "${dir}" add -A
  git -C "${dir}" -c user.email=t@t -c user.name=t commit -q -m initial
`;

measure("fresh-init", `set -e
for i in $(seq 1 ${runs}); do
  d="${base}/a-$i"
  mkdir -p "$d"
  git -C "$d" init -q -b main
  ${files("$d")}
done`);

measure("copied-prepared-git", `set -e
t="${base}/template"
mkdir -p "$t"
git -C "$t" init -q -b main
for i in $(seq 1 ${runs}); do
  d="${base}/b-$i"
  mkdir -p "$d"
  cp -a "$t/.git" "$d/.git"
  ${files("$d")}
done`);
