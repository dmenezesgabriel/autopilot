import { EVENTS, type EventName } from "./event-registry.ts";

/** What the brief says of one repository: all read from the installed build and the repository's own files. */
export type GuideFacts = {
  repoRoot: string;
  version: string;
  runDir: string;
  /** False only when git is known not to ignore the run directory. */
  runDirIgnored: boolean;
  backlog: string;
  /** The `next session: ...` lines `validate` and `status` print. */
  nextSession: string[];
  /** The workflow's wake list: the events that need an orchestrator. */
  wake: readonly EventName[];
  packagedDoc: string;
};

const POLLING_COST =
  "A model that re-read the journal every second sent 610 requests in 9 minutes and tripped the shared free-model limit, which stopped the worker too (hits came at 651 to 929 requests an hour; the highest hour without one was 494).";

/**
 * The orchestrator's brief for one repository: who does what, the commands with the repository's path
 * filled in, what each event that wakes the orchestrator needs, and the rules. Generated, so it matches
 * the installed build, and a new session finds it with `autopilot guide` instead of being told a path.
 *
 * @example
 * describeGuide(facts); // "autopilot guide: how to orchestrate this loop (autopilot 0.1.0)\n..."
 */
export function describeGuide(facts: GuideFacts): string {
  return [
    `autopilot guide: how to orchestrate this loop (autopilot ${facts.version})`,
    ...notIgnoredWarning(facts),
    "",
    ...section("YOU ARE THE ORCHESTRATOR", [
      "The loop is a process that opens one worker session per backlog row. The worker is the coding agent: it",
      "works the row and commits. You answer what only judgement can answer. You never touch the worker's tree.",
    ]),
    ...section("THIS LOOP", thisLoop(facts)),
    ...section("YOUR WORK, STEP BY STEP (one model request per step)", steps(facts.repoRoot)),
    ...section("EVENTS THAT WAKE YOU (this workflow's wake list)", events(facts.wake)),
    ...section("RULES", rules(facts)),
    ...section("MORE", [
      `Rationale, measurements and the facts the loop relies on: ${facts.packagedDoc}`,
      "Every command takes --repo <dir>; leave it out when your shell is in the repository.",
    ]),
  ].join("\n").trimEnd();
}

function section(title: string, lines: string[]): string[] {
  return [title, ...lines.map((line) => (line === "" ? "" : `  ${line}`)), ""];
}

function notIgnoredWarning(facts: GuideFacts): string[] {
  if (facts.runDirIgnored) return [];
  return [`warning: run dir ${facts.runDir} is not ignored by git, so the journal and any notes kept there dirty the worker's tree; add it to .gitignore first`];
}

function thisLoop(facts: GuideFacts): string[] {
  const ignored = facts.runDirIgnored ? "ignored by git" : "NOT ignored by git";
  return [
    `repo:     ${facts.repoRoot}`,
    `run dir:  ${facts.runDir} (${ignored})`,
    `backlog:  ${facts.backlog}`,
    ...facts.nextSession,
  ];
}

