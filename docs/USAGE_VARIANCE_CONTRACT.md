# Provider-neutral Usage & Variance contract (#439, W1 backend)

Read-only. Source: `backend/usage_variance.py`; route `backend/pilot_api.py:usage_variance`; tests `backend/tests/test_usage_variance.py`.
No sync, import, inventory write, migration or new accounting rule. The legacy `GET /api/integrations/square/usage` is unchanged.

## Request

`GET /api/pilot/usage-variance?locationId=<id>&startDate=YYYY-MM-DD&endDate=YYYY-MM-DD` (both dates required, inclusive,
location-timezone business days, max 62 days). `locationId` defaults to the current location; a location outside the
caller's organization returns 404. Permission `operational.read` (owner and manager: the same set that already sees
Square usage variance in Reports). Required modules: `MENU_COSTING`, plus `SQUARE_INTEGRATION` for Square locations.
Square also needs `SQUARE_ENABLED`; Clover needs `CLOVER_ENABLED` and a connected Clover connection (fail closed).

## Response (all quantities are decimal strings, 4 dp; nothing is summed across units)

```
{ locationId, provider: "square"|"clover"|null, activeProviders: [..],
  status: "ok"|"unconnected"|"conflict"|"unavailable", reason: string|null,
  period: {startDate, endDate, timezone},
  coverage: {state: "verified"|"partial"|"no_sales_recorded"|"unavailable", soldUnits, calculableSoldUnits, excludedUnits,
             exceptions: [{reason, units?|count?, date?}]},
  freshness: {lastSyncAt, syncStatus, source} | null,
  rows: [{inventoryItemId, name, unit, theoreticalUsage, actualUsage|null, variance|null, variancePercent|null,
          varianceUnavailableReason: null|"needs_two_completed_counts"|"theoretical_usage_incomplete"|"count_interval_differs_from_window",
          countBasis: {opening/closing CountSessionId, ...CompletedAt}, warnings: []}],
  totalsByUnit: [{unit, theoreticalUsage, actualUsage|null, variance|null}], mixedUnits: bool }
```

`reason` values: `no_active_provider` (unconnected), `multiple_active_providers` (conflict, no figures),
`module_disabled:<KEY>`, `square_unavailable`, `clover_disabled`, `clover_unavailable`, `invalid_period`, `period_too_long`.

## Semantics

* `theoreticalUsage`: Square = mapped recipe consumption of imported completed orders; Clover = recorded consumption ledger (#247).
* `actualUsage`: provider-neutral count basis (opening count + non-sale movements - closing count); null unless two distinct completed counts bound the period.
* `variance`/`variancePercent`: only when `coverage.state == "verified"` AND actual exists; otherwise null with the reason above.
* `no_sales_recorded` means nothing was imported for the window. It is **not** a confirmed zero.
* `totalsByUnit` is per unit; the UI must not add kg to L. Square's legacy single `totals` figure is not used.

## Owner decisions / known limits

* **Count-interval comparison rule (conservative; no proration, no invented values).** Count boundaries are the latest completed counts at or before the window edges (existing Square rule). A row's `variance`/`variancePercent` (and therefore the per-unit total `variance`) is numeric only if the opening count was completed no more than **6h before the window start** and the closing count no more than **6h before the window end**. Otherwise (for example an interval that covers only part of the window, such as a two-day window counted only through day one, or one nearly twice as long as the window) they are `null` with `varianceUnavailableReason: "count_interval_differs_from_window"`; `actualUsage` and `countBasis` stay visible so the UI can show what the counts do cover. Precedence of reasons: `needs_two_completed_counts`, then `theoretical_usage_incomplete`, then `count_interval_differs_from_window`. Window edges are the location's local-day boundaries as absolute instants, so 23h and 25h DST days are compared correctly.
* Clover actual usage is meaningful only while Clover inventory application is enabled and applied; with the flag off the ledger is empty and coverage is `partial`/`no_sales_recorded`, never a verified figure.
