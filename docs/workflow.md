# Writing a workflow

A repository tells autopilot what to do in one file, `autopilot.yaml` at its root (`--workflow <file>` names another). `autopilot init` writes a starter with explicit defaults; `autopilot schema` lists every customizable key, default, and reload timing (`autopilot schema --json` emits JSON Schema Draft 2020-12, also shipped at `schema/autopilot.v1.schema.json` for editor autocomplete); `autopilot validate` checks yours and summarizes it (`--resolved` prints the merged effective YAML with every default filled in, `--json` prints structured JSON); `autopilot events` lists every event a handler can name with the fields it can read; `autopilot simulate` replays the repository's own journal through the workflow, running nothing, before you trust it.

The file is read again at the start of every iteration, so an edit takes effect on the next session with no restart. A file that no longer reads keeps the previous workflow and is journaled as `workflow_invalid`: a typo must not stop a loop that is working. Only `run_dir` is read once, because a running loop cannot move its journal.

Why these parts exist is in [rationale.md](rationale.md), with the measurements. In short: a session's standing text changed often and each change needed a deploy, so `rules:` is re-read every iteration. Most of what woke an orchestrator was a report, not a decision, so a report can be a command and a routine answer a rule. And a rule that answers by option was right only some of the time, so answering by rule is opt-in, per question, and anything a rule does not cover goes to the orchestrator.

## Keys

Every key but `version` is optional. An unknown key, a value of the wrong shape, or an event the loop never emits is an error that names its path.

### Schema version

`version` is the schema the file is written for, and it is required: put `version: 1` first. This autopilot reads version 1. A file with no `version` is refused (it could as easily be written for a later schema that omits the key), and so is a `version` that is not the integer 1. A file declaring a newer version is refused with an instruction to upgrade autopilot, never read on a guess.

The version changes only when a key is renamed or removed, or when what a key means changes. Adding an optional key does not change it, so a file written today keeps reading as new optional keys arrive. When a version 2 exists, this autopilot's release notes will say what moved, and `autopilot validate` prints the version a file declares: `ok (schema version 1)`.

```yaml
# yaml-language-server: $schema=./path/to/autopilot/schema/autopilot.v1.schema.json

# --- Core & Composition -------------------------------------------------------
version: 1
extends: ~/.config/autopilot/base.yaml   # optional base YAML file(s) merged underneath this file
prompt: prompt-execution.md      # instructions attached to each session's opening prompt (default: prompt-execution.md)
run_dir: .autopilot-run          # journal and agent transcripts (startup-only; default: .autopilot-run); add to .gitignore
env:                             # default env vars passed to every `on:`/`finish:`/`session:` hook (default: {})
  REVIEW_MODEL: fast

# --- Backlog ------------------------------------------------------------------
backlog:
  source: markdown               # markdown | command (default: markdown)
  file: docs/backlog.md          # markdown only (default: docs/backlog.md)
  marker: "← next"               # markdown only: table row starting with | carrying this text is next (default: "← next")
  # source: command              # instead: a command prints the next row's id
  # command: "ls todo | head -1" # command only: a shell text or an argument list
  # timeout_seconds: 30          # command only (default: 30)

# --- Harness & Execution Stages -----------------------------------------------
harness: claude                  # claude | devin | opencode | agy (default when unset: claude)
harnesses:
  claude: { model: sonnet, effort: high, command: claude-agent-acp, modes: { execute: bypassPermissions } }
plan:                            # every session starts in plan mode, and ends it as follows
  stages:
    plan: {}                     # the read-only stage; nothing to set
    execute: { after: plan, send: "/engineering-mode pick the skills that fit the plan, then carry it out" }
                                 # switches to harnesses.<name>.modes.execute, then sends this with the plan

# --- Standing Rules -----------------------------------------------------------
rules_files:                     # external markdown/text files re-read into `rules` each iteration (default: [])
  - docs/loop-rules.md
rules:                           # lines stated to every session after the prompt (default: [])
  - "..."

# --- Preflight & Host Safety --------------------------------------------------
preflight:
  host_check: true               # hold a new session while host load, memory stall, or disk is unsafe (default: true)
  max_load: null                 # 1-min load ceiling (default: null = CPU cores; 0 disables load check while keeping memory/disk checks)
  memory_stall_pct: 5            # kernel memory PSI some avg60 threshold in % (default: 5; 0 holds on any stall)
  min_free_gb: 1                 # minimum free GiB on run_dir and /tmp before starting a session (default: 1; 0 disables)
  min_available_gb: 1            # minimum available memory in GiB, Linux MemAvailable (default: 1; 0 disables); raise it to what one heavy job needs
  queue:                         # optional daemonless host-wide priority queue & session slot cap
    slots: 4                     # max concurrent autopilot sessions host-wide (default: 0 = off)
    priority: 50                 # lower number = higher priority (default: 50)
    max_wait_minutes: 45         # wait minutes before promoting overdue waiters in FIFO order (default: 45; 0 disables)
    dir: null                    # shared directory for slot/ticket files (default: $XDG_RUNTIME_DIR/autopilot-queue)
  wrappers:                      # a program that wraps a job that is queued or running (default: [])
    - program: jobq              # file name, run directly or as the script a shell runs
      ignore_args: [--status]    # first arguments that print and exit and queue nothing
      hint: "`jobq cancel {{dir}}-{{pid}}` ends it"   # optional; {{pid}} and {{dir}} are filled in
  leftover:                      # processes a finished session leaves; a new session waits, never kills (default: [])
    - match: '\b(vite|vitest)\b'
    - { match: '\bchrome\b', also_match: '--headless' }   # both must match
  reap_ignore:                   # shared host daemons exempted from end-of-session reaping (default: [])
    - { match: '\badb\b', also_match: 'fork-server' }

# --- Limits & Fallback --------------------------------------------------------
limits:
  probe: cam                     # none | cam (default: none)
  fallback:                      # choices a long limit rotates through, in priority order (default: none)
    min_wait_minutes: 10         # shorter waits sleep inside the session (default: 10)
    retry_after_minutes: 30      # base backoff when no reset time is given or switch is refused (default: 30)
    chain:                       # at least two distinct choices
      - { harness: claude }      # model and effort left out come from harnesses.<harness>
      - { harness: devin, model: swe-2-high }

# --- Pre-Finish Invariants ----------------------------------------------------
finish:
  max_retries: 2                 # max in-session reminder turns before finish_check_unresolved (default: 2)
  checks:                        # fast deterministic checks run before iteration_done (default: [])
    - name: doc-drift
      command: ["python3", "scripts/check-docs.py", "--rev", "{{head}}"]
      timeout_seconds: 30        # default: 30
      when_changed: ["^docs/"]   # optional path regexes against startHead..HEAD (default: [] = always)

# --- Session Guards -----------------------------------------------------------
session:
  guards:                        # crash-safe capture/restore/verify guards around sessions (default: [])
    - name: browser-cleanup
      restore: "playwright-cli close-all >/dev/null 2>&1 || true; rm -rf .playwright-cli"
      timeout_seconds: 15        # default: 15

# --- Orchestrator Wake & Event Handlers ---------------------------------------
answers:
  on_timeout: default            # default | wait: unanswered questions take Recommended/first after 60m, or wait; replies keep their default
wake: [+iteration_done]           # +event/-event adjusts defaults or extends base; bare list replaces them (`autopilot events`)
on: { ... }                      # handlers, below (default: {}; run/check timeout default: 60s)
```

