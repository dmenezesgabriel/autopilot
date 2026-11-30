/**
 * opencode's `question` tool is dismissed under ACP (it sends the client nothing to answer) and the turn
 * ends cancelled, which halts an iteration (measured on 2.0.10; a transcript of a halted loop shows the
 * failed call 24 ms before `stopReason: cancelled`). Denying the tool in inline config takes it out of the
 * session's tool list, so the worker never calls it; checked by a probe that asks for it, with and without.
 *
 * Returns `inherited` (the operator's own OPENCODE_CONFIG_CONTENT, or none) with `permission.question` denied.
 *
 * @example
 * denyingQuestions(undefined); // '{"permission":{"question":"deny"}}'
 */
export function denyingQuestions(inherited: string | undefined): string {
  const config = inherited === undefined ? {} : parseObject(inherited, "OPENCODE_CONFIG_CONTENT", "a JSON object");
  const permission = config["permission"] === undefined ? {} : parseObject(config["permission"], "OPENCODE_CONFIG_CONTENT.permission", "an object");
  return JSON.stringify({ ...config, permission: { ...permission, question: "deny" } });
}

function parseObject(value: unknown, where: string, expected: string): Record<string, unknown> {
  const parsed: unknown = typeof value === "string" ? safeParse(value) : value;
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  throw new Error(`${where}: expected ${expected}, got ${JSON.stringify(value)}`);
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
