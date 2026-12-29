import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { ActivityLedger } from "./activity-ledger.ts";
import {
  AcpAgent,
  ModelSelectionError,
  type AgentHandlers,
  type PromptBlock,
} from "./acp-agent.ts";
import { type AgentChoice } from "./agent-choice.ts";
import type { AgentProfile } from "./agent-profile.ts";
import { profileFor } from "./agents/index.ts";
import { BackgroundExitWatcher, fileTaskOutputs } from "./background-exit-watcher.ts";
import { systemClock } from "./clock.ts";
import { ChainSession, type RotationStore } from "./chain-session.ts";
import { acpApplier } from "./choice-applier.ts";
import { buildHandlers } from "./handlers.ts";
import { runIteration, type IterationDeps, type IterationOutcome } from "./iteration.ts";
import { RpcError } from "./json-rpc.ts";
import { limitProbeFor } from "./limit-probe.ts";
import { nextRowOf, planFollowUpOf, promptFileOf, rotationStateOf, type LoopContext } from "./loop-context.ts";
import { liveArgvOf, nodeProcfs } from "./proc-tree.ts";
import { spawnAcpAgent, type SpawnedAgent } from "./spawn-agent.ts";
import { askOrchestratorTool } from "./ask-tool.ts";
import { McpToolServer } from "./mcp-http-server.ts";
import { OrderBook, ordersPrompt, type Order } from "./orders.ts";
import { SessionOrders } from "./session-orders.ts";
import { newSessionMark, ProcfsSessionProcesses, REAP_TIMING, reapSession, SESSION_MARK, STARTUP_REAP_TIMING } from "./session-reaper.ts";
import { MarkedTurnCensus } from "./turn-census.ts";
import { compressOldTranscripts } from "./transcript-retention.ts";
import { executeModeOf } from "./workflow.ts";
import { runBounded } from "./signal-journal.ts";
import { evaluateFinishChecks, runFinishCheckCommand } from "./finish-checks.ts";
import { captureSessionGuards, defaultSessionGuardPorts, teardownSessionGuards } from "./session-guards.ts";
import { prepareSessionScratch, SCRATCH_ENV_VAR } from "./session-scratch.ts";

const BACKGROUND_POLL_MS = 10_000;
/** A live agent answers a cancel within about a second, even on a loaded host; one that does not is stopped anyway. */
const END_TURN_MS = 5_000;

/** What one session runs on: the agent's profile and executable, and the model and effort asked of it. */
export type SessionChoice = {
  profile: AgentProfile;
  command: string;
  model: string | null;
  effort: string | null;
};

/**
 * The executable a harness starts: the `--agent-command` flag when it was given for this harness, else the
 * workflow's `harnesses.<name>.command`, else the harness's own, found on PATH.
 *
 * @example
 * commandFor("devin", null, { devin: { model: null, effort: null, command: "/opt/devin" } }, "devin"); // "/opt/devin"
 */
export function commandFor(
  harness: string,
  flagged: { agent: string; command: string } | null,
  harnesses: Readonly<Record<string, { command: string | null }>>,
  fallback: string,
): string {
  if (flagged !== null && flagged.agent === harness) return flagged.command;
  return harnesses[harness]?.command ?? fallback;
}

export function sessionChoice(context: LoopContext, choice: AgentChoice): SessionChoice {
  const profile = profileFor(choice.agent);
  return {
    profile,
    command: commandFor(profile.name, context.commandOverride, context.workflow.harnesses, profile.defaultCommand),
    model: choice.model,
    effort: choice.effort,
  };
}

/**
 * The prompt file attached, then the workflow's standing rules, then the orchestrator's open orders. Rules and
 * orders are blocks of their own so a session hears them as instructions, not as part of the file; with none
 * there is no block.
 */
