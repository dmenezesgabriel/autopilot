import { AGENT_NAMES, profileFor } from "./agents/index.ts";
import type { Condition, Matcher } from "./conditions.ts";
import { EVENTS, EVENT_NAMES, defaultWakeEvents, type EventName } from "./event-registry.ts";
import { WORKFLOW_DEFAULTS } from "./workflow-defaults.ts";
import type { Action, Handler } from "./workflow-handlers.ts";
import { executeModeOf, type LeftoverRule, type Workflow } from "./workflow.ts";
import { writeYaml } from "./yaml-reader.ts";

/** When an edit to a workflow option takes effect in a running loop. */
export type ReloadTiming = "per-iteration" | "startup-only";

/** Structured metadata for one configurable option in `autopilot.yaml`. */
export type OptionSpec = {
  section: string;
  path: string;
  type: string;
  default: string;
  reload: ReloadTiming;
  summary: string;
};

const HARNESS_DEFAULTS_TEXT = AGENT_NAMES.map(
  (name) => `${name}: ${profileFor(name).defaultCommand} / ${profileFor(name).bypassMode}`,
).join("; ");

/**
 * Complete, ordered reference of every configurable key in `autopilot.yaml`, sourced directly from
 * {@link WORKFLOW_DEFAULTS} and the live harness/event registries so CLI help and docs never drift.
 */
