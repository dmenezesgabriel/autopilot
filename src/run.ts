import { messageOf } from "./error-message.ts";
import { basename, resolve } from "node:path";
import { systemClock } from "./clock.ts";
import { AGENT_NAMES, DEFAULT_AGENT, profileFor } from "./agents/index.ts";
import { HostAdmissionQueue } from "./host-queue.ts";
import {
  refreshChoice,
  resolveChoice,
  type AgentChoice,
  type ChoiceOverride,
  type RefreshDeps,
} from "./agent-choice.ts";
import { checkCommandDetailed, runCommand } from "./command-runner.ts";
import { requiredValue } from "./flags.ts";
import { GitCli } from "./git-probe.ts";
import { DEFAULT_TIMING, DirectoryMailboxFiles, Mailbox, nextAskNumber } from "./mailbox.ts";
import { nextRowOf, planFollowUpOf, rotationStateOf, type LoopContext } from "./loop-context.ts";
import { pickInChain } from "./rotation.ts";
import {
  readHostReadings,
  readProcEntries,
  waitUntilReady,
  type PreflightDeps,
} from "./preflight.ts";
import { ProgressTracker } from "./progress.ts";
import { RunDir, isProcessAlive } from "./run-dir.ts";
import { acquireCheckoutLock } from "./checkout-lock.ts";
import { journalSignals } from "./signal-journal.ts";
import { summarizeJournal } from "./journal-summary.ts";
import { sessionChoice, runSession } from "./session.ts";
import { isEntryPoint } from "./entry-point.ts";
import { DEFAULT_WORKFLOW_FILE, loadWorkflow, type Workflow } from "./workflow.ts";
import { WorkflowEngine } from "./workflow-engine.ts";
import { WorkflowMailboxFiles } from "./workflow-hook.ts";
import { closeDoneOrders } from "./loop-orders.ts";
import type { LoopEvent } from "./event-registry.ts";
import { ProcfsSessionProcesses, reapSession, runDirMarks, STARTUP_REAP_TIMING } from "./session-reaper.ts";
import { defaultSessionGuardPorts, recoverSessionGuards } from "./session-guards.ts";
import { compressOldTranscripts } from "./transcript-retention.ts";

const MINUTE = 60_000;

/** What `run`'s flags say; null or absent where a flag is not given. */
export type RunArguments = {
  repoRoot: string;
  workflowPath: string;
  /** True when `--workflow` named the file, so a missing one is an error instead of the defaults. */
  workflowRequired: boolean;
  runDir: string | null;
  promptFile: string | null;
  harness: string | null;
  agentCommand: string | null;
  model: string | null;
  effort: string | null;
  planFollowUp: string | null;
};

/**
 * Flags: `--repo <dir>` (default: cwd), `--workflow <file>` (default: autopilot.yaml in the repo,
 * optional; a file named here must exist), `--run-dir <dir>` and `--prompt <file>` (each outranks the
 * workflow, which outranks the default), `--harness <name>` (`--agent` is the same flag), `--model <id>`, `--effort <value>` and
 * `--agent-command <path>` (each outranks the workflow's `harness` and `harnesses`, one field at a time;
 * given any of the first three the loop writes them to `choice.json`, where `autopilot use` also writes
 * and where `use --reset` removes them), and `--plan-follow-up <command>` (outranks the workflow; default: none).
 */
export function parseArguments(argv: string[], cwd: string): RunArguments {
  const flag = (name: string): string | undefined => {
    const at = argv.indexOf(name);
    return at === -1 ? undefined : argv[at + 1];
  };
  const repoRoot = resolve(flag("--repo") ?? cwd);
  const harness = harnessFlag(argv);
  const prompt = flag("--prompt");
  const runDir = flag("--run-dir");
  return {
    repoRoot,
    workflowPath: resolve(repoRoot, flag("--workflow") ?? DEFAULT_WORKFLOW_FILE),
    workflowRequired: argv.includes("--workflow"),
    runDir: runDir === undefined ? null : resolve(runDir),
    promptFile: prompt === undefined ? null : resolve(repoRoot, prompt),
    harness,
    agentCommand: flag("--agent-command") ?? null,
    model: requiredValue(argv, "--model", "a model id the harness offers"),
    effort: requiredValue(argv, "--effort", "an effort the harness offers"),
    planFollowUp: requiredValue(
      argv,
      "--plan-follow-up",
      'a command such as "/engineering-mode"',
    ),
  };
}