### Discovering defaults & inspecting effective config

Every customizable option has one authoritative default in code (`src/workflow-defaults.ts`):

- **`autopilot schema`** prints every key grouped by section with its type, built-in default, and reload timing (`per-iteration` vs `startup-only`).
- **`autopilot schema --json`** emits the standard JSON Schema (Draft 2020-12), also checked in at `schema/autopilot.v1.schema.json`. Add `# yaml-language-server: $schema=...` at the top of `autopilot.yaml` for instant editor autocomplete, hover descriptions, default values, and typo checks.
- **`autopilot validate --resolved`** merges `extends:` and fills in every built-in default, printing the exact effective YAML the loop will execute (round-trippable). `--json` outputs the same resolved config plus provenance (`extends`, `rulesFiles`, `nextSession`) as JSON.

### Where the next row comes from

`backlog.source` says which of two sources is read, and exactly one is. A key that belongs to the other source is an error that names it, never an override that silently wins.

- **`markdown`** (the default): the first table row (a line starting with `|`) that carries `marker` in `file`. The id is the first column, backticks removed. Prose that mentions the marker is not a row. The marker follows the row's state, whichever it is, so a part-done item is still the one to continue.
- **`command`**: the first line the command prints, trimmed, is the id, and nothing printed means none is left. The command is a shell text (run under `sh -c`) or an argument list (run without a shell), in the repository, killed after `timeout_seconds`. The id must be one line of printable characters, at most 200: it goes into the journal, so what a command prints is not trusted.

Both obey the same rules, which are what keep the loop safe:

- **Read once.** The loop reads the source once per check and uses that answer: the row journaled on `iteration_started` is the row preflight saw, and a command that is slow, costly or not idempotent runs once, not twice.
- **Never an empty answer by accident.** A missing file, a failing or timed-out command and an invalid id are errors. They are never read as "no work left", which would end the loop quietly.
- **A failing source waits, it does not stop the loop.** The loop journals a `preflight_wait` saying the backlog could not be read and why, once per cause (again after ten minutes), rechecks every minute, and goes on when the source answers. Only `autopilot stop` or a source that says nothing is left ends it.
- **Exhaustion is visible.** When nothing is left the loop journals `backlog_exhausted` and exits 0; that event is in the default `wake` list, and `on: backlog_exhausted` can run a command. A markdown backlog whose marker was renamed also reads as exhausted, which is why the event is not silent.

