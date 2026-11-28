# MVP release-candidate integration

This document records the candidate assembled on `codex/mvp-release-candidate-nov28`.
It is not a deploy or merge instruction. The candidate must remain local until the coordinator
confirms that its branch cannot trigger deployment.

## Base and reviewed inputs

Integration base: `origin/main` at `c1a530862f719812ebb08c434d7a22bb60377ec6`.
Current `origin/main` at handoff: `ee1f9b7e5210cb976d476131adfc9f4f0e5efc2c` (an ancestor of the candidate; no additional reconciliation was required).

| Workstream | Reviewed head incorporated | Integration decision |
| --- | --- | --- |
| #408 canonical recipe editor/UI density | `d7a0bcbaeb128e567f43947791324170a5ce5f2b` | Merged as the canonical recipe editor. Superseded #407/#412 were not incorporated. |
| #419 Daily Close corrections | `39e6b895a7b88ce36edad43d74d50869a32ee612` | Merged in full, including correction idempotency and frozen-usage health reconciliation. |
| #411 provider-neutral POS workspace | `65d318ced96a79a60b951f25597c369777c56952` | Merged in full. Its reviewed ancestry also carries #414 reporting cost coverage, #415 inventory reconcile performance, #417 audit exports, and #418 provider backend authorization required by the workspace. |
| #420 Reports query optimisation | `b168dc68450d5910f507c64df70ea8018d80d32a` | Cherry-picked only the optimisation commit. Its prerequisite #414 commit was already present through #411, avoiding duplicate integration. |
| #416 Reports workspace components | `ec37b0921b43dcb979b10881d4361bc20340cb8e` | Merged in full; its older base was reconciled cleanly onto this candidate. |

All five source heads had successful CI and trusted security checks at inspection time. The
candidate was kept local until coordinator clearance, then pushed only to the cleared temporary
review branch `codex/mvp-release-candidate-nov28`.

## Reconciliation decisions

- #410 backend performance is already in current `main`; the candidate preserves it and does not
  replay its commits.
- #408 remains the sole recipe editor implementation and canonical atomic recipe-save contract.
- #411 was integrated before #420 because #411 already contains the reviewed #414 reporting
  contract; only #420's distinct query-window/N+1 optimisation was applied afterward.
- No superseded #407 or #412 branch was merged.
- No production, staging, Render, infrastructure, or live-data changes were made.

## Candidate commits

- #408 merge: `7eb5a34`
- #419 merge: `5274ef7`
- #411 merge: `9a227d7`
- #420 optimisation: `20408e0`
- #416 merge: `2a9f734`

## Validation evidence

Final local candidate: `b2db4640e480959612faf1b005a5786814493b1b`.

- Backend suite: `python -m pytest backend/tests -q` — **907 passed, 215 skipped**.
- Frontend typecheck: `npm run typecheck` — **passed**.
- Frontend unit suite: `npm test -- --run` — **60 files / 412 tests passed**.
- Production build: `npm run build` — **passed**.
- PostgreSQL/RLS/migration checks — **73 skipped** because no PostgreSQL test database is configured in this isolated environment; no live database was contacted.
- Playwright matrix: **blocked by environment** before test execution; Chromium headless executable is not installed (`browserType.launch: Executable doesn't exist`). No application assertions ran.

The candidate is on the temporary review branch only; it has not been merged or deployed. Any
later source-head change requires a new integration review and validation record.
