import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Resolves symlinks and relative segments, falling back to `resolve` when a path does not exist on disk. */
function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * True when the module at `moduleUrl` is the script node was started with (including through a symlink
 * such as `npm install -g .` or a relative path), so an entry file can export its functions for tests
 * and still run as a CLI. `import.meta.main` would say the same, but the installed Node typings lack it.
 *
 * @example
 * if (isEntryPoint(import.meta.url)) void main();
 */
export function isEntryPoint(moduleUrl: string, entryArg: string | undefined = process.argv[1]): boolean {
  if (entryArg === undefined || entryArg === "") return false;
  return canonicalPath(entryArg) === canonicalPath(fileURLToPath(moduleUrl));
}
