import { WORKFLOW_DEFAULTS } from "./workflow-defaults.ts";

const D = WORKFLOW_DEFAULTS;

/**
 * What `autopilot init` writes: every customizable section in semantic order with built-in defaults
 * stated explicitly, and opt-in features shown as clean comments ready to uncomment.
 */
export const STARTER_WORKFLOW = `# autopilot.yaml: declarative configuration for how autopilot drives this repository.
# Every key except \`run_dir\` reloads at the start of each iteration (no loop restart needed).
#
# Discover & verify:
#   autopilot schema                 list every key, type, default, and reload timing
#   autopilot schema --json          emit JSON Schema (Draft 2020-12) for editor autocomplete
#   autopilot validate --resolved    print your effective config with extends merged and defaults explicit
#   autopilot events                 list every event and field available to wake: and on:
#   autopilot simulate               replay the journal through this file without running actions
#   autopilot guide                  orchestrator brief for this repository
#
# Editor autocomplete (yaml-language-server):
#   # yaml-language-server: $schema=./path/to/autopilot/schema/autopilot.v1.schema.json

# --- Core & Composition -------------------------------------------------------
version: ${D.schemaVersion}                         # required schema version
# extends:                         # optional base YAML file(s) merged underneath this file (~ or relative)
#   - ~/.config/autopilot/base.yaml
prompt: ${D.prompt}        # instructions attached to every session's opening turn
run_dir: ${D.runDir}            # journal, transcripts, orders (startup-only); git must ignore it
env: {}                            # default env vars passed to every on:/finish:/session: hook
#  REVIEW_MODEL: fast

# --- Backlog ------------------------------------------------------------------
backlog:
  source: ${D.backlog.source}                 # markdown | command: where the next work row comes from
  file: ${D.backlog.file}            # markdown only: table file scanned for backlog.marker
  marker: ${JSON.stringify(D.backlog.marker)}                 # markdown only: table row carrying this text is next
  # source: command                # command only: first stdout line is the next row id
  # command: "ls todo | head -1"
  # timeout_seconds: ${D.backlog.commandTimeoutSeconds}

# --- Harness & Execution Stages -----------------------------------------------
# harness: ${D.harness}                  # claude | devin | opencode | agy (default when unset: ${D.harness})
# harnesses:                       # per-harness defaults; CLI flags and \`autopilot use\` override one field at a time
#   claude:   { model: sonnet, effort: high, command: claude-agent-acp, modes: { execute: bypassPermissions } }
#   devin:    { model: swe-2-high, command: devin, modes: { execute: bypass } }
#   opencode: { model: opencode/deepseek-v4.1-flash-free, command: opencode, modes: { execute: build } }
#   agy:      { model: gemini-4-hydrogen, effort: high, command: agy, modes: { execute: default } }

# Every session starts in read-only plan mode. When approved, it switches to harnesses.<name>.modes.execute
# and receives \`execute.send\` together with the plan.
# plan:
#   stages:
#     plan: {}
#     execute:
#       after: plan
#       send: "/engineering-mode choose the most suitable skills for this plan, then carry it out"

# --- Standing Rules -----------------------------------------------------------
rules_files: []                    # external markdown/text files re-read every iteration and prepended to rules
#  - docs/loop-rules.md
rules: []                          # standing rule lines stated to every session after the prompt file
#  - "Never end your turn to wait for the host; start the job as a background command."

# --- Preflight & Host Safety --------------------------------------------------
preflight:
  host_check: ${D.preflight.hostCheck}                 # hold a new session while host load, memory stall, or disk is unsafe
  max_load: ${D.preflight.maxLoad}                   # 1-min load ceiling (null: CPU cores; 0: disable load check while keeping memory/disk checks)
  memory_stall_pct: ${D.preflight.memoryStallPct}              # hold while kernel memory PSI some avg60 exceeds this % (0: any stall)
  min_free_gb: ${D.preflight.minFreeGb}                   # minimum free GiB on run_dir volume and /tmp (0: off)
  min_available_gb: ${D.preflight.minAvailableGb}              # minimum available memory in GiB, Linux MemAvailable (0: off)
  # queue:                         # optional daemonless host-wide priority queue & slot cap across loops
  #   slots: 4                     # max concurrent autopilot sessions host-wide (0: off)
  #   priority: ${D.preflight.queue.priority}                 # lower number = higher priority (e.g. 1 ahead of 2)
  #   max_wait_minutes: ${D.preflight.queue.maxWaitMinutes}         # wait minutes before promoting overdue waiters in FIFO order (0: off)
  wrappers: []                     # external job-queue wrapper programs a new session waits for
  #  - program: my-job-queue       # executable basename (direct or run via a shell)
  #    ignore_args: [--status]     # leading arguments that inspect and exit without queuing work
  #    hint: "my-job-queue cancel {{pid}} ends it"
  leftover: []                     # processes left in the repo that a new session waits to exit
  #  - match: '\\b(vite|vitest)\\b'
  #  - { match: '\\bchrome\\b', also_match: '--headless' }
  reap_ignore: []                  # shared host daemons exempted from end-of-session reaping
  #  - { match: '\\badb\\b', also_match: 'fork-server' }

# --- Limits & Fallback --------------------------------------------------------
limits:
  probe: ${D.limits.probe}                      # none | cam: end a Claude limit wait as soon as an account is usable
  # fallback:                      # rotate through choices on waits longer than min_wait_minutes
  #   min_wait_minutes: ${D.limits.fallback.minWaitMinutes}         # shorter waits sleep on the current choice
  #   retry_after_minutes: ${D.limits.fallback.retryAfterMinutes}      # base backoff when no reset time is given or switch is refused
  #   chain:                       # at least two distinct choices, in priority order
  #     - { harness: opencode, model: opencode/deepseek-v4.1-flash-free, effort: high }
  #     - { harness: devin, model: swe-2-high }

# --- Pre-Finish Invariants ----------------------------------------------------
# Fast deterministic checks run after a clean commit and before iteration_done while the session can still fix them.
finish:
  max_retries: ${D.finish.maxRetries}                   # max in-session reminder turns before emitting finish_check_unresolved
  checks: []                       # exit 0 passes; exit 1 sends findings back to the worker
  #  - name: doc-drift
  #    command: ["python3", "scripts/check-docs.py", "--rev", "{{head}}"]
  #    timeout_seconds: ${D.finish.timeoutSeconds}
  #    when_changed: ["^docs/"]

# --- Session Guards -----------------------------------------------------------
# Crash-safe host/device baseline capture, restore, and drift verification around every session.
session:
  guards: []                       # each guard declares at least restore or verify (default timeout ${D.session.guardTimeoutSeconds}s)
  #  - name: browser-cleanup
  #    restore: "playwright-cli close-all >/dev/null 2>&1 || true; rm -rf .playwright-cli"
  #    timeout_seconds: ${D.session.guardTimeoutSeconds}

# --- Orchestrator Wake & Event Handlers ---------------------------------------
answers:
  on_timeout: ${D.answers.onTimeout}              # default | wait: unanswered questions take Recommended/first after 60m, or wait; replies keep their default

# wake:                            # events that wake \`autopilot watch\`/\`wait\`: +event/-event adjusts defaults or extends base; bare names replace them
#   - +iteration_done

# Event handlers. Decision actions (answer, reply, yield) are first-match; side effects (run, check, use, stop) fan out.
# Conditions support field matchers plus \`not:\` and \`any:\`. Run/check default timeout: ${D.handlers.runTimeoutSeconds}s (retry: ${D.handlers.retryAttempts} attempt, ${D.handlers.retryDelaySeconds}s delay).
on: {}
#  needs_reply:
#    - name: dont-wait
#      when: { why: no_commit, lastMessage: { matches: "[Ww]ait" } }
#      do:
#        - reply: "Continue the task. Do not end your turn to wait; run the wait as a background command."
#  needs_answer:
#    - name: take-the-recommended
#      when: { questions.header: { matches: "^Device$" } }
#      do: { answer: recommended }
#  iteration_done:
#    - do: { run: ["./scripts/notify.sh", "committed {{head}}"] }
#  loop_halted:
#    - do: { run: ./scripts/page-me.sh }        # event is in AUTOPILOT_EVENT and on stdin as JSON
#  rate_limited:
#    - name: fail-over
#      when: { wakeAt: { exists: true } }
#      do:
#        - use: { harness: devin }
#        - yield: "claude is limited; the next session runs on devin"
`;
