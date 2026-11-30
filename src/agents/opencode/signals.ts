import type { AgentSignal } from "../../agent-signal.ts";

type SessionUpdate = {
  sessionUpdate: string;
  toolCallId?: string;
  title?: string;
  status?: string;
  rawInput?: { command?: string };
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
 * Turns one `opencode acp` notification into zero or more signals, as measured
 * on 2.0.10. A tool call arrives as a `pending` frame whose title is the tool's
 * name, then as `in_progress` frames that carry the command (repeated), then
 * as `completed` or `failed`. Opencode has no background shells and no
 * rate-limit frame, so neither has a signal here: a limit arrives as the
 * prompt's error. An update or extension method nobody has read yet becomes a
 * `vendor` signal, so a payload is surfaced, not dropped.
 *
 * @example
 * signalsFrom("session/update", { update: { sessionUpdate: "current_mode_update", currentModeId: "build" } });
 * // => [{ type: "mode_changed", mode: "build" }]
 */
export function signalsFrom(method: string, params: unknown): AgentSignal[] {
  if (method === "session/update") return fromSessionUpdate(params);
  if (method.startsWith("_")) return [{ type: "vendor", method, params }];
  return [];
}

function fromSessionUpdate(params: unknown): AgentSignal[] {
  const update = (params as { update?: SessionUpdate }).update;
  if (!update || QUIET_UPDATES.has(update.sessionUpdate)) return [];
  const toolCallId = update.toolCallId ?? "";
  switch (update.sessionUpdate) {
    case "tool_call":
      return [{ type: "tool_started", toolCallId, title: update.title ?? "" }];
    case "tool_call_update":
      return fromToolCallUpdate(update, toolCallId);
    case "agent_message_chunk":
      return update.content?.text ? [{ type: "agent_message", text: update.content.text }] : [];
    case "current_mode_update":
      return update.currentModeId ? [{ type: "mode_changed", mode: update.currentModeId }] : [];
    default:
      return [{ type: "vendor", method: `session/update:${update.sessionUpdate}`, params }];
  }
}

function fromToolCallUpdate(update: SessionUpdate, toolCallId: string): AgentSignal[] {
  const signals: AgentSignal[] = [];
  if (update.rawInput?.command) {
    signals.push({ type: "tool_command", toolCallId, command: update.rawInput.command });
  }
  if (update.status === "completed" || update.status === "failed") {
    signals.push({ type: "tool_finished", toolCallId });
  }
  return signals;
}