The workflow file is executable configuration: a `command` here, like a `run` action, runs with your permissions every iteration. Run autopilot only on repositories whose `autopilot.yaml` you trust.

A wrapper rule exists because a session's job can outlive the session: a gate whose first steps are `tsc` and `eslint` has no name a `leftover` pattern could match, but the queue's wrapper around it stays alive until it ends. The rule checks the program being run, not the text of the command line, so `grep jobq notes.md` is not a wrapper, and a shell running the program's script is looked through (`bash /path/jobq gate.sh`). Nothing about any particular queue is built in: the program is named only in the workflow that uses it. A rule for a program that is not run directly or by `bash`, `sh`, `zsh` or `dash` (an interpreter such as `python3 taskq`) cannot see it; use a `leftover` pattern there.

**What a session leaves, the loop ends.** Every process a session starts carries `AUTOPILOT_SESSION=<run dir>#<id>` in its environment, the agent's children and any daemon they detach included. When the session ends the loop gives them 30 seconds to end on their own (a session-end hook that closes browsers finishes), then sends SIGTERM, then SIGKILL five seconds later, and journals `session_leftovers_stopped` with what it stopped. Shared host daemons (such as an `adb` server or Gradle daemon) can be spared via `preflight.reap_ignore` patterns or by starting them with `AUTOPILOT_KEEP_ALIVE=1` in their environment. A loop that starts on a run directory first stops whatever an earlier, killed loop's sessions left there (honoring `reap_ignore` and `AUTOPILOT_KEEP_ALIVE=1`). On `SIGTERM`/`SIGINT`/`SIGHUP`, the loop runs bounded graceful teardown (stopping the active session, reaping marked children, draining in-flight `on:` hooks) before releasing locks and exiting 0; a second signal exits immediately. Nothing is looked up by name or by working directory, and no tool is assumed: a job runner that copies the caller's environment into its own unit passes the mark on, and its job ends with the session too. The leftover and wrapper rules above still hold a new session back for processes the loop did not start. A wait on one cause that lasts 30 minutes journals `preflight_stuck`, once, which wakes an orchestrator. The same mark is read at the start and the end of every turn: `turn_processes` lists the session's processes alive when the turn ended, each with `startedThisTurn`, so a job the agent walked away from can be told from a helper that was already running. It is a record only; the loop does nothing with it.

Leftover detection reads `/proc`, so it sees nothing off Linux; the busy-host check reads the load from the OS against `preflight.max_load` (default: CPU core count; set a higher ceiling when heavy builds are isolated in a low-weight cgroup like `background.slice`, or `0` to disable only the load check while keeping memory/disk checks active), the memory stall from Linux's pressure file when the kernel has one, the available memory (`preflight.min_available_gb`) from Linux's `MemAvailable`, and usable free space on both `run_dir` and `/tmp` against `preflight.min_free_gb` (default 1 GiB; 0 disables), and a host it cannot read is not busy. When `preflight.queue.slots > 0` is configured, loops coordinate host-wide session concurrency through atomic `slot-<n>.json` and `ticket-<pid>.json` files (default `$XDG_RUNTIME_DIR/autopilot-queue`, scavenging crashed PIDs automatically): higher-priority repos (`priority`, lower = earlier) are admitted first, any waiter past `max_wait_minutes` (default 45) is promoted ahead of non-overdue waiters in FIFO order regardless of priority spacing so no repository can starve, and when 0 sessions hold a slot the load check does not starve the first waiter (memory stall and disk checks still apply). `preflight.queue` merges per-key across `extends:` bases so a shared base can declare `slots` and `max_wait_minutes` while each repository sets only `priority`. The memory stall is the kernel's `some avg60`, and it holds a session only above `preflight.memory_stall_pct` (default 5, % of the last minute): with swap full the kernel stalls tasks by fractions of a percent all the time, and in the journals measured here every memory wait began at 0.01-1.41%, so a limit of 0 held the loop on noise. `memory_stall_pct: 0` restores that. Neither can stop the loop.

### Composition (`extends:` and `rules_files:`)

- **`extends:`** accepts one file path or a list of paths (relative to the declaring file, or `~/` expanded to `$HOME`) merged underneath the repository's `autopilot.yaml`. Maps (`harnesses`, `env`, `limits`) merge per key with the child winning; `preflight` lists (`leftover`, `wrappers`, `reap_ignore`) and `rules` concatenate base-then-child; `wake:` composes `+event`/`-event` modifiers on top of the base list (or replaces it completely when given bare names, including `[]`, while refusing mixed bare and modifier entries); `on:` handlers place child handlers **before** base handlers per event so repo decision overrides win first-match while inherited side-effect hooks still fan out. Cycles and missing base files are refused on load.
- **Host policy:** `$XDG_CONFIG_HOME/autopilot/host.yaml` (default `~/.config/autopilot/host.yaml`), when it exists, is merged underneath every workflow on the host, below its `extends:` bases, and re-read each iteration. It takes `version`, `rules` and `preflight` only, for what holds for the host and not for one repository. A repository's own scalar (`preflight.min_available_gb`, say) wins, so the file sets defaults and does not enforce them; a rule the repository already states word for word is not repeated. `autopilot validate` lists the file first under `extends`. A file that does not read stops every loop on the host from starting, and a running loop keeps the workflow it last read.
- **`rules_files:`** accepts one or more paths whose contents are re-read at every iteration and prepended to `rules:`, keeping long standing-rule prose in readable diffable Markdown files instead of single-line YAML strings.