export async function openingPrompt(
  promptFile: string,
  standingRules: string[],
  openOrders: Order[],
  scratchDir?: string,
): Promise<PromptBlock[]> {
  const text = await readFile(promptFile, "utf8");
  const blocks: PromptBlock[] = [
    {
      type: "resource",
      resource: {
        uri: `file://${promptFile}`,
        mimeType: "text/markdown",
        text,
      },
    },
    { type: "text", text: `Follow ${basename(promptFile)} (attached).` },
  ];
  if (scratchDir !== undefined) {
    blocks.push({
      type: "text",
      text: `Ephemeral scratch directory for this session: ${scratchDir} ($${SCRATCH_ENV_VAR}, on disk — not /tmp). Write captures, temp logs, and scratch artifacts there; autopilot clears it automatically when the next session starts.`,
    });
  }
  if (standingRules.length > 0) {
    blocks.push({ type: "text", text: standingRules.join("\n") });
  }
  const orders = ordersPrompt(openOrders);
  if (orders !== null) blocks.push({ type: "text", text: orders });
  return blocks;
}

type Session = {
  spawned: SpawnedAgent;
  ledger: ActivityLedger;
  watcher: BackgroundExitWatcher;
  agent: AcpAgent;
  probeShellExits: (() => Promise<void>) | null;
  /** The `ask_orchestrator` tool server, for a harness whose own question tool reaches nobody; null otherwise. */
  askServer: McpToolServer | null;
  /** The mark every process of this session carries, so what it leaves running can be found and ended. */
  mark: string;
  /** On-disk ephemeral scratch directory rotated at each session start (`AUTOPILOT_SCRATCH`). */
  scratchDir: string;
};

function askServerOf(context: LoopContext, ledger: ActivityLedger): McpToolServer {
  return new McpToolServer([
    askOrchestratorTool(async (questions) => {
      ledger.enterQuestion();
      try {
        return await context.mailbox.askQuestions(questions);
      } finally {
        ledger.leaveQuestion(systemClock.now());
      }
    }),
  ]);
}

/**
 * Starts the agent and wires its callbacks. An agent that reports no exit for
 * a background command (Claude) names the file the output goes to, so the
 * watcher reads it and feeds the exit back through the same handler a frame
 * would have used.
 */
function openSession(context: LoopContext, choice: SessionChoice, scratchDir: string): Session {
  const stamp = new Date().toISOString().replaceAll(":", "-");
  const mark = newSessionMark(context.runDir.path);
  const spawned = spawnAcpAgent(
    context.repoRoot,
    join(context.runDir.path, `acp-${stamp}.jsonl`),
    choice.command,
    choice.profile.launchArgs,
    { ...choice.profile.launchEnv(process.env), [SESSION_MARK]: mark, [SCRATCH_ENV_VAR]: scratchDir },
  );
  const ledger = new ActivityLedger();
  const handlers = buildHandlers({
    ledger,
    clock: systemClock,
    emit: context.emit,
    askQuestions: (questions) => context.mailbox.askQuestions(questions),
    watchBackground: (shellId, outputPath) =>
      watcher.watch(shellId, outputPath),
    declinePlanExit: planFollowUpOf(context) !== null,
    exitPlan: choice.profile.exitPlan,
  });
  const watcher = backgroundWatcherOf(context, handlers);
  const agent = new AcpAgent(
    spawned.channel,
    handlers,
    choice.profile.createDialect(),
  );
  return {
    spawned,
    ledger,
    watcher,
    agent,
    probeShellExits: choice.profile.probesShellLiveness
      ? () => probeShellExits(spawned, ledger, handlers)
      : null,
    askServer: choice.profile.questionsByTool ? askServerOf(context, ledger) : null,
    mark,
    scratchDir,
  };
}

/** Reads the output files of background commands and feeds each exit back through the session's handlers. */
function backgroundWatcherOf(context: LoopContext, handlers: AgentHandlers): BackgroundExitWatcher {
  return new BackgroundExitWatcher(
    systemClock,
    fileTaskOutputs,
    (shellId, exitCode) => handlers.onSignal({ type: "background_exited", shellId, exitCode }),
    (shellId, error) => void context.emit({ type: "background_watch_error", shellId, error: error.message }),
    BACKGROUND_POLL_MS,
  );
}

