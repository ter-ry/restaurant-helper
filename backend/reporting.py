"""Read-only reporting projections built from the operational ledger.

Reports deliberately do not introduce a reporting table.  The source of truth remains
Square's imported summaries/orders, invoices, inventory movements, menu costing and
completed stock counts.
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from typing import Any
from zoneinfo import ZoneInfo

from sqlalchemy import func, or_
from sqlalchemy.orm import joinedload, selectinload

from .extensions import db
from .menu_costing import serialize_menu_item
from .models import (
    InventoryItem,
    InventoryMovement,
    MenuItem,
    Organization,
    PurchaseInvoice,
    PurchaseInvoiceLine,
    RestaurantLocation,
    SquareCatalogMapping,
    SquareCatalogObject,
    SquareConnection,
    SquareDailySalesSummary,
    SquareLocation,
    SquareLocationMapping,
    SquareOrder,
    SquareSyncJob,
    StockCountSession,
)
from .utils import decimal_to_float, serialize_inventory_movements


MONEY = Decimal("0.01")


def _business_date_for_location(location: RestaurantLocation, value: datetime | None = None) -> date:
    value = value or datetime.now(timezone.utc)
    return value.astimezone(ZoneInfo(location.timezone or "UTC")).date()


def _order_business_date(order: SquareOrder, location: RestaurantLocation) -> date:
    raw = order.ordered_at or order.closed_at or order.created_at
    if raw is None:
        return _business_date_for_location(location)
    if raw.tzinfo is None:
        raw = raw.replace(tzinfo=timezone.utc)
    return _business_date_for_location(location, raw)


def _dec(value: Any) -> Decimal:
    try:
        return Decimal(str(value or 0))
    except Exception:
        return Decimal("0")




def _line_gross(order: SquareOrder, line) -> Decimal:
    """Return quantity-adjusted item merchandise gross without double multiplication."""
    raw = (line.raw_payload_json or {}) if hasattr(line, "raw_payload_json") else {}
    gross_money = raw.get("gross_sales_money") or raw.get("grossSalesMoney")
    if isinstance(gross_money, dict) and gross_money.get("amount") is not None:
        return _dec(gross_money.get("amount")) / Decimal("100")
    base_money = raw.get("base_price_money") or raw.get("basePriceMoney")
    if isinstance(base_money, dict) and base_money.get("amount") is not None:
        return (_dec(base_money.get("amount")) / Decimal("100")) * _dec(line.quantity)
    # Persisted gross_amount is already quantity-adjusted, including legacy
    # rows imported from base_price_money.
    return _dec(line.gross_amount)

def _money(value: Decimal) -> float:
    return float(Decimal(str(value)).quantize(MONEY))


def _period_delta(current: Decimal, prior: Decimal) -> dict[str, Any]:
    delta = current - prior
    return {
        "current": _money(current),
        "prior": _money(prior),
        "delta": _money(delta),
        "percent": _money((delta / prior) * Decimal("100")) if prior else None,
    }


def _date_range(view: str, start: date | None, end: date | None, location: RestaurantLocation) -> tuple[date, date, date | None, date | None]:
    if view == "daily":
        current = start or _business_date_for_location(location)
        return current, current, None, None
    current_end = end or _business_date_for_location(location)
    current_start = start or (current_end - timedelta(days=6))
    days = (current_end - current_start).days + 1
    prior_end = current_start - timedelta(days=1)
    return current_start, current_end, prior_end - timedelta(days=days - 1), prior_end


def _orders_for_period(orders: list[SquareOrder], location: RestaurantLocation, start: date, end: date) -> list[SquareOrder]:
    return [
        order
        for order in orders
        if not order.is_deleted
        and str(order.order_state or "").upper() == "COMPLETED"
        and start <= _order_business_date(order, location) <= end
    ]


def _sales_totals(orders: list[SquareOrder], summaries: list[SquareDailySalesSummary], start: date, end: date) -> dict[str, Any]:
    scoped_summaries = [summary for summary in summaries if start <= summary.sale_date <= end]
    if scoped_summaries and not orders:
        return {
            "gross": sum((_dec(row.gross_amount) for row in scoped_summaries), Decimal("0")),
            "discount": sum((_dec(row.discount_amount) for row in scoped_summaries), Decimal("0")),
            "tax": sum((_dec(row.tax_amount) for row in scoped_summaries), Decimal("0")),
            "tip": sum((_dec(row.tip_amount) for row in scoped_summaries), Decimal("0")),
            "refund": sum((_dec(row.refund_amount) for row in scoped_summaries), Decimal("0")),
            "net_item_sales": sum((_dec(row.gross_amount) - _dec(row.discount_amount) for row in scoped_summaries), Decimal("0")),
            "net": sum((_dec(row.net_amount) for row in scoped_summaries), Decimal("0")),
            "orders": sum(int(row.order_count or 0) for row in scoped_summaries),
            "units": None,
            "cancelled": sum(int(row.cancelled_order_count or 0) for row in scoped_summaries),
            "source": "square_daily_sales_summaries",
        }
    gross = sum((_line_gross(order, line) for order in orders for line in order.lines), Decimal("0"))
    discount = sum((_dec(row.discount_amount) for row in orders), Decimal("0"))
    tax = sum((_dec(row.tax_amount) for row in orders), Decimal("0"))
    tip = sum((_dec(row.tip_amount) for row in orders), Decimal("0"))
    refund = sum((_dec(row.refund_amount) for row in orders), Decimal("0"))
    return {
        "gross": gross,
        "discount": discount,
        "tax": tax,
        "tip": tip,
        "refund": refund,
        "net_item_sales": gross - discount,
        "net": gross - discount + tax - refund + tip,
        "orders": len(orders),
        "units": sum((_dec(line.quantity) for order in orders for line in order.lines), Decimal("0")),
        "cancelled": sum(1 for row in orders if row.cancelled_at is not None),
        "source": "square_orders",
    }


def _order_refund_state(order: SquareOrder) -> str:
    """"none" | "full" | "partial": Square's order-level refunded amount versus what the order collected."""
    refund = _dec(order.refund_amount)
    if refund <= 0:
        return "none"
    reconstructed = sum((_line_gross(order, line) for line in order.lines), Decimal("0")) - _dec(order.discount_amount) + _dec(order.tax_amount) + _dec(order.tip_amount)
    # The provider's order total also includes charges the line items omit (service charges); never treat a refund
    # as "full" unless it covers the larger of the two, so an under-reconstructed total cannot overstate allocation.
    collected = max(reconstructed, _dec(order.net_amount))
    return "full" if refund >= collected - Decimal("0.005") else "partial"