`limits.probe: cam` makes a Claude usage-limit wait end the first minute `cam status --json` shows the live account usable, instead of sleeping to the agent's reset time. It applies to Claude sessions only and, with it, a weekly limit is waited out instead of halting the loop. When `cam` is missing, fails or prints something the probe does not know, that wait runs to the reset time and the journal says why, once per wait, in a `limit_probe_unknown` event.

`limits.fallback` is the ordered list of choices the loop moves through when a session's usage-limit wait is not worth sleeping out. When a session hits a limit whose wait outruns `min_wait_minutes` — whatever kind the limit is, including the monthly cap that would otherwise halt the loop — its choice is marked limited until its reported reset time (`retry_after_minutes` from then when none is reported). Then one of two things happens:

- **Another chain element of the same harness is free:** the running session moves to it in place. Autopilot selects that model (and effort) through the agent's own config option, journals `rate_limited` and then `model_switched` (`why: limit`), and sends `continue`. The conversation and every background command carry on, and nothing sleeps. This is the case for a devin free model followed by a devin priced one.
- **Only another harness is free, or none is:** the iteration ends (`iteration_yielded`), and the next session runs the first element whose mark has expired. When every element is marked, the loop sleeps until the soonest expiry and tries it.

When a choice hits a limit that names no reset time again without completing a clean turn in between (for example an exhausted daily or weekly quota), its `retry_after_minutes` backs off exponentially (1×, 2×, 4×, 8×, capped at 16×) and resets to 1× after the first clean turn on that choice.

Both ways back to the preferred element are probes by trying it. Before every turn, a session running below the head of the chain checks whether a better element's mark has expired and goes back up (`model_switched`, `why: limit_lifted`); a still-limited element costs one rejected request and a re-mark. At every iteration boundary the same check picks the session's first element. The preferred element is therefore tried again as soon as its mark expires, never on a guess about when the provider will have capacity.

If the agent refuses a switch (a model it does not offer, an error reply), the previous model is put back, `model_switch_failed` is journaled and wakes an orchestrator, the refused element is not tried again for `retry_after_minutes`, and the iteration yields as if no element were free. A session that starts on an element the agent does not offer is handled the same way: the element is marked, the iteration yields before any token is spent, and the next session runs the next free element. A previous model that cannot be put back raises an error instead of leaving the session in a state nobody knows.

`rotation.json` in the run directory holds the marks; a file that cannot be read is journaled as `agent_choice_invalid` and nothing rotates, like a `choice.json` it cannot read. The chain's yield (`iteration_yielded` with `viaChain`) does not count toward the no-progress breaker, so a loop whose every model is limited waits for the first mark to expire however long that takes, and never ends because of it overnight. It cannot spin: a switch or yield only happens for a wait over `min_wait_minutes`, so every mark outlasts it, and once all elements are marked the loop sleeps until the soonest expires. A workflow handler's `yield:` moves to another agent without waiting, so it still counts, and two in a row still end the run; so does a row that stops producing commits.

Boundary rules keep it predictable. A rotation or switch only happens when the session's own choice is a chain member: a `--model` flag or `autopilot use` naming something outside the chain behaves exactly as if there were no fallback, so an operator override is never silently moved away. A switch never crosses a harness, because one agent process cannot become another, and it skips a chain element that names no model, because there is nothing to select. An element that names no effort leaves the effort as the agent holds it for the new model. A short wait is slept off instead (`min_wait_minutes`): journals from loops driving Devin measured free-model waits from seconds to over an hour — in one, 30 of 37 within ten minutes; in another, on `swe-2-high`, 17 of 19 between ten and sixty.

What the chain cannot know, it does not guess. Order it across real boundaries: two choices in one provider's shared rate-limit bucket gain nothing when it saturates (the Devin free models appeared to share one on the account measured here), while a free→priced or devin→claude chain adds capacity. A priced element draws on the plan's quota, and, where the account has on-demand credits or auto-reload on, on money after it; autopilot cannot read what a plan has left. With neither, the provider's quota error ("Your daily usage quota has been exhausted") is the stop, and the chain treats it as any limit. Switching models also changes the agent's prompt cache: on Devin, the first request on a model read the whole context uncached and the next read it cached, and returning to the earlier model hit its cache again (measured at 40k tokens of context). `autopilot status` and `autopilot validate` show the chain and what it picks for the next session; `examples/failover.yaml` and `examples/devin-chain.yaml` are the whole thing.