/** The harness a flag names (`--harness`, or its older spelling `--agent`); null when neither is given. A flag with no value is refused, since guessing would run the wrong harness. */
function harnessFlag(argv: string[]): string | null {
  const at = argv.findIndex((word) => word === "--harness" || word === "--agent");
  return at === -1 ? null : profileFor(argv[at + 1]).name;
}

/**
 * The override the start flags make, on top of the one already in `choice.json`; null when no flag chooses.
 * A flag overrides the field it names and leaves the others as they are, so restarting a loop with
 * `--harness devin` keeps the model an operator chose with `autopilot use` (writing the flags alone erased
 * it, and the next session ran on the harness's default model without any message). The exception is a
 * flag that switches the harness: the old model and effort belonged to the other harness, which may not
 * offer them, so they go, as they do for `autopilot use`.
 *
 * @example
 * overrideFromFlags({ harness: "devin", model: null, effort: null }, { agent: "devin", model: "swe-2-high", effort: null });
 * // => { agent: "devin", model: "swe-2-high", effort: null }
 */
export function overrideFromFlags(
  args: { harness: string | null; model: string | null; effort: string | null },
  existing: ChoiceOverride | null = null,
): ChoiceOverride | null {
  if (args.harness === null && args.model === null && args.effort === null) return null;
  const carries = existing !== null && (args.harness === null || existing.agent === args.harness);
  return {
    agent: args.harness ?? existing?.agent ?? null,
    model: args.model ?? (carries ? existing.model : null),
    effort: args.effort ?? (carries ? existing.effort : null),
  };
}

function choiceDeps(context: LoopContext): RefreshDeps {
  return {
    read: () => context.runDir.readChoice(),
    resolve: (override) => resolveChoice(override, context.workflow, DEFAULT_AGENT),
    emit: context.emit,
    knowsAgent: (name) => AGENT_NAMES.includes(name),
  };
}

function preflightDeps(context: LoopContext): PreflightDeps {
  return {
    repoRoot: context.repoRoot,
    leftover: context.workflow.leftover,
    nextRow: () => nextRowOf(context),
    checkHost: context.workflow.hostCheck,
    maxLoad: context.workflow.maxLoad,
    memoryStallPct: context.workflow.memoryStallPct,
    minFreeGb: context.workflow.minFreeGb,
    minAvailableGb: context.workflow.minAvailableGb,
    hostQueue: context.workflow.queue === null ? null : new HostAdmissionQueue(context.workflow.queue, basename(context.repoRoot)),
    readHost: () => readHostReadings(context.runDir.path),
    readProcs: readProcEntries,
    stopRequested: () => context.runDir.stopRequested(),
    readPause: () => context.runDir.readPause(),
    clock: systemClock,
    emit: context.emit,
    recheckMs: MINUTE,
    repeatReportMs: 10 * MINUTE,
    stuckAfterMs: 30 * MINUTE,
  };
}

/**
 * Reads the workflow again, so an edit takes effect at the next iteration with no restart: a rule
 * changed in a loop that holds its text in memory would otherwise need a deploy and a restart. A file
 * that no longer reads keeps the previous workflow and is journaled; a typo must not stop a working loop.
 * The run directory is the one thing a running loop cannot move, so it is not re-read.
 */
async function reloadWorkflow(context: LoopContext): Promise<void> {
  try {
    context.workflow = await loadWorkflow(context.workflowPath, context.workflowRequired);
    context.engine.replace(context.workflow.handlers, context.workflow.env);
  } catch (error) {
    await context.emit({ type: "workflow_invalid", error: messageOf(error) });
  }
}

async function runLoop(
  context: LoopContext,
  startingChoice: AgentChoice,
): Promise<number> {
  const tracker = new ProgressTracker();
  let current = startingChoice;
  for (;;) {
    await reloadWorkflow(context);
    // Before preflight: a sleep until every limited model's mark expires must not hold a host queue slot.
    current = await rotateIfLimited(context, await refreshChoice(choiceDeps(context), current));
    const ready = await waitUntilReady(preflightDeps(context));
    if (ready.kind !== "ready") {
      await context.emit({ type: ready.kind });
      return 0;
    }
    try {
      // Again after preflight: `autopilot use` while it waited (a pause can last hours) picks this session's model.
      current = await refreshChoice(choiceDeps(context), current);
      current = await rotateIfLimited(context, current);
      const startHead = await context.git.head();
      await context.emit({ type: "iteration_started", row: ready.row, head: startHead });
      const outcome = await runSession(context, sessionChoice(context, current), ready.row);
      await context.emit({ type: `iteration_${outcome.kind}`, ...outcome });
      await closeDoneOrders(context, startHead);
      const verdict = tracker.record(outcome);
      if (!verdict.keepGoing) {
        await context.emit({ type: "loop_halted", reason: verdict.reason });
        return 1;
      }
    } finally {
      await ready.slotLease?.release();
    }
  }
}