function steps(repo: string): string[] {
  return [
    "1. When you start or resume, once:",
    `     autopilot status --repo ${repo}     what runs, what waits, what finished`,
    `     autopilot pending --repo ${repo}    the questions and replies still waiting, as JSON`,
    "2. Wait for the next event that needs you:",
    `     autopilot wait --repo ${repo}`,
    "   Exit 0: stdout is one JSON event; go to step 3. Exit 124 with no stdout: 270 s passed and nothing needs",
    "   you; call it again at once and say nothing. Consecutive calls lose no event.",
    "   The first wait after step 1 adds --from-now: status and pending gave the state, and a cursor an earlier",
    "   session left would replay old events.",
    `   An agent that can run a background command runs \`autopilot wait --repo ${repo} --timeout 7000\` that way,`,
    "   so it is woken once per event, or after about two hours with none, and never in between. A Monitor on",
    `   \`autopilot watch --repo ${repo}\` expires every 30 minutes and wakes you each time, mostly to find nothing.`,
    "   Both take --types +iteration_done (or -event) to add to or trim the workflow's wake list without dropping",
    "   default escalations, or --types a,b to replace it.",
    "3. Act on the event as the list below says, then go back to step 2.",
    "",
    "Also, when needed:",
    `     autopilot answer <id> --repo ${repo} --why "<evidence>" "<label>"   one label per question`,
    `     autopilot reply <id> --repo ${repo} --why "<reason>" "<text>"`,
    `     autopilot order --repo ${repo} [--for <row>] [--after <row>] "<text>"   work given to matching sessions until a commit's \`Order-Done: <n>\` closes it;`,
    "       use it for follow-ups and queued fixes (never interrupts an active turn); `autopilot orders` lists them",
    `     autopilot tail --repo ${repo} [--turns n] [--tools n]   readable recent turns and tool calls from the newest transcript (use once on demand; never poll it)`,
    `     autopilot pause --repo ${repo} --why "<reason>"   hold before the next iteration and freeze ask timeouts while waiting on a user, device, or safe tree edit;`,
    `       \`autopilot resume --repo ${repo}\` clears it (prefer pause over telling the worker to "hold" in a reply)`,
    `     autopilot steer --repo ${repo} --why "<reason>" "<text>"   urgent mid-turn redirect: cancels the running turn, keeps the session alive, and sends "<text>" next;`,
    "       use only to stop wrong work right now (otherwise use `order`, or `reply` when the worker already stopped);",
    "       during awaiting_work it ends the wait within a minute and the loop stops waiting on those shells (a lost exit's way out)",
    `     autopilot stop --repo ${repo}      the loop exits after the current iteration; never kill it`,
    `     autopilot use <harness> [--model <id>] [--effort <value>]   the next session's agent; \`use --reset\` undoes`,
    `     autopilot decisions --repo ${repo} [--query "<terms>"] [--row <id>]   search past operator answers, replies, and --why rationales before re-deciding`,
    `     autopilot report --repo ${repo} [--since 48h|7d] [--by model|row]   scored run health, per-model/row breakdown, and drift alerts`,
    `     autopilot doctor --repo ${repo}    preflight diagnostics (workflow, git, harness, disk + /tmp, gitignore, backlog, lock)`,
    `     autopilot worktrees --repo ${repo}   the linked worktrees: which are finished, what each frees, why the rest are kept; run it when a helper`,
    "       in its own worktree has ended, or when status or a preflight wait says the disk is low",
    `     autopilot worktrees remove <name>... --repo ${repo}   removes them and keeps their branches; it refuses what would lose work, so read the`,
    "       reason, and only then accept it with --unmerged (commits stay on the branch) or --discard <ignored path>",
    `     autopilot ps [--all] [--json]      live view of all active workers on this host (dir, model, effort, context, current tool)`,
  ];
}

/** The decisions first, since they are most of an orchestrator's work, then the escalations in registry order. */
function events(wake: readonly EventName[]): string[] {
  const decisions = wake.filter((name) => EVENTS[name].kind === "decision");
  const rest = wake.filter((name) => EVENTS[name].kind !== "decision");
  return [...decisions, ...rest].flatMap((name) => {
    const spec = EVENTS[name] as { means: string; act?: string };
    return [`${name}: ${spec.means}.`, ...(spec.act === undefined ? [] : [`    do: ${spec.act}`])];
  });
}

function rules(facts: GuideFacts): string[] {
  return [
    `Never poll: no re-reading events.jsonl, calling \`autopilot tail\` in a loop, or sleep loops; wait with \`autopilot wait\`. ${POLLING_COST}`,
    "Never write into the repository tree. The worker commits there and treats a stray file as earlier work.",
    `Keep your notes in ${facts.runDir}/orchestrator-notes.md: that directory is the loop's own and not part of the tree.`,
    "Never kill a process you did not start, and never edit a file in the run directory by hand: the journal is the only state.",
    "Never delete a worktree by hand or with --force: `git worktree remove` deletes ignored files without a word. Protect one you mean to keep with `git worktree lock`.",
    "Answer with --why: it is journaled, and the next orchestrator session reads it. The worker never sees it: it gets only the label or text, so a rejection or a correction names its defects in the answer itself (\"Reject: the radar clips at 375px\").",
    "A fresh orchestrator session needs only this guide, then status and pending. Start one every few iterations.",
  ];
}
