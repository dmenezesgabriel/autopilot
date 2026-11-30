import type { AgentDialect, AskedQuestions, PermissionOption, ReadPermission } from "../../agent-dialect.ts";
import type { AgentSignal } from "../../agent-signal.ts";
import { signalsFrom } from "./signals.ts";

type PermissionParams = {
  toolCall?: { title?: string };
  options?: PermissionOption[];
};

/**
 * `opencode acp`'s wire shapes, as measured on 2.0.10. It declares no client
 * capability: the only request opencode sends a client is a permission
 * request (options `once`, `always`, `reject`), and its `question` tool is
 * dismissed under ACP even when the client declares elicitation, so there is
 * no question to read. Nor is there a plan-exit request: a plan turn ends the
 * turn, which the profile says by having no plan-exit options. A command is
 * repeated by every `in_progress` frame of its tool call, so the dialect
 * reports each once and a dialect serves one session.
 */
export class OpencodeDialect implements AgentDialect {
  readonly clientCapabilities = {};
  private readonly commandsReported = new Set<string>();

  askedQuestions(params: unknown): AskedQuestions {
    throw new Error(
      `opencode sends no question over ACP, but one arrived: expected no elicitation request, got ${JSON.stringify(params)}`,
    );
  }

  readPermission(params: unknown): ReadPermission {
    const { toolCall, options } = params as PermissionParams;
    const title = toolCall?.title ?? "";
    return {
      ask: { toolTitle: title, toolName: title, isExitPlan: false, options: options ?? [] },
      plan: null,
    };
  }

  signalsFrom(method: string, params: unknown): AgentSignal[] {
    return signalsFrom(method, params).filter((signal) => this.isNew(signal));
  }

  private isNew(signal: AgentSignal): boolean {
    if (signal.type !== "tool_command") return true;
    if (this.commandsReported.has(signal.toolCallId)) return false;
    this.commandsReported.add(signal.toolCallId);
    return true;
  }
}