/**
 * The choice the chain leaves for this iteration, worked out between iterations as `autopilot use` is:
 * the first element whose mark expired — which is how the preferred model is probed back — or the
 * soonest when all are marked, after a sleep until it may be tried. A session started early would only
 * be rejected and re-marked, so the wait happens here, not inside one.
 */
async function rotateIfLimited(
  context: LoopContext,
  current: AgentChoice,
): Promise<AgentChoice> {
  const fb = context.workflow.fallback;
  if (fb === null) return current;
  const state = await rotationStateOf(context);
  const pick = pickInChain(fb, current, state.limited, new Date());
  if (pick.kind === "keep") return current;
  if (pick.kind === "wait") {
    await context.emit({ type: "rate_limited", wakeAt: pick.wakeAt });
    await systemClock.sleep(
      Math.max(0, new Date(pick.wakeAt).getTime() - Date.now()),
    );
  }
  await context.emit({ type: "agent_choice_changed", from: current, to: pick.choice });
  return pick.choice;
}

/** A previous loop died mid-iteration: say so in the journal, so the unfinished work is not forgotten. */
async function recordInterrupted(context: LoopContext): Promise<void> {
  const { open } = summarizeJournal(await context.runDir.readEvents());
  if (!open) return;
  await context.emit({
    type: "iteration_interrupted",
    n: open.n,
    row: open.row,
    sessionId: open.sessionId,
    pending: open.pending.map((ask) => ask.id),
    running: open.running,
  });
}

/** The loop's journal, with the workflow in front of it: every event passes the engine on its way in. */
function workflowFiles(
  runDir: RunDir,
  repoRoot: string,
  workflow: Workflow,
): { files: WorkflowMailboxFiles; engine: WorkflowEngine } {
  const inner = new DirectoryMailboxFiles(runDir.path, () => new Date().toISOString());
  let currentIteration = 0;
  let currentRow = "";
  let currentStartHead = "";
  // The engine journals through the files that wrap it, so its own events pass the workflow like any other;
  // they exist only once the engine does, and the engine emits nothing before an event reaches it.
  let files: WorkflowMailboxFiles | undefined;
  const emitThroughFiles = (event: LoopEvent): Promise<void> => {
    if (files === undefined) throw new Error(`the workflow engine emitted ${event.type} before the journal that wraps it existed`);
    if (event.type === "iteration_started") {
      currentIteration += 1;
      currentRow = typeof event["row"] === "string" ? event["row"] : "";
      currentStartHead = typeof event["head"] === "string" ? event["head"] : "";
    }
    return files.appendEvent(event);
  };
  const hookEnv = (extra?: Record<string, string>): Record<string, string> => ({
    ...(currentIteration > 0 ? { AUTOPILOT_ITERATION: String(currentIteration) } : {}),
    ...(currentRow !== "" ? { AUTOPILOT_ROW: currentRow } : {}),
    ...(currentStartHead !== "" ? { AUTOPILOT_START_HEAD: currentStartHead } : {}),
    ...(extra ?? {}),
  });
  const engine = new WorkflowEngine(
    workflow.handlers,
    {
      writeAnswer: (id, answer, why) => runDir.writeAnswer(id, answer, why),
      writeChoice: (choice) => runDir.writeChoice(choice),
      requestStop: () => runDir.requestStop(),
      run: (command, event, timeoutMs, options) =>
        runCommand(command, event, timeoutMs, {
          repoRoot,
          runDir: runDir.path,
          ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
          env: hookEnv(options?.env),
        }),
      check: (command, event, timeoutMs, options) =>
        checkCommandDetailed(command, event, timeoutMs, {
          repoRoot,
          runDir: runDir.path,
          ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
          env: hookEnv(options?.env),
        }),
      emit: emitThroughFiles,
    },
    workflow.env,
  );
  files = new WorkflowMailboxFiles(inner, engine);
  return { files, engine };
}

