import type { AgentSignal } from "../../agent-signal.ts";

type UpdateMeta = {
  "cognition.ai/background"?: boolean;
  "cognition.ai/backgroundRequested"?: boolean;
  "cognition.ai/backgroundShellId"?: string;
  "cognition.ai/backgroundCommand"?: string;
  terminal_exit?: { terminal_id: string; exit_code: number | null };
};

type SessionUpdate = {
  sessionUpdate: string;
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: { plan?: string; command?: string };
  content?: { type?: string; text?: string };
  currentModeId?: string;
  _meta?: UpdateMeta;
};

// Frames that carry no decision: telemetry, catalogues and model reasoning.
const QUIET_UPDATES = new Set([
  "usage_update",
  "available_commands_update",
  "config_option_update",
  "session_info_update",
  "agent_thought_chunk",
  "user_message_chunk",
]);
const QUIET_VENDOR = [
  "_cognition.ai/mcp/",
  "_cognition.ai/output",
  "_cognition.ai/thinking_complete",
  "_cognition.ai/turn_stats",
];

/**
 * Turns one `devin acp` notification into zero or more signals. Anything
 * under `_cognition.ai/` that is not known to be quiet becomes a `vendor`
 * signal, so a payload nobody has read yet is surfaced, not dropped.
 *
 * @example
 * signalsFrom("_cognition.ai/agent_stopped", { cause: "complete" });
 * // => [{ type: "agent_stopped", cause: "complete" }]
 */
export function signalsFrom(method: string, params: unknown): AgentSignal[] {
  if (method === "session/update") return fromSessionUpdate(params);
  if (method === "_cognition.ai/agent_stopped") {
    const cause = (params as { cause?: string }).cause ?? "unknown";
    return [{ type: "agent_stopped", cause }];
  }
  if (QUIET_VENDOR.some((prefix) => method.startsWith(prefix))) return [];
  if (method.includes("cognition.ai/"))
    return [{ type: "vendor", method, params }];
  return [];
}

function fromSessionUpdate(params: unknown): AgentSignal[] {
  const update = (params as { update?: SessionUpdate }).update;
  if (!update || QUIET_UPDATES.has(update.sessionUpdate)) return [];
  switch (update.sessionUpdate) {
    case "tool_call":
      return fromToolCall(update);
    case "tool_call_update":
      return fromToolCallUpdate(update);
    case "agent_message_chunk":
      return update.content?.text
        ? [{ type: "agent_message", text: update.content.text }]
        : [];
    case "current_mode_update":
      return update.currentModeId
        ? [{ type: "mode_changed", mode: update.currentModeId }]
        : [];
    default:
      return [
        {
          type: "vendor",
          method: `session/update:${update.sessionUpdate}`,
          params,
        },
      ];
  }
}

function fromToolCall(update: SessionUpdate): AgentSignal[] {
  const toolCallId = update.toolCallId ?? "";
  const signals: AgentSignal[] = [
    { type: "tool_started", toolCallId, title: update.title ?? "" },
  ];
  if (update.rawInput?.command) {
    signals.push({
      type: "tool_command",
      toolCallId,
      command: update.rawInput.command,
    });
  }
  if (update.kind === "switch_mode" && update.rawInput?.plan !== undefined) {
    signals.push({ type: "plan_proposed", plan: update.rawInput.plan });
  }
  return signals;
}

/** A tool call update can start a background shell, report one's exit, and finish the call, each independently. */
function fromToolCallUpdate(update: SessionUpdate): AgentSignal[] {
  const meta = update._meta ?? {};
  return [backgroundStartOf(update, meta), backgroundExitOf(meta), toolFinishOf(update)].filter(
    (signal): signal is AgentSignal => signal !== null,
  );
}

function backgroundStartOf(update: SessionUpdate, meta: UpdateMeta): AgentSignal | null {
  const shellId = meta["cognition.ai/backgroundShellId"];
  if (!meta["cognition.ai/background"] || !shellId) return null;
  return {
    type: "background_started",
    shellId,
    toolCallId: update.toolCallId ?? null,
    command: meta["cognition.ai/backgroundCommand"] ?? "",
    // Joined onto the signal by the dialect from the tool_call's rawInput.
    rawCommand: null,
    auto: meta["cognition.ai/backgroundRequested"] !== true,
    outputPath: null,
  };
}

function backgroundExitOf(meta: UpdateMeta): AgentSignal | null {
  if (!meta.terminal_exit) return null;
  return {
    type: "background_exited",
    shellId: meta.terminal_exit.terminal_id,
    exitCode: meta.terminal_exit.exit_code,
  };
}

function toolFinishOf(update: SessionUpdate): AgentSignal | null {
  if (update.status !== "completed" && update.status !== "failed") return null;
  return { type: "tool_finished", toolCallId: update.toolCallId ?? "" };
}
