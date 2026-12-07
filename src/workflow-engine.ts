import type { LoopEvent } from "./event-registry.ts";
import { allHold, render } from "./conditions.ts";
import type { AgentChoice } from "./agent-choice.ts";
import type { Question } from "./agent-dialect.ts";
import type { Answer } from "./mailbox.ts";
import type { CommandSideEffects } from "./command-runner.ts";
import {
  answersFirst,
  givesAnswer,
  yieldTemplate,
  type Action,
  type AnswerChoice,
  type Handler,
  type RetryPolicy,
} from "./workflow-handlers.ts";
import { messageOf } from "./error-message.ts";

/** Optional per-invocation env/cwd overrides passed by the engine to `ports.run` / `ports.check`. */
export type CommandOptions = {
  env?: Record<string, string>;
  cwd?: string;
};

/** What a check port may return: plain findings (or null), or findings alongside file-command side effects. */
export type CheckPortResult = string | null | { findings: string | null; sideEffects?: CommandSideEffects };

/** What the engine does to the world; the loop supplies the real ones, a test supplies fakes. */
export interface EnginePorts {
  writeAnswer(id: string, answer: Answer, why: string): Promise<void>;
  writeChoice(choice: AgentChoice): Promise<void>;
  requestStop(): Promise<void>;
  /** Runs a command for an event; rejects when it fails or outlives its timeout. */
  run(command: string | string[], event: LoopEvent, timeoutMs: number, options?: CommandOptions): Promise<CommandSideEffects | void>;
  /** Runs a check for an event: null when it passes, its findings when it has some; rejects when the check itself breaks. */
  check(command: string | string[], event: LoopEvent, timeoutMs: number, options?: CommandOptions): Promise<CheckPortResult>;
  emit(event: LoopEvent): Promise<void>;
}

/** The handler chosen for an event, and for a question the answer it will give. */
export type Plan = { handler: Handler; answer: string[] | null };

type StepState = {
  env: Record<string, string>;
  outputs: Record<string, string>;
};

const sleep = (ms: number): Promise<void> =>
  ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Applies a repository's handlers to the loop's events.
 * - Decision handlers (`answer`, `reply`, `yield`): first matching handler wins.
 * - Side-effect handlers (`run`, `check`, `use`, `stop`): all matching handlers fan out so
 *   inherited base hooks (from `extends:`) compose cleanly with repo-specific hooks.
 * Sequential `do:` actions inside a handler share accumulated `AUTOPILOT_ENV` and `AUTOPILOT_OUTPUT`.
 */
export class WorkflowEngine {
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private handlers: Handler[],
    private readonly ports: EnginePorts,
    private baseEnv: Record<string, string> = {},
  ) {}

  /** Handlers and base env from a reloaded workflow take over from the next event. */
  replace(handlers: Handler[], baseEnv: Record<string, string> = this.baseEnv): void {
    this.handlers = handlers;
    this.baseEnv = baseEnv;
  }

  /** The first matching handler for `event`, or null. */
  plan(event: LoopEvent): Plan | null {
    return this.plans(event)[0] ?? null;
  }

  /**
   * All handlers that apply to `event`: at most one decision handler (first-match), plus every matching
   * side-effect handler in declaration order.
   */
  plans(event: LoopEvent): Plan[] {
    if (event.type.startsWith("workflow_")) return [];
    const matched: Plan[] = [];
    let decided = false;
    for (const handler of this.handlers) {
      if (handler.event !== event.type || !allHold(event, handler.when)) continue;
      const isDecision = givesAnswer(handler) || yieldTemplate(handler) !== null;
      if (isDecision && decided) continue;
      const answer = answerFor(event, handler.actions);
      if (answer === undefined) continue;
      if (isDecision) decided = true;
      matched.push({ handler, answer });
    }
    return matched;
  }

  /** Whether the plan answers a question or a reply, so a watching orchestrator need not. */
  static answers(plan: Plan): boolean {
    return givesAnswer(plan.handler);
  }

  /** The reason a handler gives for ending the iteration, for the one event whose handler may. */
  yieldReason(event: LoopEvent): string | null {
    const plan = this.plans(event).find((candidate) => yieldTemplate(candidate.handler) !== null) ?? null;
    const template = plan === null ? null : yieldTemplate(plan.handler);
    return template === null ? null : render(template, event);
  }

  /**
   * Starts the plan. The answer or reply a handler gives is written first, and the returned promise
   * resolves when it is: the loop is waiting for it, and a mailbox that polls would otherwise miss it by
   * a poll interval. Everything else (a command may take a minute) goes on in the background.
   */
  start(event: LoopEvent, plan: Plan): Promise<void> {
    const state: StepState = { env: { ...this.baseEnv }, outputs: {} };
    const { answers, rest } = answersFirst(plan.handler);
    const written = this.perform(answers, event, plan, state);
    const running = written
      .then(() => this.perform(rest, event, plan, state))
      .then(() => this.applied(event, plan))
      .finally(() => this.pending.delete(running));
    this.pending.add(running);
    return written;
  }

  /** Resolves when every started plan has finished. */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  private async perform(actions: Action[], event: LoopEvent, { handler, answer }: Plan, state: StepState): Promise<void> {
    for (const action of actions) {
      try {
        await this.apply(action, event, handler, answer, state);
      } catch (error) {
        await this.ports.emit({ type: "workflow_error", event: event.type, handler: handler.name, action: action.kind, error: messageOf(error) });
      }
    }
  }

  private applied(event: LoopEvent, { handler }: Plan): Promise<void> {
    return this.ports.emit({ type: "workflow_applied", event: event.type, handler: handler.name, actions: handler.actions.map((action) => action.kind) });
  }

  private async apply(
    action: Action,
    event: LoopEvent,
    handler: Handler,
    answer: string[] | null,
    state: StepState,
  ): Promise<void> {
    const id = String(event["id"]);
    const why = handler.why ?? `workflow ${handler.name}`;
    const view: LoopEvent = Object.keys(state.outputs).length === 0 ? event : { ...event, outputs: state.outputs };
    switch (action.kind) {
      case "answer": return answer === null ? undefined : this.ports.writeAnswer(id, answer, why);
      case "reply": return this.ports.writeAnswer(id, render(action.text, view), why);
      case "run": {
        const opts = commandOptionsFor(action, state);
        const sideEffects = await withRetry(action.retry, () =>
          this.ports.run(commandFor(action.command, view), event, action.timeoutMs, opts),
        );
        mergeSideEffects(state, sideEffects ?? undefined);
        return;
      }
      case "check": return checkWith(this.ports, action, event, view, handler, state);
      case "use": return this.ports.writeChoice({ agent: action.agent as string, model: action.model, effort: action.effort });
      case "stop": return this.ports.requestStop();
      case "yield": return undefined;
    }
  }
}