/** The loop's context for this start: the repository, its workflow and run directory, and the journal they write to. */
async function loopContextOf(args: RunArguments, workflow: Workflow, runDir: RunDir): Promise<LoopContext> {
  const { files, engine } = workflowFiles(runDir, args.repoRoot, workflow);
  let context: LoopContext | undefined;
  context = {
    repoRoot: args.repoRoot,
    workflowPath: args.workflowPath,
    workflowRequired: args.workflowRequired,
    workflow,
    engine,
    flags: { prompt: args.promptFile, planFollowUp: args.planFollowUp },
    commandOverride: null,
    runDir,
    git: new GitCli(args.repoRoot),
    mailbox: new Mailbox(
      files,
      systemClock,
      DEFAULT_TIMING,
      nextAskNumber(await runDir.readEvents()),
      async () => (await runDir.readPause()) !== null,
      () => context?.workflow.answers.onTimeout ?? "default",
    ),
    emit: (event) => files.appendEvent(event),
  };
  return context;
}

/**
 * The agent this start runs: the start flags, laid over the override already in choice.json and saved there
 * so `autopilot use` and `next` see them, then resolved against the workflow. A choice.json that cannot be
 * read is refused whether or not flags were given; dropping it quietly would lose the model and effort it set.
 */
async function startingChoice(args: RunArguments, runDir: RunDir, workflow: Workflow): Promise<AgentChoice> {
  const existing = await runDir.readChoice();
  const flagged = overrideFromFlags(args, existing);
  if (flagged !== null) await runDir.writeChoice(flagged);
  return resolveChoice(flagged ?? existing, workflow, DEFAULT_AGENT);
}

export async function main(argv: string[]): Promise<number> {
  const args = parseArguments(argv, process.cwd());
  const workflow = await loadWorkflow(args.workflowPath, args.workflowRequired);
  const runDir = new RunDir(args.runDir ?? resolve(args.repoRoot, workflow.runDir));
  await runDir.acquireLock(process.pid, isProcessAlive);
  let checkoutLock: Awaited<ReturnType<typeof acquireCheckoutLock>>;
  try {
    checkoutLock = await acquireCheckoutLock(args.repoRoot, runDir.path, process.pid, isProcessAlive);
  } catch (error) {
    await runDir.releaseLock();
    throw error;
  }
  const releaseLocks = async (): Promise<void> => {
    await runDir.releaseLock();
    await checkoutLock.release();
  };
  let activeCleanup: (() => Promise<void>) | null = null;
  const context = await loopContextOf(args, workflow, runDir);
  context.setActiveCleanup = (fn) => {
    activeCleanup = fn;
  };
  journalSignals({
    on: (signal, handler) => process.on(signal, handler),
    emit: context.emit,
    cleanup: async () => {
      await activeCleanup?.();
      await context.engine.idle();
    },
    release: releaseLocks,
    exit: (code) => process.exit(code),
  });
  try {
    const choice = await startingChoice(args, runDir, workflow);
    context.commandOverride = args.agentCommand === null ? null : { agent: choice.agent, command: args.agentCommand };
    await context.emit({
      type: "loop_started",
      repoRoot: args.repoRoot,
      pid: process.pid,
      ...choice,
      planFollowUp: planFollowUpOf(context),
    });
    await recordInterrupted(context);
    await reapSession(runDirMarks(runDir.path), {
      processes: new ProcfsSessionProcesses(),
      clock: systemClock,
      timing: STARTUP_REAP_TIMING,
      emit: context.emit,
      ignore: context.workflow.reapIgnore,
    });
    await recoverSessionGuards(
      context.workflow.sessionGuards,
      { repoRoot: context.repoRoot, runDir: runDir.path, workflowEnv: context.workflow.env },
      { ...defaultSessionGuardPorts, emit: context.emit },
    );
    await compressOldTranscripts(runDir.path).catch(() => {});
    return await runLoop(context, choice);
  } finally {
    // A command the workflow started on the last event (a page on loop_halted) must not be cut off by exiting.
    await context.engine.idle();
    await releaseLocks();
  }
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(JSON.stringify({ type: "loop_crashed", error: String(error) }));
      process.exit(2);
    },
  );
}