export const WORKFLOW_OPTIONS: readonly OptionSpec[] = [
  {
    section: "Core & Composition",
    path: "version",
    type: `integer (${WORKFLOW_DEFAULTS.schemaVersion})`,
    default: "required",
    reload: "per-iteration",
    summary: "Schema version this file targets; missing or unknown versions are refused.",
  },
  {
    section: "Core & Composition",
    path: "extends",
    type: "string | string[]",
    default: "[]",
    reload: "per-iteration",
    summary: "Base workflow YAML file(s) merged underneath this file (supports ~/ and relative paths).",
  },
  {
    section: "Core & Composition",
    path: "prompt",
    type: "string",
    default: JSON.stringify(WORKFLOW_DEFAULTS.prompt),
    reload: "per-iteration",
    summary: "Prompt file attached to every session's opening turn.",
  },
  {
    section: "Core & Composition",
    path: "run_dir",
    type: "string",
    default: JSON.stringify(WORKFLOW_DEFAULTS.runDir),
    reload: "startup-only",
    summary: "Directory for events.jsonl, transcripts, orders, and locks; git must ignore it.",
  },
  {
    section: "Core & Composition",
    path: "env",
    type: "Record<string, string>",
    default: "{}",
    reload: "per-iteration",
    summary: "Default environment variables passed to every on:/finish:/session: hook command.",
  },
  {
    section: "Backlog",
    path: "backlog.source",
    type: '"markdown" | "command"',
    default: JSON.stringify(WORKFLOW_DEFAULTS.backlog.source),
    reload: "per-iteration",
    summary: "Where the next work row comes from; keys for the other source are refused.",
  },
  {
    section: "Backlog",
    path: "backlog.file",
    type: "string",
    default: JSON.stringify(WORKFLOW_DEFAULTS.backlog.file),
    reload: "per-iteration",
    summary: "Markdown backlog file scanned for table rows carrying backlog.marker (markdown source).",
  },
  {
    section: "Backlog",
    path: "backlog.marker",
    type: "string",
    default: JSON.stringify(WORKFLOW_DEFAULTS.backlog.marker),
    reload: "per-iteration",
    summary: "Text identifying the next markdown table row to work (markdown source).",
  },
  {
    section: "Backlog",
    path: "backlog.command",
    type: "string | string[]",
    default: "required (command)",
    reload: "per-iteration",
    summary: "Shell string or argv whose first stdout line is the next row id (command source).",
  },
  {
    section: "Backlog",
    path: "backlog.timeout_seconds",
    type: "number (> 0)",
    default: String(WORKFLOW_DEFAULTS.backlog.commandTimeoutSeconds),
    reload: "per-iteration",
    summary: "Timeout in seconds for backlog.command (command source).",
  },
  {
    section: "Harness & Execution Stages",
    path: "harness",
    type: AGENT_NAMES.join(" | "),
    default: `${WORKFLOW_DEFAULTS.harness} (when unset)`,
    reload: "per-iteration",
    summary: "Default ACP harness when no CLI flag or `autopilot use` override is active.",
  },
  {
    section: "Harness & Execution Stages",
    path: "harnesses.<name>.model",
    type: "string | null",
    default: "harness default",
    reload: "per-iteration",
    summary: "Default model id for that harness.",
  },
  {
    section: "Harness & Execution Stages",
    path: "harnesses.<name>.effort",
    type: "string | null",
    default: "harness default",
    reload: "per-iteration",
    summary: "Default reasoning effort / thought level for that harness.",
  },
  {
    section: "Harness & Execution Stages",
    path: "harnesses.<name>.command",
    type: "string | null",
    default: "harness binary on PATH",
    reload: "per-iteration",
    summary: `Executable override for that harness (defaults: ${HARNESS_DEFAULTS_TEXT}).`,
  },
  {
    section: "Harness & Execution Stages",
    path: "harnesses.<name>.modes.execute",
    type: "string | null",
    default: "harness execute mode",
    reload: "per-iteration",
    summary: "Mode switched into once a plan is approved.",
  },
  {
    section: "Harness & Execution Stages",
    path: "plan.stages",
    type: "{ plan: {}, execute: { after: 'plan', send } }",
    default: "none",
    reload: "per-iteration",
    summary: "Explicit plan→execute handoff; execute.send is sent with the approved plan.",
  },
  {
    section: "Harness & Execution Stages",
    path: "plan.follow_up",
    type: "string | null",
    default: "null",
    reload: "per-iteration",
    summary: "Legacy shorthand for plan.stages.execute.send (mutually exclusive with plan.stages).",
  },
  {
    section: "Standing Rules",
    path: "rules_files",
    type: "string | string[]",
    default: "[]",
    reload: "per-iteration",
    summary: "External markdown/text files re-read every iteration and prepended to rules.",
  },
  {
    section: "Standing Rules",
    path: "rules",
    type: "string | string[]",
    default: "[]",
    reload: "per-iteration",
    summary: "Standing rule lines stated to every session after the prompt file.",
  },
  {
    section: "Preflight & Host Safety",
    path: "preflight.host_check",
    type: "boolean",
    default: String(WORKFLOW_DEFAULTS.preflight.hostCheck),
    reload: "per-iteration",
    summary: "Hold new sessions while host load, memory stall, or free disk is unsafe.",
  },
  {
    section: "Preflight & Host Safety",
    path: "preflight.max_load",
    type: "number (>= 0) | null",
    default: "null (CPU cores)",
    reload: "per-iteration",
    summary: "1-minute load ceiling before holding a new session (null: CPU core count; 0: disable load check while keeping memory/disk checks active).",
  },
  {
    section: "Preflight & Host Safety",
    path: "preflight.memory_stall_pct",
    type: "number (0..100)",
    default: String(WORKFLOW_DEFAULTS.preflight.memoryStallPct),
    reload: "per-iteration",
    summary: "Hold new sessions while kernel memory PSI some avg60 exceeds this % (0: any stall).",
  },
  {
    section: "Preflight & Host Safety",
    path: "preflight.min_free_gb",
    type: "number (>= 0)",
    default: String(WORKFLOW_DEFAULTS.preflight.minFreeGb),
    reload: "per-iteration",
    summary: "Minimum free GiB on run_dir volume and /tmp before starting a session (0: off).",
  },
  {
    section: "Preflight & Host Safety",
    path: "preflight.min_available_gb",
    type: "number (>= 0)",
    default: String(WORKFLOW_DEFAULTS.preflight.minAvailableGb),
    reload: "per-iteration",
    summary: "Minimum available memory (GiB, Linux MemAvailable) before starting a session (0: off).",
  },
  {
    section: "Preflight & Host Safety",
    path: "preflight.queue",
    type: "{ dir?, slots, priority?, max_wait_minutes? }",
    default: `slots: ${WORKFLOW_DEFAULTS.preflight.queue.slots} (off), priority: ${WORKFLOW_DEFAULTS.preflight.queue.priority}, max_wait_minutes: ${WORKFLOW_DEFAULTS.preflight.queue.maxWaitMinutes}`,
    reload: "per-iteration",
    summary: "Daemonless host-wide admission slot cap, priority rank (lower = higher), and scale-independent starvation promotion.",
  },
  {
    section: "Preflight & Host Safety",
    path: "preflight.wrappers",
    type: "{ program, ignore_args?, hint? }[]",
    default: "[]",
    reload: "per-iteration",
    summary: "External job-queue wrapper programs a new session waits for.",
  },
  {
    section: "Preflight & Host Safety",
    path: "preflight.leftover",
    type: "{ match, also_match? }[]",
    default: "[]",
    reload: "per-iteration",
    summary: "Regexes for processes left in the repo that a new session waits to exit.",
  },
  {
    section: "Preflight & Host Safety",
    path: "preflight.reap_ignore",
    type: "{ match, also_match? }[]",
    default: "[]",
    reload: "per-iteration",
    summary: "Regexes for shared host daemons spared from end-of-session reaping.",
  },
  {
    section: "Limits & Fallback",
    path: "limits.probe",
    type: '"none" | "cam"',
    default: JSON.stringify(WORKFLOW_DEFAULTS.limits.probe),
    reload: "per-iteration",
    summary: "External probe to end a Claude limit wait early when an account becomes usable.",
  },
  {
    section: "Limits & Fallback",
    path: "limits.fallback.min_wait_minutes",
    type: "number (>= 0)",
    default: String(WORKFLOW_DEFAULTS.limits.fallback.minWaitMinutes),
    reload: "per-iteration",
    summary: "Waits shorter than this stay on the current model; longer waits rotate.",
  },
  {
    section: "Limits & Fallback",
    path: "limits.fallback.retry_after_minutes",
    type: "number (>= 0)",
    default: String(WORKFLOW_DEFAULTS.limits.fallback.retryAfterMinutes),
    reload: "per-iteration",
    summary: "Base backoff (minutes) for limits without a reset time or refused model switches.",
  },
  {
    section: "Limits & Fallback",
    path: "limits.fallback.chain",
    type: "{ harness, model?, effort? }[] (>= 2)",
    default: "none",
    reload: "per-iteration",
    summary: "Ordered choices rotated through on long limits; model/effort default to harnesses.<name>.",
  },
  {
    section: "Pre-Finish Invariants",
    path: "finish.max_retries",
    type: "integer (>= 1)",
    default: String(WORKFLOW_DEFAULTS.finish.maxRetries),
    reload: "per-iteration",
    summary: "Maximum in-session reminder turns before emitting finish_check_unresolved.",
  },
  {
    section: "Pre-Finish Invariants",
    path: "finish.checks",
    type: "{ name?, command, timeout_seconds?, when_changed?, env?, cwd? }[]",
    default: "[]",
    reload: "per-iteration",
    summary: `Deterministic checks run before iteration_done (exit 1 feeds findings back; timeout default ${WORKFLOW_DEFAULTS.finish.timeoutSeconds}s).`,
  },
  {
    section: "Session Guards",
    path: "session.guards",
    type: "{ name?, capture?, restore?, verify?, timeout_seconds?, env?, cwd? }[]",
    default: "[]",
    reload: "per-iteration",
    summary: `Crash-safe baseline capture/restore/verify guards around sessions (timeout default ${WORKFLOW_DEFAULTS.session.guardTimeoutSeconds}s).`,
  },
  {
    section: "Orchestrator Wake & Event Handlers",
    path: "answers.on_timeout",
    type: '"default" | "wait"',
    default: JSON.stringify(WORKFLOW_DEFAULTS.answers.onTimeout),
    reload: "per-iteration",
    summary: 'Whether unanswered questions take their default after 60 min ("default") or stay waiting ("wait"); replies keep their default.',
  },
  {
    section: "Orchestrator Wake & Event Handlers",
    path: "wake",
    type: "EventName | EventName[] | (+EventName | -EventName)[]",
    default: `${defaultWakeEvents().length} default escalation events`,
    reload: "per-iteration",
    summary: "Events that wake `autopilot watch`/`wait` when unhandled; use `+event`/`-event` to adjust defaults or base `extends:` without replacing them (see `autopilot events`).",
  },
  {
    section: "Orchestrator Wake & Event Handlers",
    path: "on.<event>",
    type: "{ name?, when?, why?, do }[]",
    default: "{}",
    reload: "per-iteration",
    summary: `Event handlers (run/check default timeout ${WORKFLOW_DEFAULTS.handlers.runTimeoutSeconds}s; retry defaults ${WORKFLOW_DEFAULTS.handlers.retryAttempts} attempt, ${WORKFLOW_DEFAULTS.handlers.retryDelaySeconds}s delay).`,
  },
];

