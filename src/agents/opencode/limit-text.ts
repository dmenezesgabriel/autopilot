import type { AgentError, RateLimitVerdict } from "../../rate-limit.ts";

const FREE_USAGE_LIMIT = /rate limit exceeded/i;

/**
 * Classifies a prompt error from `opencode acp` as a limit, or null when it is
 * some other failure. Only the one text measured is read: the 429 opencode's
 * free models answer with ("Error from provider (Console): Rate limit
 * exceeded. Please try again later.", error type FreeUsageLimitError), which
 * prints no reset time and so polls. Out-of-credit (402), data-policy (403)
 * and upstream (503) failures are not limits and keep the loop's own error
 * path. How the prompt reply carries a provider error over ACP has not been
 * observed, so this reads the message text wherever the loop finds it.
 *
 * @example
 * classifyOpencodeError({ message: "Error from provider (Console): Rate limit exceeded. Please try again later." });
 * // => { kind: "poll" }
 */
export function classifyOpencodeError(error: AgentError): RateLimitVerdict | null {
  return FREE_USAGE_LIMIT.test(error.message) ? { kind: "poll" } : null;
}
