// Runs one command under /usr/bin/time -v, parses GNU time output and Node's TAP totals, and prints one
// machine-readable JSON line. Temporary benchmark helper; not part of the product.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function parseElapsed(text) {
  const parts = text.trim().split(":").map(Number);
  if (parts.some((part) => Number.isNaN(part))) return NaN;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

export function parseTap(stdout) {
  const totals = {};
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^# (tests|suites|pass|fail|failed|cancelled|skipped|todo|duration_ms) ([0-9.]+)$/.exec(line);
    if (match) totals[match[1]] = Number(match[2]);
  }
  const failing = [...new Set(
    stdout.split(/\r?\n/)
      .map((line) => /^not ok \d+ - (.*)$/.exec(line)?.[1])
      .filter((name) => name !== undefined),
  )].slice(0, 30);
  return { totals, failing };
}

export function parseTestNames(stdout) {
  const stack = [];
  const names = [];
  for (const line of stdout.split(/\r?\n/)) {
    const subtest = /^(\s*)# Subtest: (.*)$/.exec(line);
    if (subtest) {
      const indent = subtest[1].length;
      while (stack.length > 0 && stack.at(-1).indent >= indent) stack.pop();
      stack.push({ indent, name: subtest[2] ?? "" });
      continue;
    }
    if (!/^\s*type: 'test'$/.test(line)) continue;
    const path = stack.map((entry) => entry.name).join(" > ");
    if (path !== "") names.push(path);
  }
  const sorted = [...names].sort();
  return {
    count: names.length,
    digest: createHash("sha256").update(sorted.join("\n")).digest("hex").slice(0, 16),
  };
}

export function parseTime(text) {
  const value = (key) => {
    const match = new RegExp(`^\\s*${key}:\\s*(.*)$`, "m").exec(text);
    return match?.[1]?.trim() ?? "";
  };
  const user = Number(value("User time \\(seconds\\)"));
  const sys = Number(value("System time \\(seconds\\)"));
  const peakKb = Number(value("Maximum resident set size \\(kbytes\\)"));
  return {
    user_s: user,
    sys_s: sys,
    cpu_s: Number((user + sys).toFixed(2)),
    wall_s: Number(parseElapsed(value("Elapsed \\(wall clock\\) time \\(h:mm:ss or m:ss\\)")).toFixed(2)),
    peak_mb: Number((peakKb / 1024).toFixed(1)),
    time_exit: Number(value("Exit status")),
  };
}

export function measureOnce({ label, dir, flags = "", env = {}, clear = [], commit = "", direct = false }) {
  for (const path of clear) rmSync(path, { recursive: true, force: true });
  const timeFile = join(mkdtempSync(join(tmpdir(), "bench-time-")), "time.txt");
  const opts = flags.trim() === "" ? "--test-reporter=tap" : `${flags} --test-reporter=tap`;
  const childEnv = { ...process.env, XDG_CONFIG_HOME: "/nonexistent", ...env };
  let command = ["npm", "test"];
  if (direct) {
    const flagList = flags.trim() === "" ? [] : flags.trim().split(/\s+/);
    command = [process.execPath, "--experimental-transform-types", "--no-warnings", "--test", ...flagList, "--test-reporter=tap", "src/**/*.test.ts"];
  } else {
    childEnv.NODE_OPTIONS = opts;
  }
  const started = Date.now();
  const result = spawnSync("/usr/bin/time", ["-v", "-o", timeFile, ...command], {
    cwd: dir,
    env: childEnv,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  const elapsed = Number(((Date.now() - started) / 1000).toFixed(2));
  const timeText = readFileSync(timeFile, "utf8");
  rmSync(join(timeFile, ".."), { recursive: true, force: true });
  const { totals, failing } = parseTap(result.stdout ?? "");
  const names = parseTestNames(result.stdout ?? "");
  const timed = parseTime(timeText);
  const record = {
    test_names: names.count,
    test_names_digest: names.digest,
    label,
    dir,
    commit,
    exit: result.status,
    measured_wall_s: elapsed,
    ...timed,
    tests: totals.tests ?? null,
    pass: totals.pass ?? null,
    fail: totals.fail ?? totals.failed ?? null,
    skipped: totals.skipped ?? null,
    cancelled: totals.cancelled ?? null,
    duration_ms: totals.duration_ms ?? null,
    failing,
    stderr_tail: String(result.stderr ?? "").split(/\r?\n/).filter((line) => line !== "").slice(-5),
  };
  return record;
}