/** Formats {@link WORKFLOW_OPTIONS} as a clean, scannable CLI reference grouped by semantic section. */
export function formatWorkflowSchema(): string {
  const lines: string[] = [
    `autopilot.yaml schema (version ${WORKFLOW_DEFAULTS.schemaVersion}) — every customizable key and its explicit default`,
    "Every key except `run_dir` reloads at the start of every iteration with no loop restart.",
    "",
  ];
  let currentSection = "";
  for (const option of WORKFLOW_OPTIONS) {
    if (option.section !== currentSection) {
      if (currentSection !== "") lines.push("");
      currentSection = option.section;
      lines.push(`[${currentSection}]`);
    }
    const timing = option.reload === "startup-only" ? " [startup-only]" : "";
    lines.push(`  ${option.path} (${option.type}) — default: ${option.default}${timing}`);
    lines.push(`    ${option.summary}`);
  }
  lines.push(
    "",
    "Tips:",
    "  autopilot schema --json          emit standard JSON Schema (Draft 2020-12) for editor autocomplete",
    "  autopilot validate --resolved    print your effective autopilot.yaml with extends merged and defaults explicit",
    "  autopilot events                 list every event name and field available to wake: and on:",
  );
  return lines.join("\n");
}

type JsonObject = Record<string, unknown>;

const REACTABLE_EVENTS: readonly EventName[] = EVENT_NAMES.filter(
  (name) => !name.startsWith("workflow_"),
);

const WAKE_MODIFIER_NAMES: readonly string[] = EVENT_NAMES.flatMap((name) => [`+${name}`, `-${name}`]);

function harnessPropertiesSchema(): JsonObject {
  const properties: JsonObject = {};
  for (const name of AGENT_NAMES) {
    const profile = profileFor(name);
    properties[name] = {
      type: "object",
      additionalProperties: false,
      description: `Default settings for the ${name} harness.`,
      properties: {
        model: {
          type: ["string", "null"],
          minLength: 1,
          default: null,
          description: `Default model id for ${name} (null uses the harness's own default).`,
        },
        effort: {
          type: ["string", "null"],
          minLength: 1,
          default: null,
          description: `Default reasoning effort / thought level for ${name} (null uses the harness's own default).`,
        },
        command: {
          type: ["string", "null"],
          minLength: 1,
          default: profile.defaultCommand,
          description: `Executable to launch for ${name} (default: ${profile.defaultCommand} on PATH).`,
        },
        modes: {
          type: "object",
          additionalProperties: false,
          description: `Mode overrides for ${name}.`,
          properties: {
            execute: {
              type: ["string", "null"],
              minLength: 1,
              default: profile.bypassMode,
              description: `Mode switched into once a plan is approved (default: ${profile.bypassMode}).`,
            },
          },
        },
      },
    };
  }
  return properties;
}

function actionSchemaFor(event: EventName): JsonObject {
  const variants: JsonObject[] = [
    { $ref: "#/$defs/runAction" },
    { $ref: "#/$defs/checkAction" },
    { $ref: "#/$defs/useAction" },
    { $ref: "#/$defs/stopAction" },
  ];
  if (event === "needs_answer") variants.unshift({ $ref: "#/$defs/answerAction" });
  if (event === "needs_reply") variants.unshift({ $ref: "#/$defs/replyAction" });
  if (event === "rate_limited") variants.push({ $ref: "#/$defs/yieldAction" });
  return { oneOf: variants };
}

function eventHandlersPropertiesSchema(): JsonObject {
  const properties: JsonObject = {};
  for (const event of REACTABLE_EVENTS) {
    const spec = EVENTS[event];
    const handlerItem: JsonObject = {
      type: "object",
      additionalProperties: false,
      required: ["do"],
      properties: {
        name: {
          type: "string",
          minLength: 1,
          description: `Optional handler label recorded in the journal (default: "${event}#<index>").`,
        },
        when: {
          $ref: "#/$defs/conditionMap",
          description: `Optional filter over fields of ${event} (${["type", "at", ...spec.fields].join(", ")}) plus not/any combinators.`,
        },
        why: {
          type: ["string", "null"],
          minLength: 1,
          default: null,
          description: "Rationale recorded in the journal alongside an answer or reply action.",
        },
        do: {
          description: "Action or ordered list of actions to run when this handler matches.",
          oneOf: [
            actionSchemaFor(event),
            {
              type: "array",
              minItems: 1,
              items: actionSchemaFor(event),
            },
          ],
        },
      },
    };
    properties[event] = {
      type: "array",
      description: `${spec.means} (fields: ${spec.fields.join(", ") || "none"}).`,
      items: handlerItem,
    };
  }
  return properties;
}

