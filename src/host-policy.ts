import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { asObject, onlyKeys, type Obj } from "./shape.ts";
import { readYaml } from "./yaml-reader.ts";

/** What holds for a whole host. Everything else (backlog, harness, handlers) belongs to one repository. */
const HOST_POLICY_KEYS = ["version", "rules", "preflight"] as const;

/**
 * The host's own workflow layer, merged underneath every repository's on this host.
 *
 * @example
 * hostPolicyPath({ XDG_CONFIG_HOME: "/etc/xdg" }); // => "/etc/xdg/autopilot/host.yaml"
 */
export function hostPolicyPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env["XDG_CONFIG_HOME"] || join(homedir(), ".config"), "autopilot/host.yaml");
}

/** The host file's keys, or null on a host that has none. A key that is not host policy is refused by name. */
export async function readHostPolicy(path: string): Promise<Obj | null> {
  const source = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (source === null) return null;
  const raw = asObject(readYaml(source, path) ?? {}, path);
  onlyKeys(raw, HOST_POLICY_KEYS, path);
  return raw;
}
