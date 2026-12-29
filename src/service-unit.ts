import { basename, dirname, join } from "node:path";

export type UnitInput = {
  /** The repository the loop drives; its directory name names the unit. */
  repoRoot: string;
  /** How this autopilot runs (node, its flags and the CLI file), so the unit runs the code it was generated from. */
  command: string[];
  home: string;
  /** Extra `run.ts` flags, such as `--agent devin --model swe-2-high`. */
  runArguments: string[];
  /** The PATH of the shell that installs the unit: where the repository's own tools (pnpm, adb) were found. */
  callerPath: string;
};

export const unitNameFor = (repoRoot: string): string => `autopilot-${basename(repoRoot)}.service`;

/**
 * A systemd user unit that starts the loop at boot and brings it back when it dies. A loop started by
 * hand does not survive a host shutdown, and nothing starts it again when the host returns.
 *
 * The loop's own exit codes decide what is restarted. Exit 1 is its circuit breaker (no progress in two
 * iterations, a weekly limit, a refusal): restarting that would spend credits on a run the loop judged
 * stuck, so it is excluded. A crash (exit 2) or a kill is restarted, after a pause, at most five times an
 * hour. `systemd` reads the loop's SIGTERM stop as a normal stop. `KillMode=mixed` sends that SIGTERM to the
 * loop alone, which ends the agent's turn before it stops the agent; systemd's default signals every process
 * at once, and the agent then dies in mid-turn. What is left when the loop has exited is killed.
 *
 * @example
 * renderUnit({ repoRoot: "/r/app", command: ["/n/bin/node", "/a/dist/cli.js"], home: "/h", runArguments: [] });
 */
export function renderUnit(input: UnitInput): string {
  const exec = [
    ...input.command.map(quote),
    "run",
    "--repo",
    quote(input.repoRoot),
    ...input.runArguments.map(quote),
  ].join(" ");
  return [
    "[Unit]",
    `Description=${escapeSpecifier(`autopilot loop for ${basename(input.repoRoot)}`)}`,
    "StartLimitIntervalSec=3600",
    "StartLimitBurst=5",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${escapeSpecifier(input.repoRoot)}`,
    `Environment=${quoteEnv(`PATH=${pathFor(input)}`)}`,
    `ExecStart=${exec}`,
    "Restart=on-failure",
    "RestartSec=30",
    "RestartPreventExitStatus=1",
    "KillMode=mixed",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

const SYSTEM_PATH = ["/usr/local/bin", "/usr/bin", "/bin"];

/**
 * The node that runs the loop holds `claude-agent-acp`; `~/.local/bin` holds `cam`, `devin`, `agy`;
 * `~/.opencode/bin` holds `opencode`. Then the installing shell's own absolute entries, because no fixed
 * list knows a repository's gate tools (pnpm in `~/.local/share/pnpm` was missing for one), then the system.
 */
function pathFor(input: UnitInput): string {
  const own = [dirname(input.command[0] as string), join(input.home, ".local/bin"), join(input.home, ".opencode/bin")];
  const caller = input.callerPath.split(":").filter((entry) => entry.startsWith("/"));
  return [...new Set([...own, ...caller.filter((entry) => !SYSTEM_PATH.includes(entry)), ...SYSTEM_PATH])].join(":");
}

/** Doubles `%` so systemd never treats a literal percent sign in a path or argument as a unit specifier. */
function escapeSpecifier(text: string): string {
  return text.replaceAll("%", "%%");
}

/** Quotes a systemd `Environment=` assignment when it contains whitespace, quotes, or backslashes. */
function quoteEnv(assignment: string): string {
  const escaped = escapeSpecifier(assignment);
  return /[\s"\\]/.test(escaped) ? `"${escaped.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : escaped;
}

function quote(word: string): string {
  const escaped = escapeSpecifier(word);
  return /^[\w@%+=:,./-]+$/.test(escaped) ? escaped : `"${escaped.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}
