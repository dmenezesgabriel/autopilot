import type { AgentSignal } from "../../agent-signal.ts";

type ToolInput = {
  CommandLine?: string;
  Content?: string;
  ArtifactMetadata?: { RequestFeedback?: boolean };
};

type SessionUpdate = {
  sessionUpdate: string;
  toolCallId?: string;
  title?: string;
  status?: string;
  rawInput?: ToolInput;
  content?: { type?: string; text?: string };
  currentModeId?: string;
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

/**
 * Turns one `agy acp` notification into zero or more signals, as measured on 1.5.25. A tool call arrives as one
 * `tool_call` frame that already carries its input (a command as `rawInput.CommandLine`), then a
 * `tool_call_update` that repeats the input and says `completed` or `failed`; so the command is read from the
 * first frame only, and needs no memory. agy holds its turn open while a command it moved to the background runs
 * and reports the exit inside that turn (measured: told to end the turn at once, it ended it only after the
 * command exited), so there is no background signal here. A plan is the content of a file written with
 * `ArtifactMetadata.RequestFeedback`: four of four plan turns wrote one and ended with a pointer to it, and no
 * edit outside plan mode carried the metadata. An update nobody has read yet becomes a `vendor` signal.
 *
 * @example
 * signalsFrom("session/update", { update: { sessionUpdate: "current_mode_update", currentModeId: "plan" } });
 * // => [{ type: "mode_changed", mode: "plan" }]
 */
export function signalsFrom(method: string, params: unknown): AgentSignal[] {
  if (method === "session/update") return fromSessionUpdate(params);
  if (method.startsWith("_")) return [{ type: "vendor", method, params }];
  return [];
}

function fromSessionUpdate(params: unknown): AgentSignal[] {
  const update = (params as { update?: SessionUpdate }).update;
  if (!update || QUIET_UPDATES.has(update.sessionUpdate)) return [];
  switch (update.sessionUpdate) {
    case "tool_call":
      return fromToolCall(update, update.toolCallId ?? "");
    case "tool_call_update":
      return isFinished(update) ? [{ type: "tool_finished", toolCallId: update.toolCallId ?? "" }] : [];
    case "agent_message_chunk":
      return update.content?.text ? [{ type: "agent_message", text: update.content.text }] : [];
    case "current_mode_update":
      return update.currentModeId ? [{ type: "mode_changed", mode: update.currentModeId }] : [];
    default:
      return [{ type: "vendor", method: `session/update:${update.sessionUpdate}`, params }];
  }
}

function fromToolCall(update: SessionUpdate, toolCallId: string): AgentSignal[] {
  const signals: AgentSignal[] = [{ type: "tool_started", toolCallId, title: update.title ?? "" }];
  const input = update.rawInput ?? {};
  if (input.CommandLine) signals.push({ type: "tool_command", toolCallId, command: input.CommandLine });
  if (input.ArtifactMetadata?.RequestFeedback === true && input.Content) signals.push({ type: "plan_proposed", plan: input.Content });
  return signals;
}

function isFinished(update: SessionUpdate): boolean {
  return update.status === "completed" || update.status === "failed";
}
