import { execFile } from "node:child_process";
import { messageOf } from "./error-message.ts";

/** How a workflow names the probe it wants: `cam` asks the cam CLI, `none` waits for the agent's reset time. */
export type LimitProbeKind = "cam" | "none";

/**
 * What a probe saw of the account the agent runs on. `unknown` (the tool is missing, failed or printed
 * something unexpected) says why, and the loop then waits for the agent's own reset time as it would
 * without a probe.
 */
export type ProbeReading = { kind: "usable" } | { kind: "limited" } | { kind: "unknown"; why: string };

/** Whether the account the agent runs on can take a request again, asked without spending a token. */
export interface LimitProbe {
  read(): Promise<ProbeReading>;
}

type Window = { pct?: unknown };
type CamStatus = {
  active?: {
    usageStatus?: unknown;
    usage?: { fiveHour?: Window; sevenDay?: Window; scoped?: unknown };
  };
};

const unknown = (why: string): ProbeReading => ({ kind: "unknown", why });

/**
 * Reads `cam status --json` (the live account's usage). The account can take a request when it is
 * not exhausted: every window it reports is under 100%. The API itself rejects at 100%, so no other
 * threshold is invented; a request that is still rejected only sends the loop back to waiting.
 *
 * @example
 * readingOfCamStatus('{"active":{"usageStatus":"ok","usage":{"fiveHour":{"pct":13},"sevenDay":{"pct":2},"scoped":[]}}}');
 * // => { kind: "usable" }
 */
export function readingOfCamStatus(json: string): ProbeReading {
  const parsed = parseCamStatus(json);
  if (parsed === null) return unknown(`\`cam status --json\` printed text that is not JSON: ${json.slice(0, 80)}`);
  const active = parsed.active;
  if (active === undefined) return unknown("`cam status --json` names no active account");
  if (active.usageStatus !== "ok" || !active.usage) {
    return unknown(`\`cam status --json\` reports usageStatus ${JSON.stringify(active.usageStatus)}${active.usage ? "" : " and no usage"}`);
  }
  const { fiveHour, sevenDay, scoped } = active.usage;
  const percents = [fiveHour, sevenDay, ...(Array.isArray(scoped) ? scoped : [])].map((window) => (window as Window | undefined)?.pct);
  if (!percents.slice(0, 2).every((pct) => typeof pct === "number")) return unknown("`cam status --json` gives no fiveHour and sevenDay percentages");
  return percents.every((pct) => typeof pct !== "number" || pct < 100) ? { kind: "usable" } : { kind: "limited" };
}

function parseCamStatus(json: string): CamStatus | null {
  try {
    return JSON.parse(json) as CamStatus;
  } catch {
    return null;
  }
}

export type RunText = (command: string, args: string[]) => Promise<string>;

/** `cam` is the account manager that moves the live Claude login to the account with the most headroom. */
export class CamLimitProbe implements LimitProbe {
  constructor(private readonly run: RunText) {}

  async read(): Promise<ProbeReading> {
    let output: string;
    try {
      output = await this.run("cam", ["status", "--json"]);
    } catch (error) {
      return unknown(`\`cam status --json\` failed: ${messageOf(error)}`);
    }
    return readingOfCamStatus(output);
  }
}

export const runText: RunText = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 30_000 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });

/** The probe the config names; `none` leaves the loop waiting for the agent's own reset time. */
export function limitProbeFor(kind: LimitProbeKind): LimitProbe | null {
  return kind === "cam" ? new CamLimitProbe(runText) : null;
}
