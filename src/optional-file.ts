import { readdir, readFile } from "node:fs/promises";

/**
 * Files the loop may legitimately not have written yet. Only "does not exist" means absent: a file that exists
 * but cannot be read (permissions, a directory in its place) is an error the caller must hear, never an empty
 * journal or a free lock.
 */

const MISSING = "ENOENT";

function absentAs<T>(fallback: T): (error: NodeJS.ErrnoException) => T {
  return (error) => {
    if (error.code === MISSING) return fallback;
    throw error;
  };
}

/**
 * The file's text, or null when it does not exist.
 *
 * @example
 * const text = await readTextIfPresent(join(runDir, "choice.json")); // null before any choice was written
 */
export function readTextIfPresent(path: string): Promise<string | null> {
  return readFile(path, "utf8").catch(absentAs<string | null>(null));
}

/**
 * The directory's entry names, or none when it does not exist.
 *
 * @example
 * const names = await listDirIfPresent(join(runDir, "orders")); // [] before the first order
 */
export function listDirIfPresent(path: string): Promise<string[]> {
  return readdir(path).catch(absentAs<string[]>([]));
}