def _menu_sales(orders: list[SquareOrder], connection: SquareConnection | None, menu_items: list[MenuItem]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    if connection is None:
        return [], []
    # One joined query instead of one mapping lookup per catalog object; the lowest
    # mapping id wins per object (same as the former per-object .first()).
    mappings: dict[str, SquareCatalogMapping] = {}
    rows = (
        db.session.query(SquareCatalogObject.square_object_id, SquareCatalogMapping)
        .join(SquareCatalogMapping, SquareCatalogMapping.square_catalog_object_id == SquareCatalogObject.id)
        .filter(
            SquareCatalogObject.square_connection_id == connection.id,
            SquareCatalogObject.is_deleted.is_(False),
            SquareCatalogMapping.mapping_type == "menu_item",
        )
        .order_by(SquareCatalogMapping.id.asc())
        .all()
    )
    for square_id, mapping in rows:
        mappings.setdefault(square_id, mapping)
    mappings = {
        square_id: mapping
        for square_id, mapping in mappings.items()
        if mapping.status == "mapped" and mapping.flowtally_entity_type == "menu_item"
    }
    menu_by_id = {item.id: item for item in menu_items}
    buckets: dict[int, dict[str, Any]] = {}
    unmapped: dict[str, dict[str, Any]] = {}
    for order in orders:
        for line in order.lines:
            mapping = mappings.get(line.square_item_variation_id)
            if mapping is None or int(mapping.flowtally_entity_id or 0) not in menu_by_id:
                key = line.square_item_variation_id or line.name
                row = unmapped.setdefault(key, {"variationId": key, "name": line.name, "quantity": Decimal("0"), "grossAmount": Decimal("0"), "discountAmount": Decimal("0"), "refundedNetAmount": Decimal("0"), "partialRefundLineCount": 0, "orderCount": 0})
                row["quantity"] += _dec(line.quantity)
                line_gross = _line_gross(order, line)
                row["grossAmount"] += line_gross
                row["discountAmount"] += _dec(line.discount_amount)
                # Square reports refunds per order (tax/tip split unverified): net a line only when its whole
                # order was refunded; a partial refund cannot be allocated to lines and is flagged instead.
                refund_state = _order_refund_state(order)
                if refund_state == "full":
                    row["refundedNetAmount"] += line_gross - _dec(line.discount_amount)
                elif refund_state == "partial":
                    row["partialRefundLineCount"] += 1
                row["orderCount"] += 1
                continue
            menu = menu_by_id[int(mapping.flowtally_entity_id)]
            row = buckets.setdefault(menu.id, {"menuItemId": menu.id, "name": menu.name, "category": menu.category, "quantity": Decimal("0"), "grossAmount": Decimal("0"), "discountAmount": Decimal("0"), "netAmount": Decimal("0"), "orderCount": 0})
            row["quantity"] += _dec(line.quantity)
            line_gross = _line_gross(order, line)
            row["grossAmount"] += line_gross
            row["discountAmount"] += _dec(line.discount_amount)
            # Menu-item net sales exclude tax and tips; total_money is the
            # collected line amount, not a net merchandise-sales field.
            row["netAmount"] += line_gross - _dec(line.discount_amount)
            row["orderCount"] += 1
    output = []
    for row in buckets.values():
        costing = serialize_menu_item(menu_by_id[row["menuItemId"]])
        cost = _dec(costing.get("recipeCostPerYield"))
        selling_price = _dec(costing.get("sellingPrice"))
        row.update({
            "quantity": float(row["quantity"]),
            "grossAmount": _money(row["grossAmount"]),
            "discountAmount": _money(row["discountAmount"]),
            "netAmount": _money(row["netAmount"]),
            "orderCount": row["orderCount"],
            "costAvailable": bool(costing.get("costAvailable")),
            "currentCostPerSale": _money(cost) if costing.get("costAvailable") else None,
            "estimatedGrossProfit": _money((selling_price - cost) * row["quantity"]) if costing.get("costAvailable") else None,
            "estimatedFoodCostPercent": costing.get("foodCostPercent"),
            "estimatedGrossMarginPercent": costing.get("grossMarginPercent"),
        })
        output.append(row)
    return sorted(output, key=lambda row: row["netAmount"], reverse=True), [
        {
            **row,
            "quantity": float(row["quantity"]),
            "grossAmount": _money(row["grossAmount"]),
            "discountAmount": _money(row["discountAmount"]),
            # Same definition as mapped menu rows: merchandise gross minus line discounts (no tax, tips or order-level refunds).
            "netAmount": _money(row["grossAmount"] - row["discountAmount"]),
            "refundedNetAmount": _money(row["refundedNetAmount"]),
        }
        for row in unmapped.values()
    ]


MAX_COVERAGE_DAYS = 400


def _local_day_bounds(location: RestaurantLocation, day: date) -> tuple[datetime, datetime]:
    tz = ZoneInfo(location.timezone or "UTC")
    start = datetime.combine(day, datetime.min.time(), tzinfo=tz).astimezone(timezone.utc)
    end = datetime.combine(day + timedelta(days=1), datetime.min.time(), tzinfo=tz).astimezone(timezone.utc)
    return start, end


def _parse_import_instant(value: Any) -> datetime | None:
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _sales_coverage(connection: SquareConnection | None, location: RestaurantLocation, start: date, end: date, totals: dict[str, Any]) -> dict[str, Any]:
    """Whether the period's sales are *verified* complete, so a $0 can be told from "nothing was imported".

    A business day is covered only when completed ``orders`` import jobs recorded a window spanning the whole local
    day for every Square location mapped to this location (the Daily Close rule).  Failed/running jobs are not
    evidence, and neither are SquareDailySalesSummary rows: nothing authoritative attests that a summary row
    represents a successful full-day import, so they never upgrade a day to covered.
    """
    from .daily_close import _square_location_ids_for_location

    period_days = (end - start).days + 1
    base = {"periodDays": period_days, "coveredDays": 0, "missingDates": [], "missingDateCount": 0, "confirmedZero": False}

    def unavailable(reason: str) -> dict[str, Any]:
        return {"status": "unavailable", "reason": reason, **base}

    if connection is None or connection.status != "connected":
        return unavailable("Square is not connected, so sales cannot be verified.")
    mapped = {str(v) for v in _square_location_ids_for_location(connection, location) if v}
    if not mapped:
        return unavailable("Map this location to a Square location before sales can be verified.")
    if not connection.last_sync_at:
        return unavailable("Square has not synced yet, so sales cannot be verified.")
    if period_days > MAX_COVERAGE_DAYS or period_days < 1:
        return unavailable("The period is too long to verify sales coverage.")

    window_start, _ = _local_day_bounds(location, start)
    _, window_end = _local_day_bounds(location, end)
    # Imports only count for Square locations that were already mapped to this location when they completed:
    # orders are assigned to a Flowtally location at import time, so an import that predates (re)mapping did not
    # attribute its sales here.
    mapped_at: dict[str, datetime] = {}
    for square_id, at in (
        db.session.query(SquareLocation.square_location_id, SquareLocationMapping.mapped_at)
        .join(SquareLocationMapping, SquareLocationMapping.square_location_id == SquareLocation.id)
        .filter(SquareLocation.square_connection_id == connection.id, SquareLocationMapping.restaurant_location_id == location.id)
        .all()
    ):
        at = (at.replace(tzinfo=timezone.utc) if at is not None and at.tzinfo is None else at) or datetime.min.replace(tzinfo=timezone.utc)
        mapped_at[str(square_id)] = max(at, mapped_at.get(str(square_id), at))
    windows: list[tuple[datetime, datetime, set[str]]] = []
    for job in SquareSyncJob.query.filter_by(square_connection_id=connection.id, job_type="orders", status="completed").yield_per(200):
        cursor = job.cursor_json or {}
        job_start, job_end = _parse_import_instant(cursor.get("startAt")), _parse_import_instant(cursor.get("endAt"))
        completed = job.completed_at
        if completed is not None and completed.tzinfo is None:
            completed = completed.replace(tzinfo=timezone.utc)
        if job_start is None or job_end is None or completed is None:
            continue
        # A requested window can extend past the moment the import ran; sales after that were not imported.
        job_end = min(job_end, completed)
        if job_end < window_start or job_start > window_end:
            continue
        ids = {str(v) for v in cursor.get("locationIds", []) if str(v) in mapped_at and mapped_at[str(v)] <= completed}
        windows.append((job_start, job_end, ids))

    missing: list[date] = []
    day = start
    while day <= end:
        day_start, day_end = _local_day_bounds(location, day)
        day_end -= timedelta(microseconds=1)  # Daily Close imports end 1µs before the next local midnight (_business_date_bounds)
        covered_ids: set[str] = set()
        for job_start, job_end, ids in windows:
            if job_start <= day_start and job_end >= day_end:
                covered_ids |= mapped & ids
        if covered_ids != mapped:
            missing.append(day)
        day += timedelta(days=1)
    covered_days = period_days - len(missing)
    if not missing:
        status, reason = "verified", None
    elif covered_days:
        status, reason = "partial", f"Sales are verified for {covered_days} of {period_days} days; the figures may be understated."
    else:
        status, reason = "unavailable", "No completed Square order import covers this period, so sales cannot be verified."
    confirmed_zero = status == "verified" and totals["orders"] == 0 and not totals["gross"] and not totals["refund"]
    return {
        "status": status, "reason": reason, "periodDays": period_days, "coveredDays": covered_days,
        "missingDates": [d.isoformat() for d in missing[:31]], "missingDateCount": len(missing), "confirmedZero": bool(confirmed_zero),
    }


def _purchasing(invoices: list[PurchaseInvoice], start: date, end: date) -> dict[str, Any]:
    scoped = [invoice for invoice in invoices if start <= invoice.invoice_date <= end and invoice.status != "Corrected"]  # voided invoices are not spend (#232)
    completed = [invoice for invoice in scoped if invoice.status == "Completed"]
    supplier: dict[str, dict[str, Any]] = {}
    for invoice in completed:
        name = invoice.supplier.name if invoice.supplier else "Unknown supplier"
        bucket = supplier.setdefault(name, {"supplierName": name, "spend": Decimal("0"), "invoiceCount": 0})
        bucket["spend"] += _dec(invoice.total_amount)
        bucket["invoiceCount"] += 1
    return {
        "spend": _money(sum((_dec(invoice.total_amount) for invoice in completed), Decimal("0"))),
        "invoiceCount": len(scoped),
        "completedInvoiceCount": len(completed),
        "draftInvoiceCount": sum(1 for invoice in scoped if invoice.status == "Draft"),
        "needsReviewCount": sum(1 for invoice in scoped for line in invoice.lines if line.needs_review),
        "supplierSpend": [{**row, "spend": _money(row["spend"])} for row in supplier.values()],
    }


def _stock_variance(sessions: list[StockCountSession], start: date, end: date) -> dict[str, Any]:
    completed = [session for session in sessions if session.status == "Completed" and session.completed_at and start <= session.completed_at.date() <= end]
    rows = [line for session in completed for line in session.lines if line.variance is not None]
    return {
        "completedCountSessions": len(completed),
        "lineCount": len(rows),
        "varianceExceptionCount": sum(1 for line in rows if _dec(line.variance) != 0),
        "rows": [{"itemName": line.item_name_snapshot, "unit": line.stock_unit_snapshot, "variance": float(line.variance)} for line in rows if _dec(line.variance) != 0],
        "missingCountEvidence": not bool(completed),
    }


def _usage_variance(location: RestaurantLocation, items: list[InventoryItem], orders: list[SquareOrder], connection: SquareConnection | None, start: date, end: date) -> dict[str, Any]:
    if connection is None:
        return {"valid": False, "message": "No Square connection is available", "rows": []}
    from .square_integration import _build_square_usage_report
    zone = ZoneInfo(location.timezone or "UTC")
    start_at = datetime.combine(start, datetime.min.time(), tzinfo=zone).astimezone(timezone.utc)
    end_at = datetime.combine(end + timedelta(days=1), datetime.min.time(), tzinfo=zone).astimezone(timezone.utc)
    organization = Organization.query.get(location.organization_id)
    if organization is None:
        return {"valid": False, "message": "No organization is available", "rows": []}
    trusted = _build_square_usage_report(organization, connection, location=location, start_at=start_at, end_at=end_at)
    rows = [{
        "inventoryItemId": row.get("inventoryItemId"),
        "itemName": row.get("inventoryItemName") or row.get("itemName"),
        "unit": row.get("unit"),
        "theoretical": row.get("theoreticalUsage"),
        "physical": row.get("actualUsage"),
        "variance": row.get("discrepancy"),
        "variancePercent": row.get("discrepancyPercent"),
    } for row in (trusted.get("ingredientUsage") or [])]
    available = bool(rows) and all(row["physical"] is not None for row in rows)
    return {"valid": available, "message": None if available else "No completed count evidence for this period", "rows": rows}


def dashboard_today_sales(location: RestaurantLocation, day: date, recent_summaries: list[SquareDailySalesSummary]) -> dict[str, Any]:
    """The Dashboard "Today" figures for one local business day, from the same sources as the Daily report (#315)."""
    from .clover_reporting import _total_collected, clover_period, location_uses_clover

    if location_uses_clover(location):
        period = clover_period(location, day, day, today=day)
        collected = _total_collected(period)
        # A total Clover cannot verify has no figures at all: never $0, and never a count beside a missing total.
        status = "verified" if period["status"] == "available" else period["status"]
        return {"businessDate": day.isoformat(), "totalCollected": collected, "orderCount": None if collected is None else period["orderCount"],
                "coverage": {"status": status, "reason": period["reason"], "confirmedZero": False}}
    connection = SquareConnection.query.filter_by(organization_id=location.organization_id).first()
    nearby = [] if connection is None else _square_orders_around(location, day, day)
    # Summaries are keyed by UTC date, so they only stand in when there are no orders to place on the local day.
    summaries = [] if nearby else recent_summaries
    totals = _sales_totals(_orders_for_period(nearby, location, day, day), summaries, day, day)
    coverage = _sales_coverage(connection, location, day, day, totals)
    return {"businessDate": day.isoformat(), "totalCollected": _money(totals["net"]), "orderCount": totals["orders"],
            "coverage": {key: coverage[key] for key in ("status", "reason", "confirmedZero")}}


def _square_orders_around(location: RestaurantLocation, start: date, end: date) -> list[SquareOrder]:
    """Orders whose UTC moment is near the period: a padded superset; callers filter on the local business date."""
    order_moment = func.coalesce(SquareOrder.ordered_at, SquareOrder.closed_at, SquareOrder.created_at)
    return (
        SquareOrder.query.options(selectinload(SquareOrder.lines))
        .filter(
            SquareOrder.restaurant_location_id == location.id,
            or_(
                order_moment.is_(None),
                (order_moment >= datetime.combine(start - timedelta(days=2), datetime.min.time(), tzinfo=timezone.utc))
                & (order_moment < datetime.combine(end + timedelta(days=3), datetime.min.time(), tzinfo=timezone.utc)),
            ),
        )
        .all()
    )


def build_report(*, location: RestaurantLocation, view: str, start: date | None = None, end: date | None = None) -> dict[str, Any]:
    from .pilot_api import _inventory_summary, _price_changes_for_location, _reorder_suggestion_for_item, _status_for_item

    start_date, end_date, prior_start, prior_end = _date_range(view, start, end, location)
    from .clover_reporting import build_clover_report, location_uses_clover

    if location_uses_clover(location):
        # Clover-only location: never fall through to the Square-sourced figures (they would read as a confident $0).
        return build_clover_report(location=location, view=view, start=start_date, end=end_date, prior_start=prior_start, prior_end=prior_end)
    organization_id = location.organization_id
    items = InventoryItem.query.filter_by(organization_id=organization_id, location_id=location.id, active=True).all()
    # Fetch only the window the report needs (current + prior period).  Python-side
    # predicates below stay authoritative for timezone/state semantics; the SQL
    # bounds are deliberately padded supersets so no in-scope row is dropped.
    window_start = prior_start or start_date
    window_end = end_date
    invoices = (
        PurchaseInvoice.query.options(joinedload(PurchaseInvoice.supplier), selectinload(PurchaseInvoice.lines))
        .filter(
            PurchaseInvoice.organization_id == organization_id,
            PurchaseInvoice.location_id == location.id,
            PurchaseInvoice.invoice_date >= window_start,
            PurchaseInvoice.invoice_date <= window_end,
        )
        .all()
    )
    sessions = (
        StockCountSession.query.options(selectinload(StockCountSession.lines))
        .filter(
            StockCountSession.organization_id == organization_id,
            StockCountSession.location_id == location.id,
            StockCountSession.status == "Completed",
            StockCountSession.completed_at >= datetime.combine(start_date - timedelta(days=1), datetime.min.time(), tzinfo=timezone.utc),
            StockCountSession.completed_at < datetime.combine(end_date + timedelta(days=2), datetime.min.time(), tzinfo=timezone.utc),
        )
        .all()
    )
    connection = SquareConnection.query.filter_by(organization_id=organization_id).first()
    all_orders = _square_orders_around(location, window_start, window_end)
    orders = _orders_for_period(all_orders, location, start_date, end_date)
    prior_orders = _orders_for_period(all_orders, location, prior_start, prior_end) if prior_start and prior_end else []
    # Same rule as the Dashboard: UTC-dated summaries never stand in while there are orders for the period.
    summaries = [] if all_orders else (
        SquareDailySalesSummary.query.filter(
            SquareDailySalesSummary.restaurant_location_id == location.id,
            SquareDailySalesSummary.sale_date >= window_start,
            SquareDailySalesSummary.sale_date <= window_end,
        ).all()
    )
    menu_items = MenuItem.query.filter_by(organization_id=organization_id, location_id=location.id, active=True).all()
    totals = _sales_totals(orders, summaries, start_date, end_date)
    prior_totals = _sales_totals(prior_orders, summaries, prior_start, prior_end) if prior_start and prior_end else None
    menu_sales, unmapped = _menu_sales(orders, connection, menu_items)
    prior_menu_sales, _ = _menu_sales(prior_orders, connection, menu_items)
    prior_by_id = {row["menuItemId"]: row for row in prior_menu_sales}
    for row in menu_sales:
        prior_row = prior_by_id.get(row["menuItemId"], {"quantity": 0, "netAmount": 0})
        row["priorQuantity"] = prior_row["quantity"]
        row["currentQuantity"] = row["quantity"]
        row["quantityDelta"] = row["quantity"] - prior_row["quantity"]
        row["quantityDeltaPercent"] = ((row["quantityDelta"] / prior_row["quantity"]) * 100) if prior_row["quantity"] else None
        row["priorNetSales"] = prior_row["netAmount"]
        row["salesDelta"] = row["netAmount"] - prior_row["netAmount"]
        row["salesDeltaPercent"] = ((row["salesDelta"] / prior_row["netAmount"]) * 100) if prior_row["netAmount"] else None
    statuses = [_status_for_item(item)["status"] for item in items]
    reorder = [_reorder_suggestion_for_item(item) for item in items]
    reorder = [row for row in reorder if row]
    purchasing = _purchasing(invoices, start_date, end_date)
    variance = _stock_variance(sessions, start_date, end_date)
    usage = _usage_variance(location, items, orders, connection, start_date, end_date)
    cost_ready_sales = sum((_dec(row["netAmount"]) for row in menu_sales if row["costAvailable"]), Decimal("0"))
    total_menu_sales = sum((_dec(row["netAmount"]) for row in menu_sales), Decimal("0"))
    # costCoveragePercent only measures mapped menu sales; the net-sales variant keeps unmapped Square sales in the denominator so they never imply full coverage.
    net_item_sales = _dec(totals["net_item_sales"])
    unmapped_sales = sum((_dec(row["grossAmount"]) for row in unmapped), Decimal("0"))
    unmapped_net = sum((_dec(row["netAmount"]) for row in unmapped), Decimal("0"))
    net_total = _dec(totals["net_item_sales"])
    unmapped_refunded = sum((_dec(row["refundedNetAmount"]) for row in unmapped), Decimal("0"))
    unmapped_partial_lines = sum(int(row["partialRefundLineCount"]) for row in unmapped)
    coverage = _sales_coverage(connection, location, start_date, end_date, totals)
    prior_coverage = _sales_coverage(connection, location, prior_start, prior_end, prior_totals) if prior_start and prior_end and prior_totals is not None else None
    exceptions = []
    if coverage["status"] != "verified":
        exceptions.append({"type": "sales_coverage_incomplete", "severity": "warning", "entityType": "square", "title": coverage["reason"], "href": "/app/square"})
    exceptions.extend({"type": "reorder_now", "severity": "warning", "entityType": "inventory_item", "entityId": row["inventoryItemId"], "title": f"{row['inventoryItemName']} needs reordering", "href": "/app/reorder-plan"} for row in reorder if row["stockStatus"] in {"Out of stock", "Reorder now"})
    if unmapped:
        exceptions.append({"type": "unmapped_square_sales", "severity": "warning", "entityType": "square", "title": "Square sales need mapping", "href": "/app/square"})
    if variance["missingCountEvidence"]:
        exceptions.append({"type": "missing_count_evidence", "severity": "info", "entityType": "stock_count", "title": "No completed count evidence", "href": "/app/stock-counts"})
    if usage["valid"]:
        exceptions.extend({"type": "usage_variance", "severity": "warning", "entityType": "inventory_item", "entityId": row["inventoryItemId"], "title": f"{row['itemName']} usage variance", "href": "/app/square/usage"} for row in usage["rows"] if abs(row["variance"]) > 0)
    response = {
        "scope": {"organizationId": organization_id, "locationId": location.id, "locationName": location.name, "timezone": location.timezone},
        "period": {"view": view, "startDate": start_date.isoformat(), "endDate": end_date.isoformat(), "priorStartDate": prior_start.isoformat() if prior_start else None, "priorEndDate": prior_end.isoformat() if prior_end else None, "priorCoverage": prior_coverage},
        "sales": {"currency": "CAD", "grossItemSales": _money(totals["gross"]), "netItemSales": _money(totals["net_item_sales"]), "discounts": _money(totals["discount"]), "tax": _money(totals["tax"]), "tips": _money(totals["tip"]), "refunds": _money(totals["refund"]), "totalCollected": _money(totals["net"]), "orderCount": totals["orders"], "unitsSold": float(totals["units"]) if totals["units"] is not None else None, "cancelledOrderCount": totals["cancelled"], "source": totals["source"], "byMenuItem": menu_sales, "unmappedLines": unmapped, "coverage": coverage},
        "purchasing": purchasing,
        "inventory": {"summary": _inventory_summary(location.id), "statusCounts": {"inStock": statuses.count("In stock"), "lowStock": statuses.count("Low stock"), "reorderNow": statuses.count("Reorder now"), "outOfStock": statuses.count("Out of stock")}, "reorderNow": reorder, "recentMovements": serialize_inventory_movements(InventoryMovement.query.filter_by(organization_id=organization_id, location_id=location.id).order_by(InventoryMovement.created_at.desc()).limit(20).all())},
        "costing": {"costReadySalesAmount": _money(cost_ready_sales), "totalMappedMenuSalesAmount": _money(total_menu_sales), "estimatedFoodCostPercent": _money((sum((_dec(row["currentCostPerSale"]) * _dec(row["quantity"]) for row in menu_sales if row["costAvailable"]), Decimal("0")) / cost_ready_sales) * 100) if cost_ready_sales else None, "costCoveragePercent": _money((cost_ready_sales / total_menu_sales) * 100) if total_menu_sales else 0, "unmappedSalesAmount": _money(unmapped_sales), "unmappedNetSalesAmount": _money(unmapped_net), "unmappedRefundedNetAmount": _money(unmapped_refunded), "unmappedNetSalesAfterRefundsAmount": _money(unmapped_net - unmapped_refunded), "unmappedRefundStatus": "partial_unallocated" if unmapped_partial_lines else ("applied" if unmapped_refunded else "none"), "unmappedPartialRefundLineCount": unmapped_partial_lines, "unmappedNetSalesPercentOfNet": _money((unmapped_net / net_total) * 100) if net_total > 0 else None, "costCoverageOfNetSalesPercent": _money((cost_ready_sales / net_item_sales) * 100) if net_item_sales > 0 else None},
        "variance": variance,
        "usageVariance": usage,
        "changes": {"sales": _period_delta(totals["net"], prior_totals["net"]) if prior_totals else None, "orders": _period_delta(Decimal(totals["orders"]), Decimal(prior_totals["orders"])) if prior_totals else None, "purchaseSpend": _period_delta(Decimal(str(purchasing["spend"])), Decimal(str(_purchasing(invoices, prior_start, prior_end)["spend"]))) if prior_totals else None, "menuMovers": menu_sales} if view == "weekly" else None,
        "exceptions": exceptions[:12],
        "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    }
    return response
