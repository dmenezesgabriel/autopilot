# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

No tagged release has been published yet. The current `package.json` version is `0.1.0`.

### Added

- CLI driving ACP coding agents (`claude`, `devin`, `opencode`, `agy`) through a repository's backlog with an append-only `events.jsonl` journal as its state.
- Workflow configuration (`autopilot.yaml`) with `extends:`, JSON Schema validation (`schema/autopilot.v1.schema.json`), `autopilot schema`, `autopilot validate --resolved`, `autopilot init`, `autopilot doctor`, `autopilot events`, and `autopilot simulate`.
- An optional host policy, `~/.config/autopilot/host.yaml` (`rules` and `preflight`), merged underneath every workflow on the host.
- Declarative `on:` handlers, `finish.checks`, crash-safe `session.guards`, and optional `answers.on_timeout: wait` wait policy.
- Host preflight admission checks (`preflight.max_load`, `memory_stall_pct`, `min_free_gb`, `min_available_gb`, and daemonless `preflight.queue`), wrapper/leftover detection, and session-owned `AUTOPILOT_SCRATCH` with compressed transcripts.
- Orchestrator commands: `status`, `pending`, `watch`, `wait`, `answer`, `reply`, `order`, `orders`, `decisions`, `tail`, `pause`, `resume`, `steer`, `use`, `stop`, `guide`, `service print|install`.
- `autopilot worktrees` lists linked worktrees with what each frees and why it is kept, and `worktrees remove` deletes finished ones without losing work; `status`, `doctor` and a low-disk preflight wait point to it.
- Fleet visibility in `autopilot ps` including active workers, today's iteration commits, and next open backlog rows.
- `autopilot report` with incremental transcript caching, commit counts read from one git process, per-model/row scorecards, rolling drift alerts, and limit-switch accounting separate from limit waits.
- Public-repository community documentation: `LICENSE`, `NOTICE`, `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, and `CHANGELOG.md`.
- GitHub repository templates and workflows: issue and PR templates, CI (Node 22/24 and Python evidence tests), Dependabot, CodeQL, OpenSSF Scorecard, and a tag-triggered GitHub Release workflow with build provenance attestation.