/**
 * An auto-backgrounded shell started life as a `bash -c` child of the agent
 * process, so when the agent reports no exit but the shell's command appears
 * in no descendant argv, the kernel has already recorded the exit the wire
 * lost. `null` from the probe means the tree could not be read and nothing is
 * inferred.
 */
async function probeShellExits(
  spawned: SpawnedAgent,
  ledger: ActivityLedger,
  handlers: AgentHandlers,
): Promise<void> {
  if (spawned.pid === undefined) return;
  const argv = await liveArgvOf(spawned.pid, nodeProcfs);
  if (argv === null) return;
  for (const shellId of ledger.deadShellIds(argv)) {
    handlers.onSignal({
      type: "background_exited",
      shellId,
      exitCode: null,
      via: "liveness",
    });
  }
}

async function driveSession(
  context: LoopContext,
  choice: SessionChoice,
  session: Session,
  row?: string,
): Promise<IterationOutcome> {
  const refused = await startOrLeaveRefused(context, choice, session);
  if (refused !== null) return refused;
  return runIteration(await iterationDepsOf(context, choice, session, row));
}

/**
 * Starts the session, or gives the outcome that leaves a fallback element the agent no longer offers. Only
 * the start is covered: a refusal later on means a model that could not be put back, which must halt.
 */
async function startOrLeaveRefused(
  context: LoopContext,
  choice: SessionChoice,
  session: Session,
): Promise<IterationOutcome | null> {
  try {
    await startAgentSession(context, choice, session);
    return null;
  } catch (error) {
    if (!(error instanceof ModelSelectionError)) throw error;
    const walk = chainSessionOf(context, choice, session.agent);
    const reason = (await walk?.onStartRefused(error.message, new Date())) ?? null;
    if (reason === null) throw error;
    return { kind: "yielded", reason, viaChain: true };
  }
}

/** Opens the ACP session on the chosen model and effort and journals what the agent settled on. */
async function startAgentSession(
  context: LoopContext,
  choice: SessionChoice,
  { agent, askServer }: Session,
): Promise<void> {
  await agent.initialize();
  const mcpServers = askServer === null ? [] : [await askServer.start()];
  const sessionId = await agent.newSession(context.repoRoot, mcpServers);
  const model =
    choice.model === null
      ? agent.currentModel()
      : await agent.selectModel(choice.model);
  const effort =
    choice.effort === null
      ? agent.currentEffort()
      : await agent.selectEffort(choice.effort);
  await context.emit({
    type: "session_started",
    sessionId,
    agent: choice.profile.name,
    model,
    effort,
  });
}

/** What the iteration engine runs on: the session's agent, the workflow's rules and orders, and the chosen profile's behavior. */
async function iterationDepsOf(
  context: LoopContext,
  choice: SessionChoice,
  { spawned, agent, ledger, probeShellExits, mark, scratchDir }: Session,
  row?: string,
): Promise<IterationDeps> {
  const walk = chainSessionOf(context, choice, agent);
  const sessionOrders = new SessionOrders(new OrderBook(context.runDir.path), context.emit, row);
  return {
    agent,
    ledger,
    git: context.git,
    clock: systemClock,
    askReply: (why, last) => context.mailbox.askReply(why, last),
    emit: context.emit,
    openingPrompt: await openingPrompt(promptFileOf(context), context.workflow.rules, await sessionOrders.opening(), scratchDir),
    newOrders: () => sessionOrders.news(),
    planFollowUp: planFollowUpOf(context),
    planEndsWithTurn: choice.profile.exitPlan === null,
    timing: choice.profile.timing,
    bypassMode: executeModeOf(context.workflow, choice.profile.name).mode,
    classifyError: choice.profile.classifyError,
    limitProbe: choice.profile.usesClaudeAccounts
      ? limitProbeFor(context.workflow.limitProbe)
      : null,
    probeShellExits,
    yieldOnLimit: (wakeAt) =>
      context.engine.yieldReason({ type: "rate_limited", wakeAt }),
    rotateOnLimit: async (limit, now) => (await walk?.onLimit(limit, now)) ?? null,
    probePreferred: async (now) => (await walk?.probePreferred(now)) ?? null,
    recordTurnSuccess: async () => {
      await walk?.recordSuccess();
    },
    turnCensus: new MarkedTurnCensus(new ProcfsSessionProcesses(), mark, spawned.pid),
    ignoreTurnProcess: choice.profile.ignoreTurnProcess,
    pollSteer: () => context.runDir.takeSteer(),
    nextRow: row === undefined ? null : () => nextRowOf(context),
    ...(context.workflow.finish.checks.length === 0
      ? {}
      : {
          finishCheckMaxRetries: context.workflow.finish.maxRetries,
          checkFinish: (startHead: string, head: string) =>
            evaluateFinishChecks(
              context.workflow.finish.checks,
              {
                repoRoot: context.repoRoot,
                runDir: context.runDir.path,
                startHead,
                head,
                ...(row === undefined ? {} : { row }),
                workflowEnv: context.workflow.env,
              },
              {
                changedFiles: (from, to) => context.git.changedFiles(from, to),
                runCheck: runFinishCheckCommand,
                emit: context.emit,
              },
            ),
        }),
  };
}

