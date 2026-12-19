# Contributing

Thanks for helping improve autopilot. This project is kept small, dependency-light, and driven by measured behavior.

## Prerequisites

- Node.js `>=22.12.0` (enforced by `.npmrc` with `engine-strict=true`)
- Python `3.11+` (for unit tests under `scripts/evidence/`)

## Local setup

```sh
npm ci
```

`.npmrc` disables dependency lifecycle scripts (`ignore-scripts=true`), blocks git dependencies (`allow-git=none`), pins exact versions (`save-exact=true`), and sets a 7-day release-age gate (`min-release-age=7`). Keep those settings intact when updating dependencies.

## Checks

Run these before opening a pull request:

```sh
npm run typecheck
npm test
npm run build
```

If you edit files under `scripts/evidence/`:

```sh
python3 -I -m unittest discover -s scripts/evidence
```

If you edit documentation and have `engineering-kit` installed:

```sh
ekit drift . --min-severity error
```

`npm test` includes `src/no-private-material.test.ts`, which fails if any tracked or committable file contains an absolute home path, a personal email address, or a locally listed private literal.

## Making changes

- **Bug fixes:** include a regression test that fails before the fix and passes after it.
- **Behavior changes:** cite a measurement from real journals in [`docs/rationale.md`](docs/rationale.md). Changes without evidence wait in the backlog until measured.
- **Dependencies:** keep runtime dependencies minimal (`package.json` currently depends only on `yaml`).
- **Commits:** use Conventional Commits (`feat:`, `fix:`, `docs:`, `ci:`, `chore:`, etc.).
- **Documentation:** durable decisions go in [`docs/adr/`](docs/adr/) and measurements in [`docs/rationale.md`](docs/rationale.md). Do not reference private repositories or machine-local paths in tracked files.
- **Pull requests:** describe what changed, why, and the exact commands you ran with their exit codes.

## Security and conduct

- Report vulnerabilities privately following [`SECURITY.md`](SECURITY.md). Never open a public issue or pull request for a security bug.
- Follow [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) in all project spaces.
