import type { AgentError, RateLimitVerdict } from "../../rate-limit.ts";

const FREE_USAGE_LIMIT = /rate limit exceeded/i;
// OpenCode Go's plan cap, measured in a real journal on 2026-12-19 ("Internal error: OpenCode Go monthly usage
// limit reached. ..."). Unclassified, it was retried as an error and halted the loop.
const GO_MONTHLY_LIMIT = /monthly usage limit reached/i;

/**
 * Classifies a prompt error from `opencode acp` as a limit, or null when it is
 * some other failure. Only the texts measured are read: the 429 opencode's
 * free models answer with ("Error from provider (Console): Rate limit
 * exceeded. Please try again later.", error type FreeUsageLimitError), which
 * prints no reset time and so polls; and OpenCode Go's monthly cap, which is
 * `monthly` so a fallback chain rotates past it (without one the loop halts). Out-of-credit (402), data-policy (403)
 * and upstream (503) failures are not limits and keep the loop's own error
 * path. How the prompt reply carries a provider error over ACP has not been
 * observed, so this reads the message text wherever the loop finds it.
 *
 * @example
 * classifyOpencodeError({ message: "Error from provider (Console): Rate limit exceeded. Please try again later." });
 * // => { kind: "poll" }
 */
export function classifyOpencodeError(error: AgentError): RateLimitVerdict | null {
  if (GO_MONTHLY_LIMIT.test(error.message)) return { kind: "monthly" };
  return FREE_USAGE_LIMIT.test(error.message) ? { kind: "poll" } : null;
}
