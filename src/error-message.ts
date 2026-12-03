/**
 * What went wrong, as text: an Error's message, or anything else thrown turned into a string.
 *
 * @example
 * messageOf(new Error("spawn cam ENOENT")); // "spawn cam ENOENT"
 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