/**
 * The session's place in the workflow's fallback chain, or null when the workflow has none. The marks
 * are read through {@link rotationStateOf}, so a corrupt `rotation.json` is journaled and counts as no
 * marks, as a corrupt `choice.json` keeps the current choice.
 */
function chainSessionOf(
  context: LoopContext,
  choice: SessionChoice,
  agent: AcpAgent,
): ChainSession | null {
  const fb = context.workflow.fallback;
  if (fb === null) return null;
  const current: AgentChoice = { agent: choice.profile.name, model: choice.model, effort: choice.effort };
  const marks: RotationStore = {
    read: () => rotationStateOf(context),
    write: (state) => context.runDir.writeRotation(state),
  };
  return new ChainSession(fb, current, acpApplier(agent), marks, context.emit);
}

export async function runSession(
  context: LoopContext,
  choice: SessionChoice,
  row?: string,
): Promise<IterationOutcome> {
  const scratchDir = await prepareSessionScratch(context.runDir.path);
  const guardPorts = { ...defaultSessionGuardPorts, emit: context.emit };
  const guardContext = { repoRoot: context.repoRoot, runDir: context.runDir.path, workflowEnv: context.workflow.env };
  const guardBaselines = await captureSessionGuards(context.workflow.sessionGuards, guardContext, guardPorts);
  const session = openSession(context, choice, scratchDir);
  let tornDown = false;
  const teardown = async (timing = REAP_TIMING): Promise<void> => {
    if (tornDown) return;
    tornDown = true;
    session.watcher.stopAll();
    await runBounded(() => session.agent.endTurn(), END_TURN_MS);
    await session.spawned.stop();
    await session.askServer?.stop();
    await reapSession(session.mark, {
      processes: new ProcfsSessionProcesses(),
      clock: systemClock,
      timing,
      emit: context.emit,
      ignore: context.workflow.reapIgnore,
    });
    await teardownSessionGuards(context.workflow.sessionGuards, guardContext, guardBaselines, guardPorts);
    await context.runDir.clearSteer().catch(() => {});
  };
  context.setActiveCleanup?.(() => teardown(STARTUP_REAP_TIMING));
  try {
    return await driveSession(context, choice, session, row);
  } catch (error) {
    const spawnErr = session.spawned.spawnError();
    if (spawnErr !== null) {
      return {
        kind: "halted",
        reason: `session setup failed: could not start ${choice.command}: ${spawnErr.message}`,
      };
    }
    if (error instanceof RpcError) {
      return {
        kind: "halted",
        reason: `session setup failed: ${error.message}`,
      };
    }
    if (error instanceof ModelSelectionError) {
      return { kind: "halted", reason: error.message };
    }
    throw error;
  } finally {
    context.setActiveCleanup?.(null);
    await teardown(REAP_TIMING);
    await compressOldTranscripts(context.runDir.path).catch(() => {});
  }
}

