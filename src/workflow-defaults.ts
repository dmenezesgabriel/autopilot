import { DEFAULT_AGENT } from "./agents/index.ts";
import { DEFAULT_RUN_DIR } from "./run-dir.ts";

/**
 * Single source of truth for every built-in default in `autopilot.yaml`.
 *
 * Parsers (`workflow.ts`, `finish-checks.ts`, `session-guards.ts`, `workflow-handlers.ts`),
 * schema generation (`workflow-schema.ts`), starter templates (`starter-workflow.ts`), and
 * resolved-config inspection (`workflow-commands.ts`) all read from here so defaults can
 * never drift across code, validation, and documentation.
 */
export const WORKFLOW_DEFAULTS = {
  schemaVersion: 1,
  file: "autopilot.yaml",
  prompt: "prompt-execution.md",
  runDir: DEFAULT_RUN_DIR,
  harness: DEFAULT_AGENT,
  backlog: {
    source: "markdown" as const,
    file: "docs/backlog.md",
    marker: "← next",
    commandTimeoutSeconds: 30,
  },
  preflight: {
    hostCheck: true,
    maxLoad: null as number | null,
    memoryStallPct: 5,
    minFreeGb: 1,
    minAvailableGb: 1,
    queue: {
      slots: 0,
      priority: 50,
      maxWaitMinutes: 45,
    },
  },
  limits: {
    probe: "none" as const,
    fallback: {
      minWaitMinutes: 10,
      retryAfterMinutes: 30,
    },
  },
  finish: {
    maxRetries: 2,
    timeoutSeconds: 30,
  },
  session: {
    guardTimeoutSeconds: 15,
  },
  answers: {
    onTimeout: "default" as const,
  },
  handlers: {
    runTimeoutSeconds: 60,
    retryAttempts: 1,
    retryDelaySeconds: 5,
  },
} as const;
