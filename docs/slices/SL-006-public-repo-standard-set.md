# SL-006 — Public repository standard set

Milestone: Before the repository is published · State: built · Depends on: — · Closes: —

> Ephemeral build evidence. Delete this file when the slice ships; promote durable decisions to a MADR ADR or standalone code comment first.
> Write to be grepped: no hard-wrapped paragraphs, one fact per table row, file paths verified on disk (`test -e`), and tag every closed gap with its `GAP-NNN`.

## Outcome

Contributors, users, and automated scanners get a complete public-repository standard set: community docs, changelog, issue and PR templates, CI on every push, Dependabot updates, CodeQL scanning, OpenSSF Scorecard, and a tag-triggered GitHub Release workflow with build provenance attestation.

## Demo

1. Local cold check: parse every YAML file under `.github/` with the repository's `yaml` package, confirm every third-party `uses:` is pinned to a 40-char commit SHA with a version comment, confirm every workflow declares explicit `permissions:`, and confirm `release.yml` validates the tag against `package.json`.
2. Repository gates: run `npm run typecheck`, `npm test` (including `src/no-private-material.test.ts`), `npm run build`, and `ekit drift . --min-severity error --git-staged` (through the host's job queue when configured); all exit `0`.
3. Remote exit gate (after pushing `main` and a `v*` tag to the public GitHub repository): CI passes on Node 22 and 24 plus Python evidence tests, CodeQL and OpenSSF Scorecard publish SARIF results, Dependabot checks `npm` and `github-actions`, and `gh attestation verify` validates the release tarball provenance.

## Who else implements this

This slice covers GitHub repository packaging and supply-chain defaults rather than a loop feature in `docs/research/feature-census.md`.

| Repo | Has it | Entry points | Approach in one line |
| --- | --- | --- | --- |
| `autopilot` (this repo) | PARTIAL | `LICENSE`, `NOTICE`, `SECURITY.md` | Legal and security baseline present; community docs, templates, and workflows absent |

## Implementation inventory

| Concern | Files |
| --- | --- |
| Legal and security baseline | `LICENSE`, `NOTICE`, `SECURITY.md` |
| Package metadata and npm hardening | `package.json`, `.npmrc`, `tsconfig.json`, `tsconfig.build.json` |
| Existing gates | `docs/architecture.md`, `src/no-private-material.test.ts`, `scripts/evidence/test_evidence.py` |

## Trade-offs and what we adopt

| Axis | Options | Trade-off | Our choice, and why |
| --- | --- | --- | --- |
| Action pinning | Floating major tags vs 40-char SHA + version comment | SHA pins require updates (handled by Dependabot) but satisfy OpenSSF Scorecard and prevent silent tag retargeting | 40-char commit SHAs resolved live via `gh api`, updated weekly by Dependabot |
| Release publishing | GitHub Release tarball vs npm publish | npm publishing needs `"private": false`, registry scope decision, and OIDC trusted-publisher setup | Keep `"private": true`; build `npm pack` tarball + SHA-256 checksum, attest with `actions/attest-build-provenance`, publish via pre-installed `gh release create` |
| Conduct contact | Published email vs mirroring `SECURITY.md` | `SECURITY.md` explicitly publishes no email address; `src/no-private-material.test.ts` blocks personal mail addresses | Mirror `SECURITY.md` and direct private conduct reports to the maintainer on GitHub |
| Release upload step | Third-party release action vs `gh release create` | Fewer third-party dependencies reduces supply-chain surface and maintenance | Use pre-installed `gh` CLI on `ubuntu-latest` with `GH_TOKEN: ${{ github.token }}` |
| CI matrix | Node 22 only vs Node 22 and 24 | Running both matches `engines.node >=22.12.0` and the host runtime (`v24.18.0`) | Matrix Node `22` and `24` for typecheck, test, and build; Python `3.13` for `scripts/evidence` |

## Gap analysis

| Concern | Ours today (file) | Target (file/spec) | Gap |
| --- | --- | --- | --- |
| License, notice, security policy | `LICENSE`, `NOTICE`, `SECURITY.md` | Present and linked | complete |
| Contributor guide | — | `CONTRIBUTING.md` | absent |
| Code of conduct | — | `CODE_OF_CONDUCT.md` | absent |
| Changelog | — | `CHANGELOG.md` | absent |
| Issue templates | — | `.github/ISSUE_TEMPLATE/bug_report.yml`, `.github/ISSUE_TEMPLATE/feature_request.yml`, `.github/ISSUE_TEMPLATE/config.yml` | absent |
| PR template | — | `.github/PULL_REQUEST_TEMPLATE.md` | absent |
| CI workflow | — | `.github/workflows/ci.yml` | absent |
| Dependency updates | — | `.github/dependabot.yml` | absent |
| Security scan | — | `.github/workflows/codeql.yml` | absent |
| Supply-chain scorecard | — | `.github/workflows/scorecard.yml` | absent |
| Release workflow with provenance | — | `.github/workflows/release.yml` | absent |
| Package repository links | `package.json` | `repository`, `homepage`, `bugs` set to the public URL | deferred (privacy guard conflict; see Deviations) |

## Deviations

- `actionlint` is not installed locally; `.github/` YAML syntax, explicit `permissions:`, and 40-char SHA pinning are verified with a Node script using the repository's `yaml` dependency.
- `CODE_OF_CONDUCT.md` publishes no email address to stay consistent with `SECURITY.md` and `src/no-private-material.test.ts`.
- `src/no-private-material.test.ts` flags a literal matching the current GitHub handle in `.sensitive-strings.local`; tracked files avoid that literal (using GitHub-relative wording like `SECURITY.md` and `${{ github.repository }}` in workflows). `package.json` `repository`/`homepage`/`bugs`, `CHANGELOG.md` comparison URLs, and `.github/ISSUE_TEMPLATE/config.yml` `contact_links` wait until the maintainer chooses the public URL/org or updates `.sensitive-strings.local`.
- `package.json` keeps `"private": true` until npm registry publication is explicitly configured.
- The slice stops at `built` after local verification because GitHub Actions execution (CI, CodeQL, Scorecard, release provenance) requires pushing to `main` and tagging a release on GitHub.

## Open decisions

- Maintainer decision needed for the URL-bearing metadata (`package.json` `repository`/`homepage`/`bugs`, `CHANGELOG.md` compare URL, `.github/ISSUE_TEMPLATE/config.yml` `contact_links`): confirm whether the repository stays under its current public handle (updating `.sensitive-strings.local`) or moves to a different org/URL.
- Post-push GitHub settings still to enable manually: private vulnerability reporting, secret scanning/push protection, Dependabot security updates, and code scanning setup compatibility with `codeql.yml`.

## Surface

| Layer | Files |
| --- | --- |
| docs | `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `CHANGELOG.md`, `README.md` |
| github templates | `.github/ISSUE_TEMPLATE/bug_report.yml`, `.github/ISSUE_TEMPLATE/feature_request.yml`, `.github/ISSUE_TEMPLATE/config.yml`, `.github/PULL_REQUEST_TEMPLATE.md` |
| github workflows & config | `.github/workflows/ci.yml`, `.github/workflows/codeql.yml`, `.github/workflows/scorecard.yml`, `.github/workflows/release.yml`, `.github/dependabot.yml` |
| package metadata | `package.json` (unchanged until URL/privacy decision) |
| verification | `src/no-private-material.test.ts`, `ekit drift .`, YAML/pin validator script |

## Tasks

- [x] T1 — Add `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `CHANGELOG.md`, and concise links in `README.md`. After this task: contributors have setup, gate, conduct, and changelog docs with zero broken links.
- [x] T2 — Add `.github/ISSUE_TEMPLATE/{bug_report.yml,feature_request.yml,config.yml}` and `.github/PULL_REQUEST_TEMPLATE.md`. After this task: issue and PR forms guide triage, link `SECURITY.md`, and list repository gates.
- [x] T3 — Add `.github/workflows/ci.yml` and `.github/dependabot.yml` using verified SHA-pinned actions and least-privilege permissions. After this task: YAML parses cleanly and every push/PR runs typecheck, test, build, and evidence script tests.
- [x] T4 — Add `.github/workflows/codeql.yml`, `.github/workflows/scorecard.yml`, and `.github/workflows/release.yml`. After this task: security scanning, Scorecard, and provenance-attested GitHub Releases are wired and locally validated.
- [x] T5 — Run local gates (`npm run typecheck`, `npm test`, `npm run build`, and `ekit drift . --min-severity error`, through the host's job queue when configured) and YAML/action-pin verification, and report `SL-006` as `built` pending remote GitHub Actions verification. After this task: every local gate exits `0` with reproducible output.

## Out of scope

- Enabling GitHub repository settings (private vulnerability reporting, branch protection, secret scanning, Dependabot alerts) via API or UI.
- Publishing to the npm registry (requires removing `"private": true` and setting up npm trusted publishing).
- Pushing commits or creating release tags on `origin`.
