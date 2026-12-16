"""Provider-neutral, read-only Usage & Variance for one restaurant location (#439).

Reuses existing authoritative evidence and rules; it adds no accounting policy, no sync and no write path:

* Square: ``square_integration._build_square_usage_report`` over already-imported orders (the live
  ``ensure_square_orders_fresh`` import used by the legacy endpoint is never called here).
* Clover: the signed consumption ledger via ``clover_usage.clover_usage_for_day`` (#247).
* Actual (physical) usage: the provider-neutral count basis ``_inventory_usage_basis`` (it already excludes both
  providers' sale movements), so Square and Clover rows are computed identically.

Semantics (all quantities are decimal strings; nothing is summed across different units):

* ``status``: ``ok`` | ``unconnected`` | ``conflict`` | ``unavailable`` (provider disabled / no connection / bad window).
* ``coverage.state``: ``verified`` (every sold unit in the window is mapped, has a recipe and, for Clover, applied
  inventory), ``partial`` (some units excluded; reasons listed), ``no_sales_recorded`` (nothing imported for the window;
  explicitly NOT confirmation that nothing was sold), ``unavailable``.
* A row's ``variance`` exists only when the row's theoretical usage is verified-complete for the whole window AND two
  distinct completed counts bound a physical interval that matches the window (opening count at most 6h before the
  window start, closing count at most 6h before the window end; else ``count_interval_differs_from_window``). Otherwise it is ``null`` with ``varianceUnavailableReason``.
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .access import organization_has_enabled_module
from .models import InventoryItem, Organization, RestaurantLocation, SquareConnection
from .pos import PosProvider
from .pos_provider import active_providers

QTY = Decimal("0.0001")
PCT = Decimal("0.1")
MAX_WINDOW_DAYS = 62
# Conservative comparison rule (no proration, no invented values): the opening count must be completed within this long
# BEFORE the window start and the closing count within this long BEFORE the window end. Anything looser would compare
# physical usage over a materially different period (e.g. a previous-day-only or ~double-length interval) with the
# theoretical figure, so variance is withheld; actualUsage and countBasis stay visible. Edges are absolute UTC instants
# derived from the location's local-day boundaries, so 23h/25h DST days need no special casing.
COUNT_EDGE_TOLERANCE = timedelta(hours=6)


def _tz(location: RestaurantLocation):
    try:
        return ZoneInfo(location.timezone or "America/Toronto")
    except ZoneInfoNotFoundError:
        return timezone.utc


def _s(value: Decimal | None) -> str | None:
    return None if value is None else format(Decimal(value).quantize(QTY), "f")


def _empty(location_id: int, status: str, reason: str | None, start: date, end: date, provider: str | None = None, providers: list[str] | None = None) -> dict[str, Any]:
    return {
        "locationId": location_id, "provider": provider, "activeProviders": providers or ([provider] if provider else []),
        "status": status, "reason": reason,
        "period": {"startDate": start.isoformat(), "endDate": end.isoformat()},
        "coverage": {"state": "unavailable", "soldUnits": None, "calculableSoldUnits": None, "excludedUnits": None, "exceptions": []},
        "freshness": None, "rows": [], "totalsByUnit": [],
    }


def _parse_utc(value: Any) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _interval_matches_window(basis: dict[str, Any], start_at: datetime, end_at: datetime) -> bool:
    opening = _parse_utc(basis.get("openingCountCompletedAt"))
    closing = _parse_utc(basis.get("closingCountCompletedAt"))
    if opening is None or closing is None:
        return False
    return start_at - COUNT_EDGE_TOLERANCE <= opening <= start_at and end_at - COUNT_EDGE_TOLERANCE <= closing <= end_at


def _variance_fields(theoretical: Decimal, actual: Decimal | None, theoretical_verified: bool, interval_matches: bool = True) -> dict[str, Any]:
    if actual is None:
        return {"variance": None, "variancePercent": None, "varianceUnavailableReason": "needs_two_completed_counts"}
    if not theoretical_verified:
        return {"variance": None, "variancePercent": None, "varianceUnavailableReason": "theoretical_usage_incomplete"}
    if not interval_matches:
        return {"variance": None, "variancePercent": None, "varianceUnavailableReason": "count_interval_differs_from_window"}
    variance = (actual - theoretical).quantize(QTY)
    percent = ((variance / theoretical) * 100).quantize(PCT) if theoretical > 0 else None
    return {"variance": _s(variance), "variancePercent": None if percent is None else format(percent, "f"), "varianceUnavailableReason": None}


def _actual_for(organization_id: int, location_id: int, item_ids: list[int], start_at: datetime, end_at: datetime):
    from .square_integration import _inventory_usage_basis, _usage_basis_inputs

    if not item_ids:
        return {}
    sessions, movements = _usage_basis_inputs(organization_id, location_id, start_at, end_at)
    out = {}
    for item_id in item_ids:
        basis = _inventory_usage_basis(organization_id, location_id, item_id, start_at, end_at, sessions=sessions, movement_totals=movements)
        out[item_id] = basis
    return out


def _finish(result: dict[str, Any], theoretical: dict[int, Decimal], items: dict[int, InventoryItem], bases: dict[int, dict[str, Any]], verified: bool, row_warnings: dict[int, list[str]], start_at: datetime, end_at: datetime) -> dict[str, Any]:
    rows = []
    unit_totals: dict[str, dict[str, Any]] = {}
    for item_id in sorted(theoretical, key=lambda i: ((items[i].name if i in items else ""), i)):
        item = items.get(item_id)
        if item is None:
            continue
        basis = bases.get(item_id) or {}
        actual_raw = basis.get("actualUsage") if basis.get("available") else None
        actual = None if actual_raw is None else Decimal(str(actual_raw)).quantize(QTY)
        theo = theoretical[item_id].quantize(QTY)
        row = {
            "inventoryItemId": item.id, "name": item.name, "unit": item.stock_unit,
            "theoreticalUsage": _s(theo), "actualUsage": _s(actual),
            "countBasis": {"openingCountSessionId": basis.get("openingCountSessionId"), "openingCountCompletedAt": basis.get("openingCountCompletedAt"),
                           "closingCountSessionId": basis.get("closingCountSessionId"), "closingCountCompletedAt": basis.get("closingCountCompletedAt")},
            "warnings": sorted(set(row_warnings.get(item_id, [])) | set(basis.get("warnings") or [])),
        }
        row.update(_variance_fields(theo, actual, verified, _interval_matches_window(basis, start_at, end_at)))
        rows.append(row)
        bucket = unit_totals.setdefault(item.stock_unit, {"unit": item.stock_unit, "theoreticalUsage": Decimal("0"), "actualUsage": Decimal("0"), "actualComplete": True, "varianceComplete": True})
        bucket["theoreticalUsage"] += theo
        if actual is None:
            bucket["actualComplete"] = False
        else:
            bucket["actualUsage"] += actual
        if row["variance"] is None:
            bucket["varianceComplete"] = False
    totals = []
    for unit in sorted(unit_totals):
        b = unit_totals[unit]
        actual_total = b["actualUsage"] if b["actualComplete"] else None
        variance_total = (actual_total - b["theoreticalUsage"]) if (b["varianceComplete"] and actual_total is not None) else None
        totals.append({"unit": unit, "theoreticalUsage": _s(b["theoreticalUsage"]), "actualUsage": _s(actual_total), "variance": _s(variance_total)})
    result["rows"] = rows
    result["totalsByUnit"] = totals
    result["mixedUnits"] = len(totals) > 1
    return result


def _square(organization: Organization, location: RestaurantLocation, start: date, end: date, start_at: datetime, end_at: datetime, result: dict[str, Any]) -> dict[str, Any]:
    from .square import square_enabled
    from .square_integration import _build_square_usage_report

    connection = SquareConnection.query.filter_by(organization_id=organization.id).first()
    if connection is None or not square_enabled():
        result.update(status="unavailable", reason="square_unavailable")
        return result
    if not organization_has_enabled_module(organization.id, "SQUARE_INTEGRATION"):
        result.update(status="unavailable", reason="module_disabled:SQUARE_INTEGRATION")
        return result
    diag: dict[str, Any] = {}
    report = _build_square_usage_report(organization, connection, location=location, start_at=start_at, end_at=end_at, exclusive_end=True, diagnostics=diag)
    cov = report["coverage"]
    sold = Decimal(str(cov["totalSoldUnits"]))
    incomplete_recipe = Decimal(str(diag.get("incompleteRecipeUnits", 0)))
    excluded = Decimal(str(cov["excludedUnmappedUnits"])) + Decimal(str(cov["excludedIncompleteUnits"])) + incomplete_recipe
    exceptions = []
    if cov["excludedUnmappedUnits"]:
        exceptions.append({"reason": "needs_mapping", "units": str(Decimal(str(cov["excludedUnmappedUnits"])).quantize(QTY)), "count": cov["unmappedVariationCount"]})
    if cov["excludedIncompleteUnits"]:
        exceptions.append({"reason": "recipe_or_mapping_incomplete", "units": str(Decimal(str(cov["excludedIncompleteUnits"])).quantize(QTY))})
    if incomplete_recipe:
        exceptions.append({"reason": "recipe_ingredients_incomplete", "units": str(incomplete_recipe.quantize(QTY))})
    if cov["excludedCancelledUnits"]:
        exceptions.append({"reason": "cancelled_or_refunded_excluded", "units": str(Decimal(str(cov["excludedCancelledUnits"])).quantize(QTY))})
    if sold == 0 and not cov["excludedCancelledUnits"]:
        state = "no_sales_recorded"
    else:
        state = "verified" if excluded == 0 else "partial"
    result["coverage"] = {"state": state, "soldUnits": _s(sold), "calculableSoldUnits": _s(max(Decimal(str(cov["calculableSoldUnits"])) - incomplete_recipe, Decimal("0"))), "excludedUnits": _s(excluded), "exceptions": exceptions}
    result["freshness"] = {"lastSyncAt": connection.last_sync_at.isoformat() if connection.last_sync_at else None, "syncStatus": connection.sync_status, "source": "imported_square_orders"}
    theoretical = {row["inventoryItemId"]: Decimal(str(row["theoreticalUsage"])) for row in report["ingredientUsage"]}
    items = {i.id: i for i in InventoryItem.query.filter(InventoryItem.organization_id == organization.id, InventoryItem.location_id == location.id, InventoryItem.id.in_(list(theoretical) or [-1])).all()}
    bases = {row["inventoryItemId"]: row["actualUsageBasis"] for row in report["ingredientUsage"]}
    warnings = {row["inventoryItemId"]: list(row.get("warnings") or []) for row in report["ingredientUsage"]}
    return _finish(result, theoretical, items, bases, state == "verified", warnings, start_at, end_at)


def _clover(organization: Organization, location: RestaurantLocation, start: date, end: date, start_at: datetime, end_at: datetime, result: dict[str, Any]) -> dict[str, Any]:
    from .clover import clover_enabled
    from .clover_usage import clover_usage_for_day
    from .models import CloverConnection

    if not clover_enabled():
        result.update(status="unavailable", reason="clover_disabled")
        return result
    connection = CloverConnection.query.filter_by(organization_id=organization.id, status="connected").first()
    if connection is None:
        result.update(status="unavailable", reason="clover_unavailable")
        return result
    quantities: dict[int, Decimal] = defaultdict(lambda: Decimal("0"))
    exceptions: list[dict[str, Any]] = []
    all_available = True
    sold = Decimal("0")
    saw_orders = False
    day = start
    while day <= end:
        daily = clover_usage_for_day(location, day)
        all_available = all_available and daily["usageAvailable"]
        for row in daily["usage"]:
            quantities[row["inventoryItemId"]] += Decimal(row["quantity"])
        sold += Decimal(daily["totalSoldUnits"])
        for exception in daily["exceptions"]:
            exceptions.append({**exception, "date": day.isoformat()})
        saw_orders = saw_orders or bool(daily["usage"] or daily["menuSales"] or daily["exceptions"])
        day += timedelta(days=1)
    state = "no_sales_recorded" if not saw_orders else ("verified" if all_available else "partial")
    by_reason: dict[str, int] = defaultdict(int)
    for e in exceptions:
        by_reason[e["reason"]] += 1
    result["coverage"] = {"state": state, "soldUnits": _s(sold), "calculableSoldUnits": _s(sold) if all_available else None, "excludedUnits": None,
                          "exceptions": [{"reason": r, "count": n} for r, n in sorted(by_reason.items())]}
    result["freshness"] = {"lastSyncAt": None, "syncStatus": None, "source": "clover_consumption_ledger"}
    items = {i.id: i for i in InventoryItem.query.filter(InventoryItem.organization_id == organization.id, InventoryItem.location_id == location.id, InventoryItem.id.in_(list(quantities) or [-1])).all()}
    bases = _actual_for(organization.id, location.id, list(quantities), start_at, end_at)
    return _finish(result, dict(quantities), items, bases, state == "verified", {}, start_at, end_at)


def build_usage_variance(organization: Organization, location: RestaurantLocation, start: date, end: date) -> dict[str, Any]:
    if end < start:
        return _empty(location.id, "unavailable", "invalid_period", start, end)
    if (end - start).days + 1 > MAX_WINDOW_DAYS:
        return _empty(location.id, "unavailable", "period_too_long", start, end)
    if not organization_has_enabled_module(organization.id, "MENU_COSTING"):
        return _empty(location.id, "unavailable", "module_disabled:MENU_COSTING", start, end)
    providers = active_providers(location.id, organization.id)
    names = [p.value for p in providers]
    if len(providers) > 1:
        return _empty(location.id, "conflict", "multiple_active_providers", start, end, providers=names)
    if not providers:
        return _empty(location.id, "unconnected", "no_active_provider", start, end)
    provider = providers[0]
    zone = _tz(location)
    start_at = datetime.combine(start, time.min, tzinfo=zone).astimezone(timezone.utc)
    end_at = datetime.combine(end + timedelta(days=1), time.min, tzinfo=zone).astimezone(timezone.utc)
    result = _empty(location.id, "ok", None, start, end, provider=provider.value)
    result["period"]["timezone"] = getattr(zone, "key", "UTC")
    result["mixedUnits"] = False
    if provider == PosProvider.SQUARE:
        return _square(organization, location, start, end, start_at, end_at, result)
    return _clover(organization, location, start, end, start_at, end_at, result)