/**
 * Builds the authoritative JSON Schema (Draft 2020-12) for `autopilot.yaml` (version 1).
 * Generated directly from {@link WORKFLOW_DEFAULTS}, {@link AGENT_NAMES}, and {@link EVENTS}
 * so editor autocomplete, hover docs, and CLI validation share one contract.
 */
export function buildWorkflowJsonSchema(): JsonObject {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "autopilot.v1.schema.json",
    title: "Autopilot Workflow Configuration (v1)",
    description:
      "Declarative configuration for how autopilot drives an ACP coding agent through a repository's backlog. Re-read at the start of every iteration except `run_dir`.",
    type: "object",
    additionalProperties: false,
    required: ["version"],
    properties: {
      version: {
        type: "integer",
        const: WORKFLOW_DEFAULTS.schemaVersion,
        default: WORKFLOW_DEFAULTS.schemaVersion,
        description: `Schema version this file targets (required; currently ${WORKFLOW_DEFAULTS.schemaVersion}).`,
      },
      extends: {
        $ref: "#/$defs/stringOrList",
        default: [],
        description:
          "Base workflow YAML file path(s) merged underneath this file (supports relative paths and ~/).",
      },
      prompt: {
        type: "string",
        minLength: 1,
        default: WORKFLOW_DEFAULTS.prompt,
        description: "Instruction file attached to every session's opening prompt.",
      },
      run_dir: {
        type: "string",
        minLength: 1,
        default: WORKFLOW_DEFAULTS.runDir,
        description:
          "Directory for events.jsonl, transcripts, orders, and locks (read at loop startup only; git must ignore it).",
      },
      env: {
        $ref: "#/$defs/envMap",
        default: {},
        description:
          "Default environment variables passed to every on:/finish:/session: hook command (overridden by per-command env).",
      },
      backlog: {
        description: "Where the next work row comes from.",
        default: {
          source: WORKFLOW_DEFAULTS.backlog.source,
          file: WORKFLOW_DEFAULTS.backlog.file,
          marker: WORKFLOW_DEFAULTS.backlog.marker,
        },
        oneOf: [
          {
            type: "object",
            additionalProperties: false,
            properties: {
              source: {
                const: "markdown",
                default: "markdown",
                description: "Read the next row from a markdown table carrying `marker`.",
              },
              file: {
                type: "string",
                minLength: 1,
                default: WORKFLOW_DEFAULTS.backlog.file,
                description: "Path to the markdown backlog file relative to the repository root.",
              },
              marker: {
                type: "string",
                minLength: 1,
                default: WORKFLOW_DEFAULTS.backlog.marker,
                description: "Substring identifying the next markdown table row to work.",
              },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["source", "command"],
            properties: {
              source: {
                const: "command",
                description: "Run a command whose first stdout line prints the next row id.",
              },
              command: {
                $ref: "#/$defs/commandSpec",
                description: "Shell string or argv list that prints the next row id on stdout.",
              },
              timeout_seconds: {
                type: "number",
                exclusiveMinimum: 0,
                default: WORKFLOW_DEFAULTS.backlog.commandTimeoutSeconds,
                description: "Timeout in seconds for the backlog command.",
              },
            },
          },
        ],
      },
      harness: {
        type: ["string", "null"],
        enum: [...AGENT_NAMES, null],
        default: WORKFLOW_DEFAULTS.harness,
        description: "Default ACP harness driving sessions when no CLI flag or `autopilot use` override is active.",
      },
      harnesses: {
        type: "object",
        additionalProperties: false,
        default: {},
        description: "Per-harness model, effort, executable, and execute-mode settings.",
        properties: harnessPropertiesSchema(),
      },
      plan: {
        description: "How an approved plan transitions into execution.",
        oneOf: [
          {
            type: "object",
            additionalProperties: false,
            properties: {
              stages: {
                type: "object",
                additionalProperties: false,
                description: "Explicit plan → execute stage handoff.",
                properties: {
                  plan: {
                    type: "object",
                    additionalProperties: false,
                    description: "Read-only planning stage (no options).",
                  },
                  execute: {
                    type: "object",
                    additionalProperties: false,
                    required: ["after"],
                    description: "Execution stage run after plan approval in harnesses.<name>.modes.execute.",
                    properties: {
                      after: {
                        const: "plan",
                        description: 'Must be "plan".',
                      },
                      send: {
                        type: ["string", "null"],
                        minLength: 1,
                        default: null,
                        description: "Prompt sent with the approved plan after switching to execute mode.",
                      },
                    },
                  },
                },
              },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["follow_up"],
            properties: {
              follow_up: {
                type: ["string", "null"],
                minLength: 1,
                default: null,
                description: "Legacy shorthand for plan.stages.execute.send (mutually exclusive with plan.stages).",
              },
            },
          },
        ],
      },
      rules_files: {
        $ref: "#/$defs/stringOrList",
        default: [],
        description: "External markdown/text files re-read every iteration and prepended to `rules`.",
      },
      rules: {
        $ref: "#/$defs/stringOrList",
        default: [],
        description: "Standing rule lines stated to every session after the prompt file.",
      },
      preflight: {
        type: "object",
        additionalProperties: false,
        default: {
          host_check: WORKFLOW_DEFAULTS.preflight.hostCheck,
          max_load: WORKFLOW_DEFAULTS.preflight.maxLoad,
          memory_stall_pct: WORKFLOW_DEFAULTS.preflight.memoryStallPct,
          min_free_gb: WORKFLOW_DEFAULTS.preflight.minFreeGb,
          min_available_gb: WORKFLOW_DEFAULTS.preflight.minAvailableGb,
          wrappers: [],
          leftover: [],
          reap_ignore: [],
        },
        description: "Host safety checks, host-wide priority queue, leftover process waits, and end-of-session reaping exemptions.",
        properties: {
          host_check: {
            type: "boolean",
            default: WORKFLOW_DEFAULTS.preflight.hostCheck,
            description: "Hold new sessions while host load, memory stall, or free disk space is unsafe.",
          },
          max_load: {
            type: ["number", "null"],
            minimum: 0,
            default: WORKFLOW_DEFAULTS.preflight.maxLoad,
            description: "1-minute load ceiling before holding a new session (null uses CPU core count; 0 disables the load check while keeping memory/disk checks active).",
          },
          memory_stall_pct: {
            type: "number",
            minimum: 0,
            maximum: 100,
            default: WORKFLOW_DEFAULTS.preflight.memoryStallPct,
            description: "Hold new sessions while kernel memory PSI some avg60 exceeds this % (0 waits on any stall).",
          },
          min_free_gb: {
            type: "number",
            minimum: 0,
            default: WORKFLOW_DEFAULTS.preflight.minFreeGb,
            description: "Minimum free GiB on run_dir volume and /tmp before starting a session (0 disables).",
          },
          min_available_gb: {
            type: "number",
            minimum: 0,
            default: WORKFLOW_DEFAULTS.preflight.minAvailableGb,
            description: "Minimum available memory (GiB, Linux MemAvailable) before starting a session (0 disables).",
          },
          queue: {
            type: "object",
            additionalProperties: false,
            description: "Daemonless, crash-safe host-wide priority queue & session slot cap with anti-starvation aging.",
            properties: {
              dir: {
                type: ["string", "null"],
                minLength: 1,
                default: null,
                description: "Shared host directory for slot and ticket files (default: $XDG_RUNTIME_DIR/autopilot-queue).",
              },
              slots: {
                type: "integer",
                minimum: 0,
                default: WORKFLOW_DEFAULTS.preflight.queue.slots,
                description: "Maximum concurrent autopilot sessions host-wide (0 disables queuing).",
              },
              priority: {
                type: "integer",
                default: WORKFLOW_DEFAULTS.preflight.queue.priority,
                description: "Base admission priority rank (lower number = higher priority, e.g. 1 ahead of 2).",
              },
              max_wait_minutes: {
                type: "number",
                minimum: 0,
                default: WORKFLOW_DEFAULTS.preflight.queue.maxWaitMinutes,
                description: "Wait minutes before a lower-priority waiter is promoted ahead of non-overdue waiters in FIFO order (0 disables).",
              },
            },
          },
          wrappers: {
            type: "array",
            default: [],
            description: "External job-queue wrapper programs that hold a new session back while running.",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["program"],
              properties: {
                program: {
                  type: "string",
                  minLength: 1,
                  description: "Wrapper executable basename (run directly or via a shell).",
                },
                ignore_args: {
                  $ref: "#/$defs/stringOrList",
                  default: [],
                  description: "Leading arguments that inspect/print without queuing work.",
                },
                hint: {
                  type: ["string", "null"],
                  minLength: 1,
                  default: null,
                  description: "Operator hint shown on wait (supports {{pid}} and {{dir}}).",
                },
              },
            },
          },
          leftover: {
            type: "array",
            default: [],
            description: "Process patterns left in the repository that a new session waits to exit.",
            items: { $ref: "#/$defs/patternRule" },
          },
          reap_ignore: {
            type: "array",
            default: [],
            description: "Shared host daemon patterns exempted from end-of-session reaping.",
            items: { $ref: "#/$defs/patternRule" },
          },
        },
      },
      limits: {
        type: "object",
        additionalProperties: false,
        default: { probe: WORKFLOW_DEFAULTS.limits.probe },
        description: "Usage-limit recovery probe and multi-model / multi-harness fallback chain.",
        properties: {
          probe: {
            type: "string",
            enum: ["none", "cam"],
            default: WORKFLOW_DEFAULTS.limits.probe,
            description: 'External probe to detect Claude account recovery early ("cam" or "none").',
          },
          fallback: {
            type: "object",
            additionalProperties: false,
            required: ["chain"],
            description: "Ordered fallback chain rotated through on usage limits longer than min_wait_minutes.",
            properties: {
              min_wait_minutes: {
                type: "number",
                minimum: 0,
                default: WORKFLOW_DEFAULTS.limits.fallback.minWaitMinutes,
                description: "Shorter waits sleep on the current choice; longer waits rotate along the chain.",
              },
              retry_after_minutes: {
                type: "number",
                minimum: 0,
                default: WORKFLOW_DEFAULTS.limits.fallback.retryAfterMinutes,
                description: "Base re-probe interval (minutes) for limits without a reset time or refused switches.",
              },
              chain: {
                type: "array",
                minItems: 2,
                description: "At least two distinct choices in priority order.",
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["harness"],
                  properties: {
                    harness: {
                      type: "string",
                      enum: [...AGENT_NAMES],
                      description: "Harness name for this fallback entry.",
                    },
                    model: {
                      type: ["string", "null"],
                      minLength: 1,
                      description: "Optional model id override (defaults to harnesses.<harness>.model).",
                    },
                    effort: {
                      type: ["string", "null"],
                      minLength: 1,
                      description: "Optional effort override (defaults to harnesses.<harness>.effort).",
                    },
                  },
                },
              },
            },
          },
        },
      },
      finish: {
        type: "object",
        additionalProperties: false,
        default: {
          max_retries: WORKFLOW_DEFAULTS.finish.maxRetries,
          checks: [],
        },
        description: "Deterministic pre-finish invariants evaluated before iteration_done while the session can still fix violations.",
        properties: {
          max_retries: {
            type: "integer",
            minimum: 1,
            default: WORKFLOW_DEFAULTS.finish.maxRetries,
            description: "Maximum in-session reminder turns before emitting finish_check_unresolved.",
          },
          checks: {
            type: "array",
            default: [],
            description: "Ordered pre-finish check commands (exit 0 passes, exit 1 sends findings to the worker).",
            items: { $ref: "#/$defs/finishCheck" },
          },
        },
      },
      session: {
        type: "object",
        additionalProperties: false,
        default: { guards: [] },
        description: "Crash-safe external host/device state guards around every session.",
        properties: {
          guards: {
            type: "array",
            default: [],
            description: "Guards capturing baselines before session_started and restoring/verifying in finally + startup recovery.",
            items: { $ref: "#/$defs/sessionGuard" },
          },
        },
      },
      answers: {
        type: "object",
        additionalProperties: false,
        default: { on_timeout: WORKFLOW_DEFAULTS.answers.onTimeout },
        description: "Policy for unanswered `needs_answer` questions (replies always keep their default timeout).",
        properties: {
          on_timeout: {
            type: "string",
            enum: ["default", "wait"],
            default: WORKFLOW_DEFAULTS.answers.onTimeout,
            description: '"default" selects Recommended (else first) after 60 min; "wait" keeps waiting past 60 min while still emitting needs_answer_overdue once at 10 min.',
          },
        },
      },
      wake: {
        description:
          "Events that wake `autopilot watch` and `autopilot wait` when unhandled. Supply bare event names to replace the list (or base `extends:` list), or `+event`/`-event` modifiers to add to or remove from it; mixing bare names and modifiers is rejected.",
        default: defaultWakeEvents(),
        oneOf: [
          { type: "string", enum: [...EVENT_NAMES] },
          { type: "string", enum: [...WAKE_MODIFIER_NAMES] },
          {
            type: "array",
            items: { type: "string", enum: [...EVENT_NAMES] },
          },
          {
            type: "array",
            minItems: 1,
            items: { type: "string", enum: [...WAKE_MODIFIER_NAMES] },
          },
        ],
      },
      on: {
        type: "object",
        additionalProperties: false,
        default: {},
        description: "Declarative event handlers triggered by journal events.",
        properties: eventHandlersPropertiesSchema(),
      },
    },
    $defs: {
      stringOrList: {
        oneOf: [
          { type: "string" },
          { type: "array", items: { type: "string" } },
        ],
      },
      commandSpec: {
        oneOf: [
          { type: "string", minLength: 1 },
          { type: "array", minItems: 1, items: { type: "string" } },
        ],
      },
      envMap: {
        type: "object",
        additionalProperties: { type: "string" },
      },
      patternRule: {
        type: "object",
        additionalProperties: false,
        required: ["match"],
        properties: {
          match: {
            type: "string",
            description: "Regular expression matched against process command lines.",
          },
          also_match: {
            type: "string",
            description: "Optional second regular expression that must also match.",
          },
        },
      },
      retryPolicy: {
        type: "object",
        additionalProperties: false,
        properties: {
          attempts: {
            type: "integer",
            minimum: 1,
            default: WORKFLOW_DEFAULTS.handlers.retryAttempts,
            description: "Total attempts on transient hook failure.",
          },
          delay_seconds: {
            type: "number",
            minimum: 0,
            default: WORKFLOW_DEFAULTS.handlers.retryDelaySeconds,
            description: "Delay in seconds between retry attempts.",
          },
        },
      },
      commandActionValue: {
        oneOf: [
          { $ref: "#/$defs/commandSpec" },
          {
            type: "object",
            additionalProperties: false,
            required: ["command"],
            properties: {
              command: { $ref: "#/$defs/commandSpec" },
              timeout_seconds: {
                type: "number",
                exclusiveMinimum: 0,
                default: WORKFLOW_DEFAULTS.handlers.runTimeoutSeconds,
                description: "Command timeout in seconds.",
              },
              env: { $ref: "#/$defs/envMap" },
              cwd: { type: ["string", "null"], minLength: 1 },
              retry: { $ref: "#/$defs/retryPolicy" },
            },
          },
        ],
      },
      answerAction: {
        type: "object",
        additionalProperties: false,
        required: ["answer"],
        properties: {
          answer: {
            oneOf: [
              { enum: ["recommended", "first"] },
              {
                type: "object",
                additionalProperties: false,
                required: ["choose"],
                properties: {
                  choose: { type: "string", description: "Regex selecting the first matching option label." },
                },
              },
            ],
          },
        },
      },
      replyAction: {
        type: "object",
        additionalProperties: false,
        required: ["reply"],
        properties: {
          reply: { type: "string", minLength: 1, description: "Reply text (supports {{field}} placeholders)." },
        },
      },
      runAction: {
        type: "object",
        additionalProperties: false,
        required: ["run"],
        properties: {
          run: { $ref: "#/$defs/commandActionValue" },
        },
      },
      checkAction: {
        type: "object",
        additionalProperties: false,
        required: ["check"],
        properties: {
          check: { $ref: "#/$defs/commandActionValue" },
        },
      },
      useAction: {
        type: "object",
        additionalProperties: false,
        required: ["use"],
        properties: {
          use: {
            type: "object",
            additionalProperties: false,
            required: ["harness"],
            properties: {
              harness: { type: "string", enum: [...AGENT_NAMES] },
              model: { type: ["string", "null"], minLength: 1 },
              effort: { type: ["string", "null"], minLength: 1 },
            },
          },
        },
      },
      stopAction: {
        type: "object",
        additionalProperties: false,
        required: ["stop"],
        properties: {
          stop: { const: true },
        },
      },
      yieldAction: {
        type: "object",
        additionalProperties: false,
        required: ["yield"],
        properties: {
          yield: { type: "string", minLength: 1, description: "Yield reason (supports {{field}} placeholders)." },
        },
      },
      scalar: {
        type: ["string", "number", "boolean", "null"],
      },
      matcherObject: {
        type: "object",
        minProperties: 1,
        maxProperties: 1,
        additionalProperties: false,
        properties: {
          matches: { type: "string", description: "JavaScript regular expression." },
          in: { type: "array", items: { $ref: "#/$defs/scalar" } },
          gte: { type: "number" },
          lte: { type: "number" },
          contains: { type: "string" },
          exists: { type: "boolean" },
        },
      },
      conditionMap: {
        type: "object",
        properties: {
          not: { $ref: "#/$defs/conditionMap" },
          any: {
            type: "array",
            minItems: 1,
            items: { $ref: "#/$defs/conditionMap" },
          },
        },
        additionalProperties: {
          oneOf: [
            { $ref: "#/$defs/scalar" },
            { $ref: "#/$defs/matcherObject" },
          ],
        },
      },
      finishCheck: {
        type: "object",
        additionalProperties: false,
        required: ["command"],
        properties: {
          name: { type: "string", minLength: 1, description: 'Label shown in prompts/journal (default: "finish#<index>").' },
          command: { $ref: "#/$defs/commandSpec", description: "Check command (argv supports {{head}}, {{start_head}}, {{row}}, {{repo}}, {{run_dir}})." },
          timeout_seconds: {
            type: "number",
            exclusiveMinimum: 0,
            default: WORKFLOW_DEFAULTS.finish.timeoutSeconds,
            description: "Timeout in seconds.",
          },
          when_changed: {
            $ref: "#/$defs/stringOrList",
            default: [],
            description: "Optional path regex(es) against git diff --name-only <startHead>..HEAD; empty runs always.",
          },
          env: { $ref: "#/$defs/envMap" },
          cwd: { type: ["string", "null"], minLength: 1 },
        },
      },
      sessionGuard: {
        type: "object",
        additionalProperties: false,
        anyOf: [{ required: ["restore"] }, { required: ["verify"] }],
        properties: {
          name: { type: "string", minLength: 1, description: 'Guard name recorded in events (default: "guard#<index>").' },
          capture: { $ref: "#/$defs/commandSpec", description: "Optional pre-session baseline capture command (saved to session-guards.json)." },
          restore: { $ref: "#/$defs/commandSpec", description: "Restoration command run in finally and startup recovery (reads AUTOPILOT_GUARD_BASELINE)." },
          verify: { $ref: "#/$defs/commandSpec", description: "Verification command run after restore (exit 1 emits session_guard_drifted)." },
          timeout_seconds: {
            type: "number",
            exclusiveMinimum: 0,
            default: WORKFLOW_DEFAULTS.session.guardTimeoutSeconds,
            description: "Timeout in seconds for each guard phase.",
          },
          env: { $ref: "#/$defs/envMap" },
          cwd: { type: ["string", "null"], minLength: 1 },
        },
      },
    },
  };
}