`wake` defaults to the decisions (`needs_answer`, `needs_reply`, `workflow_check_failed`) and the events that need a person (`loop_halted`, `iteration_stalled`, `iteration_halted`, `iteration_crashed`, `possibly_hung`, `hung_cancelled`, `needs_answer_overdue`, `exit_plan_*_missing`, `background_watch_error`, `backlog_exhausted`) and the alerts that only a person's edit can cure (`agent_choice_invalid`, `model_switch_failed`, `workflow_invalid`, `workflow_error`). It leaves out reports such as `iteration_done` and the alerts the loop already handled itself (`answer_defaulted`, `permission_requested`, `rate_limited`). Supply relative `+event` / `-event` modifiers (such as `wake: [+iteration_done]` or `wake: [-needs_answer_overdue]`) to adjust the defaults or an `extends:` base without hand-listing all 24 defaults; bare event lists replace the list completely (including `[]`), and mixing bare names with modifiers is refused. `autopilot watch|wait --types` shares the same validator and resolver and stays as a per-call override; `autopilot validate` and `autopilot validate --resolved` print the effective resolved list. `autopilot events` lists every event with its kind; each alert declares in the registry whether it wakes.

`answers.on_timeout` controls what happens when an unanswered `needs_answer` question reaches the 60-minute `defaultAfterMs` timeout (`default`, the built-in behavior, selects the `(Recommended)` option or else the first option and emits `answer_defaulted`; `wait` keeps waiting indefinitely until `autopilot answer` replies, still emitting `needs_answer_overdue` once at 10 minutes). `needs_reply` keeps its default timeout regardless of this setting, and the silence watcher stays paused while awaiting a question. `answers` merges per key across `extends:` and reloads at the start of every iteration.

## Harness, model, effort and command

The workflow says which harness (the agent program) drives sessions and what each one runs on:

```yaml
harness: claude                 # claude | devin | opencode | agy; default claude
harnesses:                      # each harness's own settings
  claude: { model: sonnet, effort: high, command: claude-agent-acp }
  devin:  { model: swe-2-high, command: devin }
  opencode: { model: opencode/deepseek-v4.1-flash-free, command: opencode }
  agy: { model: gemini-4-hydrogen, effort: high, command: agy }
```

