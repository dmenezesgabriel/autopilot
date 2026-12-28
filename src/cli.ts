import { isCtlCommand, runCtl } from "./ctl.ts";
import { isEntryPoint } from "./entry-point.ts";
import { main as runLoop } from "./run.ts";
import { doctorCommand, events, guide, init, pending, psCommand, readVersion, schemaCommand, simulateCommand, validate, waitCommand, watch } from "./workflow-commands.ts";
import { messageOf } from "./error-message.ts";
import { worktreesCommand } from "./worktree-commands.ts";

const USAGE = `autopilot: drives an ACP coding agent through a repository's backlog, one session per commit.

usage: autopilot <command> [--repo <dir>] ...

  run [flags]        start the loop (flags: --harness --model --effort --agent-command --prompt --workflow
                     --run-dir --plan-follow-up)
  init               write a starter autopilot.yaml
  guide              how to orchestrate this loop: the commands, the events and what to do
  validate [--resolved|--json]  read autopilot.yaml and print summary, resolved YAML with defaults, or JSON
  schema [--json]    every customizable autopilot.yaml key and default (--json: JSON Schema Draft 2020-12)
  doctor [--json]    run preflight diagnostics (workflow, git, harness, disk + /tmp, gitignore, backlog, lock)
  events [--json]    every event a workflow can name, with its fields
  simulate           replay the journal through the workflow, running nothing
  ps [--all] [--json] list active workers across directories (today's commits, live activity, next rows)
  worktrees [--json] the linked worktrees: which are finished, what each frees, why the rest are kept
  worktrees remove <name>... [--discard <ignored path>] [--unmerged]   remove them, keeping branches; refuses to lose work
  status             what runs, what waits, what finished
  pending            the questions and replies still waiting, as JSON
  watch [--types a,b|+a,-b]  print, as JSON lines, the events an orchestrator must act on
  wait [--timeout s] [--types a,b|+a,-b] [--from-now]  print the next such event and return (exit 124 after --timeout s, default 270)
  answer <id> [--why <reason>] <label>...   --why is journaled, never sent to the worker
  reply <id> [--why <reason>] <text>        --why is journaled, never sent to the worker
  use <harness> [--model <id>] [--effort <value>] | use --reset
  order <text> | order close <n> [--why <evidence>]   work for the worker, given every session until done
  orders             the open and closed orders
  decisions [--query <terms>] [--row <id>] [--last n] [--json]  search past operator answers, replies, and --why rationales
  tail [--turns n] [--tools n] [--chars n] [--json]   readable recent turns and tool calls from the newest transcript
  pause [--why <reason>]   hold before the next iteration and freeze ask timeouts until resumed
  resume                   clear a pause so the loop continues
  steer [--why <reason>] <text>     cancel the running turn (or end a wait on background work), keep the session alive, and send <text> next
  stop
  report [--since <48h|7d|ISO>] [--by model|row] [--json]   run health, model/row scorecards, cost, and drift alerts
  service print|install [run flags]
  --version

--repo <dir> names the repository (default: the current directory); its autopilot.yaml says everything else.`;

/** Routes a command line to its command; the exit code is the loop's own for `run`, 0 or 1 otherwise. */
export async function cli(argv: string[]): Promise<number> {
  const [command = "", ...rest] = argv;
  // Before any command runs: `steer --help` sent "--help" to a worker as an instruction, and `run --help` started
  // a loop (2026-12-11). A message is one argument, so a whole argument that is a help flag never is one.
  if (rest.some(isHelpFlag)) return (console.log(USAGE), 0);
  if (command === "run") return runLoop(rest);
  if (command === "watch") return watchUntilInterrupted(rest);
  if (command === "wait") return waitUntilInterrupted(rest);
  const print = (text: string): number => (console.log(text), 0);
  if (isCtlCommand(command)) return print(await runCtl(argv));
  if (command === "validate") return print(await validate(rest));
  if (command === "schema") return print(schemaCommand(rest));
  if (command === "doctor") return printWithCode(await doctorCommand(rest));
  if (command === "worktrees") return printWithCode(await worktreesCommand(rest));
  if (command === "events") return print(events(rest));
  if (command === "init") return print(await init(rest));
  if (command === "guide") return print(await guide(rest));
  if (command === "simulate") return print(await simulateCommand(rest));
  if (command === "ps") return print(await psCommand(rest));
  if (command === "pending") return print(await pending(rest));
  if (command === "--version" || command === "-v") return print(await readVersion());
  if (command === "" || isHelpFlag(command) || command === "help") return print(USAGE);
  throw new Error(`unknown command ${JSON.stringify(command)}\n\n${USAGE}`);
}

function printWithCode({ output, code }: { output: string; code: number }): number {
  console.log(output);
  return code;
}

function isHelpFlag(argument: string): boolean {
  return argument === "--help" || argument === "-h";
}

async function watchUntilInterrupted(args: string[]): Promise<number> {
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
  await watch(args, (line) => console.log(line), controller.signal);
  return 0;
}

async function waitUntilInterrupted(args: string[]): Promise<number> {
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
  return waitCommand(args, (line) => console.log(line), (text) => console.error(text), controller.signal);
}

export function main(argv: string[]): void {
  cli(argv).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(messageOf(error));
      process.exit(1);
    },
  );
}

/** Run as a script (`node src/cli.ts`, `node dist/cli.js`, a service unit), not only through bin/autopilot.js. */
if (isEntryPoint(import.meta.url)) main(process.argv.slice(2));