/**
 * Materializes a parsed {@link Workflow} into a plain, semantic configuration object with every built-in
 * default explicitly filled in. The object is directly serializable as YAML (`autopilot validate --resolved`)
 * or JSON (`autopilot validate --json`) and round-trips cleanly through `parseWorkflow`.
 */
export function resolvedWorkflowObject(workflow: Workflow): JsonObject {
  const effectiveHarness = workflow.harness ?? WORKFLOW_DEFAULTS.harness;
  const harnessNames = new Set<string>([effectiveHarness, ...Object.keys(workflow.harnesses)]);
  const harnesses: JsonObject = {};
  for (const name of harnessNames) {
    const settings = workflow.harnesses[name];
    const profile = profileFor(name);
    const { mode } = executeModeOf(workflow, name);
    harnesses[name] = {
      model: settings?.model ?? null,
      effort: settings?.effort ?? null,
      command: settings?.command ?? profile.defaultCommand,
      modes: { execute: mode },
    };
  }

  const backlog: JsonObject = workflow.backlog.source === "markdown"
    ? { source: "markdown", file: workflow.backlog.file, marker: workflow.backlog.marker }
    : { source: "command", command: workflow.backlog.command, timeout_seconds: workflow.backlog.timeoutMs / 1000 };

  const preflight: JsonObject = {
    host_check: workflow.hostCheck,
    max_load: workflow.maxLoad,
    memory_stall_pct: workflow.memoryStallPct,
    min_free_gb: workflow.minFreeGb,
    min_available_gb: workflow.minAvailableGb,
    ...(workflow.queue === null
      ? {}
      : {
          queue: {
            dir: workflow.queue.dir,
            slots: workflow.queue.slots,
            priority: workflow.queue.priority,
            max_wait_minutes: workflow.queue.maxWaitMinutes,
          },
        }),
    wrappers: workflow.leftover.wrappers.map((wrapper) => ({
      program: wrapper.program,
      ignore_args: wrapper.ignoreArgs,
      ...(wrapper.hint === null ? {} : { hint: wrapper.hint }),
    })),
    leftover: workflow.leftover.rules.map(serializePatternRule),
    reap_ignore: workflow.reapIgnore.map(serializePatternRule),
  };

  const limits: JsonObject = {
    probe: workflow.limitProbe,
    ...(workflow.fallback === null
      ? {}
      : {
          fallback: {
            min_wait_minutes: workflow.fallback.minWaitMs / 60_000,
            retry_after_minutes: workflow.fallback.retryAfterMs / 60_000,
            chain: workflow.fallback.chain.map((choice) => ({
              harness: choice.agent,
              ...(choice.model === null ? {} : { model: choice.model }),
              ...(choice.effort === null ? {} : { effort: choice.effort }),
            })),
          },
        }),
  };

  const finish: JsonObject = {
    max_retries: workflow.finish.maxRetries,
    checks: workflow.finish.checks.map((check) => ({
      name: check.name,
      command: check.command,
      timeout_seconds: check.timeoutMs / 1000,
      ...(check.whenChanged.length === 0 ? {} : { when_changed: check.whenChanged.map((pattern) => pattern.source) }),
      ...(check.env === undefined ? {} : { env: check.env }),
      ...(check.cwd === undefined ? {} : { cwd: check.cwd }),
    })),
  };

  const session: JsonObject = {
    guards: workflow.sessionGuards.map((guard) => ({
      name: guard.name,
      ...(guard.capture === null ? {} : { capture: guard.capture }),
      ...(guard.restore === null ? {} : { restore: guard.restore }),
      ...(guard.verify === null ? {} : { verify: guard.verify }),
      timeout_seconds: guard.timeoutMs / 1000,
      ...(guard.env === undefined ? {} : { env: guard.env }),
      ...(guard.cwd === undefined ? {} : { cwd: guard.cwd }),
    })),
  };

  const on: JsonObject = {};
  for (const handler of workflow.handlers) {
    const existing = (on[handler.event] as JsonObject[] | undefined) ?? [];
    existing.push(serializeHandler(handler));
    on[handler.event] = existing;
  }

  return {
    version: workflow.schemaVersion,
    prompt: workflow.prompt,
    run_dir: workflow.runDir,
    env: workflow.env,
    backlog,
    harness: effectiveHarness,
    harnesses,
    ...(workflow.planFollowUp === null
      ? {}
      : { plan: { stages: { plan: {}, execute: { after: "plan", send: workflow.planFollowUp } } } }),
    rules: workflow.rules,
    preflight,
    limits,
    finish,
    session,
    answers: { on_timeout: workflow.answers.onTimeout },
    wake: workflow.wake,
    on,
  };
}

