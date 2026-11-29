# MVP release-candidate integration

This document records the candidate assembled on `codex/mvp-release-candidate-nov28`.
It is not a deploy or merge instruction. It is on the coordinator-cleared temporary review branch
only and must not be merged or deployed.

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
| #422 financial coverage/net-unmapped sales | `6f584d5d870a981b694f2238b2293ee75c8944be` | Cherry-picked only the unique reviewed sales-coverage, refund-aware net-sales, waste-note, and Daily Close boundary fixes; #420's already-present optimization was not duplicated. |
| #423 Daily Close calendar/correction UI | `c860cf2e1210869d57e4efe1e1dc52d3d0cd72c3` | Cherry-picked the unique UI, stale-response, responsive-layout, and frozen-clock test commits; preserved #408 density files unchanged. |
| #421 Reports corrected delta | **not incorporated** | Latest head `184eb5ba1369516c40931b4f97462802351a36d0` has green CI but five unresolved R1/R2 findings, including export origin, backend field-shape, confirmed-zero, and POS error-class issues. Awaiting a reviewed green head. |
| W1 Daily Close coverage consistency | **not incorporated** | Candidate branch `claude/daily-close-coverage-consistency` at `c9e5d64ad948b66d6ae7581216ee33bd01efda82` is unreviewed and has no PR; do not import it yet. |
| W2 POS `CustomerApiError` fix | **not incorporated** | No pushed, independently reviewed head or PR is available; do not duplicate the fix from #421/#424. |

The initial five source heads had successful CI and trusted security checks at inspection time;
#422 and #423 were later verified with green CI, trusted security checks, independent R1 approval,
and zero unresolved threads. The
candidate was kept local until coordinator clearance, then pushed only to the cleared temporary
review branch `codex/mvp-release-candidate-nov28`.

## Reconciliation decisions

- #410 backend performance is already in current `main`; the candidate preserves it and does not
  replay its commits.
- #408 remains the sole recipe editor implementation and canonical atomic recipe-save contract.
- #411 was integrated before #420 because #411 already contains the reviewed #414 reporting
  contract; only #420's distinct query-window/N+1 optimisation was applied afterward.
- No superseded #407 or #412 branch was merged.
- #422 and #423 were not merged wholesale because their main-based branches would replay/delete
  already-integrated #408/#411/#416 files. Only their unique reviewed commits were applied.
- #423's `PilotDailyClosePage`/`pilotApi` overlap was reconciled by retaining the canonical #408
  density implementation and layering the calendar/correction contract; `src/components` and
  `src/styles.css` remain unchanged in the delta.
- #421 is an explicit dependency blocker: do not import its failing `2c056d0` head. Its R2 findings
  require #422's `unmappedNetSalesAmount` and verified-coverage semantics in the corrected Reports UI.
- R1/R2 independently reproduced the #408 ingredient-row key defect at the prior candidate head:
  unsaved rows now render with the stable `row.key`, and the regression proves the surviving label
  remains aligned with the saved `inventoryItemId` after removing an earlier focused row. #408's
  source branch remains frozen; this superseding fix is recorded only on #424.
- Reports Codex published #421 candidate `ff090ba0fc0d4de6635645ab2ecb51d8b932f2b6`, but it is
  not incorporated: it was superseded by `184eb5b`, whose exact-head CI is green but whose five
  R1/R2 findings remain unresolved. Incorporation waits for a reviewed green head with all threads
  resolved.
- W1's `c9e5d64` Daily Close consistency branch is unreviewed; its future-end, pre-mapping,
  unmapped-location, full-day, multi-location, failed/short, and timezone changes must receive
  exact-head CI and independent review before incorporation.
- W2's POS fix remains a coordination dependency because `CustomerApiError` handling affects both
  the existing #411 code and #421; only one reviewed implementation should land in the candidate.
- No production, staging, Render, infrastructure, or live-data changes were made.

## Candidate commits

- #408 merge: `7eb5a34`
- #419 merge: `5274ef7`
- #411 merge: `9a227d7`
- #420 optimisation: `20408e0`
- #416 merge: `2a9f734`
- #422 sales coverage base: `325d424`; review fixes: `7148aa0`, `d4c9cf4`, `c608d54`, `e7c3689`
- #423 Daily Close UI: `0a2feee`; follow-ups: `5cca663`, `a14ca15`, `bf161a6`, `a56811e`

## Validation evidence

Current approved candidate baseline: `8ba62be7d575b7eb742a46e2f2fd0fe63dc9343a`.

- Backend suite: `python -m pytest backend/tests -q` — **907 passed, 215 skipped**.
- Frontend typecheck: `npm run typecheck` — **passed**.
- Frontend unit suite: `npm test -- --run` — **60 files / 412 tests passed**.
- Production build: `npm run build` — **passed**.
- PostgreSQL/RLS/migration checks — **73 skipped** because no PostgreSQL test database is configured in this isolated environment; no live database was contacted.
- Playwright matrix: **blocked by environment** before test execution; Chromium headless executable is not installed (`browserType.launch: Executable doesn't exist`). No application assertions ran.
- #422/#423 focused backend coverage: **55 passed, 4 skipped**.
- #423 focused frontend coverage: **36 passed** across 3 Daily Close files.
- Full backend suite after integration: **925 passed, 215 skipped** (`python -m pytest backend/tests -q`).
- Full frontend suite after integration: **61 files / 422 tests passed** (`npm test -- --run`).
- Final typecheck and production build after integration: **passed**.
- Ingredient-row regression: **17 tests passed** in `PilotMenuCostingPage.test.tsx`, including the
  stable-key removal/save assertion.
- #421 corrected candidate `ff090ba0fc0d4de6635645ab2ecb51d8b932f2b6`: **not incorporated** because
  exact-head CI is failing and R2 has an open prior-period coverage finding plus route/error-state
  failures. Await a corrected green reviewed head.
- Latest #421 candidate `184eb5ba1369516c40931b4f97462802351a36d0`: **not incorporated**; exact-head
  CI is green, but R1/R2 report five unresolved findings.
- Baseline `8ba62be` exact-head GitHub CI: **green**, including backend/PostgreSQL-RLS, frontend
  browser tests, and trusted security checks; R1/R2 approved with zero unresolved threads.

The full browser matrix was green at the initial #424 exact head in GitHub CI. A new integrated
browser run is pending on the pushed final head; local browser execution is environment-dependent.

The candidate is on the temporary review branch only; it has not been merged or deployed. Any
later source-head change requires a new integration review and validation record.
