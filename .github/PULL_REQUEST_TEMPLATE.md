## Summary

<!-- What changed and why? Link the issue, ADR, or backlog item if applicable. -->

## Evidence

<!-- For behavior changes, cite the measurement added to docs/rationale.md. For bug fixes, note the regression test that failed before the fix. -->

## Checks

- [ ] `npm run typecheck` passed
- [ ] `npm test` passed (includes `src/no-private-material.test.ts`)
- [ ] `npm run build` passed
- [ ] `python3 -I -m unittest discover -s scripts/evidence` passed (if `scripts/evidence/` changed)
- [ ] `ekit drift . --min-severity error` passed (if documentation changed)
- [ ] No home paths, personal email addresses, secrets, or private repository names were added