function commandOptionsFor(
  action: Extract<Action, { kind: "run" | "check" }>,
  state: StepState,
): CommandOptions | undefined {
  const mergedEnv = { ...state.env, ...(action.env ?? {}) };
  const hasEnv = Object.keys(mergedEnv).length > 0;
  if (!hasEnv && action.cwd === undefined) return undefined;
  return {
    ...(hasEnv ? { env: mergedEnv } : {}),
    ...(action.cwd === undefined ? {} : { cwd: action.cwd }),
  };
}

function mergeSideEffects(state: StepState, sideEffects: CommandSideEffects | undefined): void {
  if (sideEffects === undefined) return;
  Object.assign(state.env, sideEffects.env);
  Object.assign(state.outputs, sideEffects.outputs);
}

async function withRetry<T>(policy: RetryPolicy | undefined, task: () => Promise<T>): Promise<T> {
  const attempts = policy?.attempts ?? 1;
  const delayMs = policy?.delayMs ?? 0;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await sleep(delayMs);
    }
  }
  throw lastError;
}

/** Findings wake the orchestrator to judge them; they never go back to the agent on their own. */
async function checkWith(
  ports: EnginePorts,
  action: Extract<Action, { kind: "check" }>,
  event: LoopEvent,
  view: LoopEvent,
  handler: Handler,
  state: StepState,
): Promise<void> {
  const opts = commandOptionsFor(action, state);
  const raw = await withRetry(action.retry, () =>
    ports.check(commandFor(action.command, view), event, action.timeoutMs, opts),
  );
  const findings = typeof raw === "object" && raw !== null ? raw.findings : raw;
  if (typeof raw === "object" && raw !== null) mergeSideEffects(state, raw.sideEffects);
  if (findings === null) return;
  await ports.emit({ type: "workflow_check_failed", event: event.type, handler: handler.name, findings });
}

function commandFor(command: string | string[], event: LoopEvent): string | string[] {
  return typeof command === "string" ? command : command.map((word) => render(word, event));
}

/** `undefined`: the handler cannot answer this event; `null`: it has no answer action; else one label per question. */
function answerFor(event: LoopEvent, actions: Action[]): string[] | null | undefined {
  const action = actions.find((candidate) => candidate.kind === "answer");
  if (action === undefined || action.kind !== "answer") return null;
  const questions = Array.isArray(event["questions"]) ? (event["questions"] as Question[]) : [];
  const labels = questions.map((question) => pick(question, action.choice));
  return labels.length > 0 && labels.every((label) => label !== null) ? (labels as string[]) : undefined;
}

const RECOMMENDED = /\(recommended\)/i;

/** `recommended` applies only where the agent marked an option so; an unmarked question is left to the orchestrator. */
function pick(question: Question, choice: AnswerChoice): string | null {
  const labels = question.options.map((option) => option.label);
  if (choice === "recommended") return labels.find((label) => RECOMMENDED.test(label)) ?? null;
  if (choice === "first") return labels[0] ?? null;
  return labels.find((label) => choice.choose.test(label)) ?? null;
}