/** Renders the effective workflow (with `extends:` merged and every default explicit) as valid YAML. */
export function renderResolvedWorkflowYaml(workflow: Workflow, sourcePath?: string): string {
  const header: string[] = [
    "# Effective autopilot.yaml (extends merged; built-in defaults filled in explicitly).",
  ];
  if (sourcePath !== undefined) header.push(`# Source: ${sourcePath}`);
  if (workflow.extends.length > 0) header.push(`# Merged extends: ${workflow.extends.join(" -> ")}`);
  if (workflow.rulesFiles.length > 0) header.push(`# Loaded rules_files (prepended into rules): ${workflow.rulesFiles.join(", ")}`);
  return `${header.join("\n")}\n${writeYaml(resolvedWorkflowObject(workflow))}`;
}

function serializePatternRule(rule: LeftoverRule): JsonObject {
  return rule.alsoMatch === null
    ? { match: rule.match.source }
    : { match: rule.match.source, also_match: rule.alsoMatch.source };
}

function serializeHandler(handler: Handler): JsonObject {
  const when = serializeConditions(handler.when);
  return {
    name: handler.name,
    ...(Object.keys(when).length === 0 ? {} : { when }),
    ...(handler.why === null ? {} : { why: handler.why }),
    do: handler.actions.map(serializeAction),
  };
}