`opencode` runs `opencode acp` (measured on 2.0.10), and its models are `provider/model` ids (`opencode/deepseek-v4.1-flash-free`; `opencode models` lists them). It differs from the other two in three ways, all measured. It has no plan-exit request: its read-only `plan` mode states the plan in its message and stops. So with `plan: { follow_up: ... }` set, the words of a plan turn that ended in `plan` mode are the plan, sent after the switch to `build` as for any other harness; without a follow-up the orchestrator is asked, as for any stop in plan mode. Its `question` tool is dismissed under ACP: opencode sends the client no request, with or without the elicitation capability, fails the call ("The user dismissed this question") and ends the turn `cancelled`, which would halt an iteration (measured on 2.0.10, 2026-11-30). So the loop starts opencode with `OPENCODE_CONFIG_CONTENT` denying `permission.question` (merged into the operator's own value when one is set), which takes the tool out of the session; no `opencode.json` is needed in the repository. Its question therefore goes through a tool the loop hosts: for each opencode session the loop starts a small MCP server on `127.0.0.1` (a random port and a per-session bearer token, stopped when the session ends) and passes it in `session/new`, which opencode accepts (`mcpCapabilities.http`). The session sees an `ask_orchestrator` tool and calls it where it would have asked the user. The call becomes the same `needs_answer` event a Claude or Devin question is, with the same answer rules and defaults, and the answer is the tool's result, so it also works in plan mode and needs no rule in `rules:`. And it has no background shells, so nothing waits on one. An opencode session killed in mid-turn stays marked as unfinished in opencode's own database, and the next `opencode serve --service` on the host runs every such session again, in whatever directory, with no loop driving it (measured on 2.4.3, 2026-12-29). A stopped loop therefore cancels the turn and waits up to 5 s for the answer before it stops the agent. A loop that is itself killed (`SIGKILL`, out of memory, power loss) cannot, so its session can still wake. Two limit texts are classified: its free-usage limit ("Rate limit exceeded", HTTP 429), as a limit with no reset time, and OpenCode Go's monthly cap ("monthly usage limit reached"), as a monthly limit, which a `limits.fallback` chain rotates past and which otherwise halts the loop; how a provider error reaches the prompt reply is not yet observed, and an out-of-credit failure is not read as a limit.

`agy` (the Antigravity CLI) runs `agy acp`, measured on 1.5.25 (1.4.5 has no ACP server; `agy update` installs one). Its model and effort are the session's `model` and `thought_level` options (`gemini-4-hydrogen`; `low`, `medium`, `high`, `xhigh`). Like opencode it has no plan-exit request, so a plan turn needs `plan: { follow_up: ... }` to be approved; unlike opencode its plan is not its message. In four of four measured plan turns it wrote the plan to a file marked `ArtifactMetadata.RequestFeedback` and ended the turn with a pointer to that file, so that file's content is the plan sent after the switch to `default`. No edit outside plan mode carried the mark. Its `ask_question` tool reaches the loop as a form (numbered options plus a free-text field per question), which becomes the same `needs_answer` event, and both an option and free text were acted on. A permission request offers `allow` and `deny`, and the loop allows once, as for every harness. It never ends its turn while a command it moved to the background runs: told to end the turn at once, it ended it only when the command exited, and reported the exit in that turn, so nothing waits on a shell after its turn. No limit error from it has been seen, so none is classified: an error keeps the loop's retry path, then halts with the message, until a real one is read from a journal. `agy usage --output-format json` reports the weekly quota left and its reset time.

`modes.execute` is the harness's own name for the mode an approved plan runs in (`bypassPermissions` for claude, `bypass` for devin, `build` for opencode, `default` for agy, which are the defaults when it is left out). The loop switches to it when it approves the plan, and then sends the execute stage's `send`, followed by the plan. `plan.stages` is the explicit form of `plan: { follow_up: ... }`, which still works and means the same `send`; giving both is an error. The stages' order is fixed and checked when the file is read: `execute` must say `after: plan`, a stage the engine does not run is refused, and `autopilot status` prints the resolved modes.

`command` is the executable (default: the harness's own, found on `PATH`). A model or effort left out is the harness's own default. They are per harness because a model one harness offers is not one another does: switching harness uses that harness's settings, and never carries a model across.

Each of the four resolves on its own, highest first:

| Source | How it is given | Lifetime |
| --- | --- | --- |
| `autopilot use <harness> [--model <id>] [--effort <value>]` | an operator, while the loop runs | until `autopilot use --reset` |
| flags of `autopilot run`: `--harness` (or `--agent`), `--model`, `--effort`, `--agent-command` | an operator, at start | `run` writes the first three into the same override, changing only the fields named and keeping the rest of what `use` set (so restarting with `--harness devin` keeps the model; naming a different harness drops the old model and effort), so they last until `use --reset`; `--agent-command` lasts for that process |
| the workflow's `harnesses.<harness>` and `harness` | the file, re-read every iteration | until edited |
| the harness's own default | | |

An override says only what it names: `--model haiku` changes the model and leaves the harness and effort to the workflow, and a later edit to the workflow's harness still takes effect. `autopilot use --reset` removes the override, so the workflow decides again. A model or effort the harness does not offer halts the iteration before any token is spent, listing what it offers; an element of `limits.fallback.chain` is skipped instead.

## Handlers

```yaml
on:
  <event>:
    - name: optional-name          # shown in the journal; default <event>#<position>
      when: { <field>: <test>, ... }   # all must hold; omitted means always
      why: text recorded with an answer or reply this handler gives
      do:                              # an answer or reply is written first, then the rest in order;
                                       # a failed action is journaled and the next still runs
        - <action>
```

For an event, decision handlers (`answer`, `reply`, `yield`) use **first-match** (at most one handler answers an ask or yields; a `needs_answer` handler whose rule finds no option falls through to the next handler), while side-effect handlers (`run`, `check`, `use`, `stop`) **fan out** so all matching handlers run in order (letting shared `extends:` hooks compose with repo-specific hooks).

### `when`

A field is any field `autopilot events` lists for that event, plus `type` and `at`. A path is dotted and runs through lists: `questions.header` is the header of every question the event carries, and the test passes if any does. Boolean combinators `not: { ... }` (negates a condition object) and `any: [ { ... }, ... ]` (passes if any branch holds) can be nested arbitrarily and still validate every field name statically.

| Form | Meaning |
| --- | --- |
| `why: no_commit` | equals |
| `lastMessage: { matches: "[Ww]ait" }` | JavaScript regular expression, anywhere in the text (a list or mapping is tested as its JSON) |
| `why: { in: [no_commit, dirty_tree] }` | one of |
| `waitedMs: { gte: 600000 }`, `{ lte: n }` | number comparison |
| `reason: { contains: "limit" }` | substring |
| `wakeAt: { exists: true }` | present and not null (`false`: absent) |
| `not: { head: "0000000" }` | logical negation of all conditions inside |
| `any: [{ why: no_commit }, { why: dirty_tree }]` | logical OR across condition branches |

### Actions

| Action | On | Does |
| --- | --- | --- |
| `answer: recommended` | `needs_answer` | answers each question with its option marked `(Recommended)`; a question with no marked option is left to the orchestrator |
| `answer: first` | `needs_answer` | answers each question with its first option |
| `answer: { choose: "^arm64" }` | `needs_answer` | answers each question with the first option whose label matches |
| `reply: "text {{why}}"` | `needs_reply` | sends the text as the reply |
| `run: ["cmd", "arg {{field}}"]` | any | runs the command without a shell; `{{field}}` (and `{{outputs.<key>}}` from earlier actions) is filled |
| `run: "shell text"` | any | runs under `sh -c`; no `{{field}}` allowed, see below |
| `run: { command: [...], timeout_seconds: 5, cwd: "scripts", env: { K: "V" }, retry: { attempts: 3, delay_seconds: 5 } }` | any | object form with optional timeout (default 60), working directory, per-action env overrides, and retry policy |
| `check: { command: [...], timeout_seconds: 1800, cwd, env, retry }` | any | runs a command as `run` does (any of its three forms), read like grep's exit: 0 passes, 1 means findings, journaled as `workflow_check_failed` with the end of what it printed (2,000 characters) to wake the orchestrator; any other exit, a missing program or the timeout is a `workflow_error` |
| `use: { harness: devin, model: ..., effort: ... }` | any | the next session runs on that harness (what `autopilot use` does); a model or effort left out comes from the workflow's `harnesses` |
| `stop: true` | any | finish after the current iteration and exit (what `autopilot stop` does) |
| `yield: "reason {{wakeAt}}"` | `rate_limited` | end the iteration now instead of waiting out the limit; its work stays in the tree, and the next session starts on the agent `use` chose |

A command runs in the repository (or `cwd`, resolved relative to the repository) with top-level `env:` merged under per-action `env:`, the event as JSON on stdin and in `AUTOPILOT_EVENT`, plus `AUTOPILOT_EVENT_TYPE`, `AUTOPILOT_REPO`, `AUTOPILOT_RUN_DIR`, `AUTOPILOT_SCRATCH`, `AUTOPILOT_ROW`, `AUTOPILOT_ITERATION`, `AUTOPILOT_START_HEAD`, `AUTOPILOT_HEAD`, and per-step file-command paths `AUTOPILOT_ENV` and `AUTOPILOT_OUTPUT` (supporting `KEY=VALUE` and `KEY<<DELIM` heredocs to pass env vars and `{{outputs.<key>}}` safely between sequential `do:` actions, blocking `NODE_OPTIONS`/`LD_PRELOAD`/`LD_LIBRARY_PATH`/`DYLD_INSERT_LIBRARIES`). It never blocks the loop, caps captured output in memory, unblocks cleanly if a background descendant keeps stdout/stderr open after exit, and escalates `SIGTERM` → grace → `SIGKILL` to its whole process group on timeout. A shell text takes no `{{field}}` because fields such as `lastMessage` and `command` are written by the agent: filling them into a shell would run what the agent wrote. Use the argument-list form, or read `AUTOPILOT_EVENT`.

A check's findings go to the orchestrator, never to the agent: a model reviewer's findings include ones that are wrong or already settled, and a reply sent unread could start hours of work on them (docs/rationale.md). The orchestrator judges each and turns only what it reproduced into work. A check that has more to say than a summary writes a report under `$AUTOPILOT_RUN_DIR` and prints its path last.

An answer or reply goes through the same answer files `autopilot answer` writes, so the loop cannot tell a handler from an orchestrator. The event is journaled with `handledBy: <name>`, and `watch` skips it.

### Examples

A reply an orchestrator gave by hand again and again:

```yaml
on:
  needs_reply:
    - name: dont-end-the-turn-to-wait
      when: { why: no_commit, lastMessage: { matches: "[Ww]ait" } }
      why: the wait rule
      do:
        - reply: "Continue the task. Do not end your turn to wait: start the job as a background command and carry on from its result."
```

A report as a command, and a person paged when the loop halts:

```yaml
on:
  iteration_done:
    - do: { run: ["./scripts/notify.sh", "committed {{head}}"] }
  loop_halted:
    - do: { run: ./scripts/page-me.sh }     # reads AUTOPILOT_EVENT
```

Fail over to another harness when Claude is limited, the switch that was otherwise made by hand after repeated five-hour limits:

```yaml
on:
  rate_limited:
    - name: fail-over-to-devin
      do:
        - use: { harness: devin }
        - yield: "claude is limited until {{wakeAt}}; the next session runs on devin"
```

A `yield` ends the iteration without a commit, so it counts toward the loop's no-progress breaker (two in a row halt the loop): do not yield when both agents are limited.

For a fixed set of choices to rotate through — with probe-back to the preferred one and coverage of the halt-path limits a `rate_limited` handler never sees — `limits.fallback` above is the built-in form of this, and needs no handler.

## Pre-finish checks (`finish:`)

Fast, deterministic invariants evaluated after the agent commits with a clean tree and before `iteration_done` fires, while the live session still has its full context:

```yaml
finish:
  max_retries: 2               # optional, default 2 reminder turns per iteration
  checks:
    - name: doc-drift
      command: ["/usr/bin/python3", "-I", ".agents/skills/find-doc-drift/scripts/find_doc_drift.py", ".", "--rev", "{{head}}", "--min-severity", "error", "--summary"]
      timeout_seconds: 30      # optional, default 30
      when_changed:            # optional regex list against `git diff --name-only <startHead>..HEAD`
        - "^docs/"
```

Exit `0` passes. Exit `1` sends the trimmed stdout tail back to the same session (`finish_check_failed`) so the agent can fix and commit before finishing; if failures remain after `max_retries`, the loop emits `finish_check_unresolved` (waking the orchestrator) and finishes rather than looping forever. Any other exit or timeout emits `finish_check_error` without crashing the loop. Array elements may use `{{head}}`, `{{start_head}}`, `{{row}}`, `{{repo}}`, and `{{run_dir}}`; every command also receives `AUTOPILOT_START_HEAD`, `AUTOPILOT_HEAD`, `AUTOPILOT_ROW`, `AUTOPILOT_JOURNAL`, `AUTOPILOT_REPO`, and `AUTOPILOT_RUN_DIR`. `finish.checks` concatenates across `extends:` bases.

## Session guards (`session:`)

Crash-safe baseline capture, restoration, and drift verification around every session (run in `finally` after session reaping — even on crashes, halts, limit yields, or `SIGTERM` — and recovered at loop startup if a prior loop died via `SIGKILL`):

```yaml
session:
  guards:
    - name: browser-cleanup
      restore: "playwright-cli close-all >/dev/null 2>&1 || true; rm -rf .playwright-cli"
      timeout_seconds: 15
    - name: device-settings
      capture: "./scripts/read-device-settings.sh"
      restore: "./scripts/restore-device-settings.sh"   # reads AUTOPILOT_GUARD_BASELINE
      verify: "./scripts/verify-device-settings.sh"     # exit 1 emits session_guard_drifted
```

Each guard must declare at least `restore` or `verify`. Captured baselines are persisted to `<run_dir>/session-guards.json` before `session_started` and removed after teardown. `session.guards` concatenates across `extends:` bases.

Every session also receives an on-disk ephemeral scratch directory `<run_dir>/scratch` exported as `AUTOPILOT_SCRATCH` (to both the agent and `on:`/`finish:`/`session:` hooks; `TMPDIR` is left untouched so deep paths never break Linux's 108-byte Unix socket `sun_path` limit). Autopilot wipes and recreates `<run_dir>/scratch` at the start of each new session, leaving the most recent session's captures readable until the next session begins while preventing cross-iteration disk bloat. Finished transcripts (`acp-*.jsonl`) beyond the newest 10 or at least 10 MiB in size are losslessly gzipped at session end (`autopilot tail` and `autopilot report` read `.jsonl.gz` natively).

## Trying a workflow on history first

```sh
autopilot simulate --repo path/to/your-repo
```

prints how many events the journal holds, how many are in the wake list, how many of those the workflow's handlers would have answered, and for each handler how many events it matched, how many answers it gave, and for the questions it answers, how many equal the answer that was actually given. It runs no action.

## For an orchestrating agent

An orchestrator session needs only the CLI:

```sh
autopilot guide --repo <repo>        # start here: this repository's brief, the commands and the events, generated
autopilot watch --repo <repo>        # one JSON line per event that needs you; use it as the Monitor command
autopilot wait --repo <repo>         # the next such event, then return (exit 124 after --timeout s, default 270): one call per wake-up, for an agent with no Monitor
autopilot pending --repo <repo>      # the same, as the questions still unanswered, with their full events
autopilot answer <id> --why "..." "<label>"   # per question
autopilot reply <id> --why "..." "<text>"
autopilot order --repo <repo> [--for <row>] [--after <row>] "<text>"   # work given to matching sessions until done; `order close <n> --why "..."` closes it by hand
autopilot orders --repo <repo>       # the open orders, then the closed ones with who closed them and on what evidence
autopilot status --repo <repo>       # what runs, what waits, what finished
```

An order is work done once: fix this defect first, record that measurement, name those files. `rules:` is for what holds in every session. Passing `--for <row>` delivers the order only to sessions working on that backlog row; `--after <row>` holds it back until that row is no longer the active one, keeping deferred future-row work out of the active session's prompt. Each session's prompt ends with the open orders that apply to its row and how to close one: the commit that completes an order ends its message with the trailer `Order-Done: <n>`. An order opened while a session runs reaches that session in the next prompt the loop sends it (a plan approval, a reply, an answer, the resume after background work), once, journaled as `orders_given`; a turn already running is never interrupted, so an order opened during a session's last turn waits for the next session. After every iteration the loop has git (`git interpret-trailers --parse`) read each paragraph of the iteration's commit messages after the subject, takes the `Order-Done` trailers of every paragraph that is a trailer block (`%(trailers)` reads only the last, and a harness such as Devin appends its own paragraphs after the worker's message), closes those orders and journals `order_closed` with the commit, so the next session no longer gets them. An order the worker cannot complete stays open, and it says why in its last message. Orders live under `<run_dir>/orders/`, one file each and one per close, each written whole before it appears, so `autopilot order` and the loop never overwrite each other and never read one half written. A trailer naming an order that was never opened closes nothing and is journaled as `order_trailer_unknown`. Orders the loop cannot read never stop it: it journals `orders_unreadable`, which wakes the orchestrator, and the session runs without them.