function serializeConditions(conditions: readonly Condition[]): JsonObject {
  const out: JsonObject = {};
  for (const condition of conditions) {
    if ("op" in condition) {
      if (condition.op === "not") out["not"] = serializeConditions(condition.conditions);
      if (condition.op === "any") out["any"] = condition.branches.map(serializeConditions);
      continue;
    }
    out[condition.path.join(".")] = serializeMatcher(condition.matcher);
  }
  return out;
}

function serializeMatcher(matcher: Matcher): unknown {
  switch (matcher.op) {
    case "equals": return matcher.value;
    case "matches": return { matches: matcher.pattern.source };
    case "in": return { in: matcher.values };
    case "gte": return { gte: matcher.limit };
    case "lte": return { lte: matcher.limit };
    case "contains": return { contains: matcher.text };
    case "exists": return { exists: matcher.yes };
  }
}

function serializeAction(action: Action): JsonObject {
  switch (action.kind) {
    case "answer":
      return {
        answer: typeof action.choice === "string" ? action.choice : { choose: action.choice.choose.source },
      };
    case "reply":
      return { reply: action.text };
    case "yield":
      return { yield: action.reason };
    case "stop":
      return { stop: true };
    case "use":
      return {
        use: {
          harness: action.agent,
          ...(action.model === null ? {} : { model: action.model }),
          ...(action.effort === null ? {} : { effort: action.effort }),
        },
      };
    case "run":
    case "check":
      return {
        [action.kind]: {
          command: action.command,
          timeout_seconds: action.timeoutMs / 1000,
          ...(action.env === undefined ? {} : { env: action.env }),
          ...(action.cwd === undefined ? {} : { cwd: action.cwd }),
          ...(action.retry === undefined
            ? {}
            : { retry: { attempts: action.retry.attempts, delay_seconds: action.retry.delayMs / 1000 } }),
        },
      };
  }
}
