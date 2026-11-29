from __future__ import annotations

import math
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from typing import Any
from urllib.parse import urlencode

from flask import Blueprint, jsonify, request
from flask_login import current_user, login_required

from .access import organization_has_enabled_module, organization_is_operational
from .audit import record_audit_event
from .extensions import db
from .models import AuditEvent, DailyCloseSession, InventoryItem, InventoryMovement, InventoryWasteEvent, RestaurantLocation, SquareConnection, SquareDailySalesSummary, SquareLocation, SquareLocationMapping, SquareSyncJob
from .square_integration import (
    _build_square_usage_report,
    _connection_token,
    _current_square_location_ids,
    _square_request,
    SquareRequestError,
    ensure_square_orders_fresh,
    sync_square_orders_for_range,
)
from .clover_daily_close import build_clover_snapshot
from .negative_stock import negative_stock_attention_item, negative_stock_summary
from .pos import POS_SALE_SOURCE_TYPES, PosProvider
from .policy import membership_has_permission
from .pos_provider import other_active_provider
from .utils import get_current_organization_bundle, json_error, serialize_daily_close_session

bp = Blueprint("daily_close", __name__)

VARIANCE_ALERT_PERCENT = Decimal("10")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _selected_location(organization_id: int, locations: list[RestaurantLocation]) -> RestaurantLocation | None:
    raw_location_id = request.args.get("locationId") or (request.get_json(silent=True) or {}).get("locationId")
    if raw_location_id in {None, ""}:
        return locations[0] if len(locations) == 1 else None
    try:
        location_id = int(raw_location_id)
    except (TypeError, ValueError):
        return None
    return next((location for location in locations if location.id == location_id and location.organization_id == organization_id), None)


def _business_date_for_location(location: RestaurantLocation) -> date:
    raw = str(request.args.get("businessDate") or (request.get_json(silent=True) or {}).get("businessDate") or "").strip()
    if raw:
        try:
            return date.fromisoformat(raw)
        except ValueError:
            pass
    try:
        tz = ZoneInfo(location.timezone or "America/Toronto")
    except ZoneInfoNotFoundError:
        tz = timezone.utc
    return datetime.now(tz).date()


def _business_date_bounds(location: RestaurantLocation, business_date: date) -> tuple[datetime, datetime]:
    try:
        tz = ZoneInfo(location.timezone or "America/Toronto")
    except ZoneInfoNotFoundError:
        tz = timezone.utc
    start_local = datetime(business_date.year, business_date.month, business_date.day, 0, 0, 0, tzinfo=tz)
    end_local = start_local + timedelta(days=1) - timedelta(microseconds=1)
    return start_local.astimezone(timezone.utc), end_local.astimezone(timezone.utc)


def _connection_for_organization(organization_id: int) -> SquareConnection | None:
    return SquareConnection.query.filter_by(organization_id=organization_id).first()


def _square_location_ids_for_location(connection: SquareConnection | None, location: RestaurantLocation) -> list[str]:
    if connection is None:
        return []
    current_location_ids = set(_current_square_location_ids(connection))
    location_ids = [
        square_location.square_location_id
        for square_location in SquareLocation.query.join(SquareLocationMapping, SquareLocationMapping.square_location_id == SquareLocation.id).filter(
            SquareLocation.square_connection_id == connection.id,
            SquareLocationMapping.restaurant_location_id == location.id,
        ).all()
        if square_location.square_location_id in current_location_ids
    ]
    return location_ids


def _sales_summary_for_day(connection: SquareConnection | None, location: RestaurantLocation, business_date: date) -> dict[str, Any]:
    if connection is None:
        return {
            "squareSynced": False,
            "squareStatus": "Not connected",
            "squareMerchantId": "",
            "environment": "",
            "lastSyncAt": None,
            "syncStatus": "idle",
            "syncError": "",
            "locationMapped": False,
            "squareLocationIds": [],
            "grossSales": 0,
            "discounts": 0,
            "tax": 0,
            "tips": 0,
            "refunds": 0,
            "netSales": 0,
            "orders": 0,
            "cancelledOrders": 0,
            "salesStatus": "unavailable",
            "salesUnavailableReason": "Square is not connected, so sales cannot be verified. The zeros shown are not real sales.",
        }

    square_location_ids = _square_location_ids_for_location(connection, location)
    location_mapped = bool(square_location_ids and SquareLocationMapping.query.join(SquareLocation, SquareLocationMapping.square_location_id == SquareLocation.id).filter(
        SquareLocation.square_connection_id == connection.id,
        SquareLocationMapping.restaurant_location_id == location.id,
    ).count())
    if not square_location_ids:
        square_location_ids = [""]
    raw_summaries = SquareDailySalesSummary.query.filter(
        SquareDailySalesSummary.square_connection_id == connection.id,
        SquareDailySalesSummary.sale_date == business_date,
    ).filter(SquareDailySalesSummary.square_location_id.in_(square_location_ids)).all()
    gross = sum((Decimal(str(summary.gross_amount or 0)) for summary in raw_summaries), start=Decimal("0"))
    discounts = sum((Decimal(str(summary.discount_amount or 0)) for summary in raw_summaries), start=Decimal("0"))
    tax = sum((Decimal(str(summary.tax_amount or 0)) for summary in raw_summaries), start=Decimal("0"))
    tips = sum((Decimal(str(summary.tip_amount or 0)) for summary in raw_summaries), start=Decimal("0"))
    refunds = sum((Decimal(str(summary.refund_amount or 0)) for summary in raw_summaries), start=Decimal("0"))
    net = sum((Decimal(str(summary.net_amount or 0)) for summary in raw_summaries), start=Decimal("0"))
    orders = sum((int(summary.order_count or 0) for summary in raw_summaries), start=0)
    cancelled_orders = sum((int(summary.cancelled_order_count or 0) for summary in raw_summaries), start=0)
    return {
        "squareSynced": bool(connection.last_sync_at),
        "squareStatus": connection.status,
        "squareMerchantId": connection.square_merchant_id,
        "environment": connection.environment,
        "lastSyncAt": connection.last_sync_at.isoformat() if connection.last_sync_at else None,
        "syncStatus": connection.sync_status,
        "syncError": connection.sync_error,
        "locationMapped": location_mapped,
        "squareLocationIds": square_location_ids,
        "grossSales": float(gross),
        "discounts": float(discounts),
        "tax": float(tax),
        "tips": float(tips),
        "refunds": float(refunds),
        "netSales": float(net),
        # Square's net_amount for Flowtally includes tips (gross - discounts + tips). Expose the pre-tip figure
        # additively so reports/exports can label each correctly; netSales stays backward compatible.
        "netSalesIncludesTips": True,
        "netSalesExcludingTips": float(net - tips),
        "orders": orders,
        "cancelledOrders": cancelled_orders,
        **_sales_availability(connection, location_mapped),
    }


def _order_import_covers_day(connection: SquareConnection | None, location: RestaurantLocation, start_at: datetime, end_at: datetime) -> bool:
    """True only when completed order imports verifiably covered the whole business day for every Square location mapped here.

    Shares the evidence rules of Reports' ``_sales_coverage``: a requested import window is capped at the moment the
    import completed (sales after that were never fetched), an import only counts for Square locations already mapped
    to this location when it completed (orders are attributed at import time), and a location with no mapped Square
    location is never covered.
    """
    if connection is None:
        return False
    mapped = {str(v) for v in _square_location_ids_for_location(connection, location) if v}
    if not mapped:
        return False
    mapped_at: dict[str, datetime] = {}
    for square_id, at in (
        db.session.query(SquareLocation.square_location_id, SquareLocationMapping.mapped_at)
        .join(SquareLocationMapping, SquareLocationMapping.square_location_id == SquareLocation.id)
        .filter(SquareLocation.square_connection_id == connection.id, SquareLocationMapping.restaurant_location_id == location.id)
        .all()
    ):
        at = (at.replace(tzinfo=timezone.utc) if at is not None and at.tzinfo is None else at) or datetime.min.replace(tzinfo=timezone.utc)
        mapped_at[str(square_id)] = max(at, mapped_at.get(str(square_id), at))
    # Newest first, no row cap: a covering import must not lose its evidence just because many later imports exist.
    jobs = (
        SquareSyncJob.query.filter_by(square_connection_id=connection.id, job_type="orders", status="completed")
        .order_by(SquareSyncJob.completed_at.desc(), SquareSyncJob.id.desc()).yield_per(200)
    )

    def parse(value: Any) -> datetime | None:
        try:
            parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        except (TypeError, ValueError):
            return None
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)

    covered: set[str] = set()
    for job in jobs:
        cursor = job.cursor_json or {}
        job_start, job_end = parse(cursor.get("startAt")), parse(cursor.get("endAt"))
        completed = job.completed_at
        if completed is not None and completed.tzinfo is None:
            completed = completed.replace(tzinfo=timezone.utc)
        if job_start is None or job_end is None or completed is None:
            continue
        job_end = min(job_end, completed)  # sales after the import ran were not imported
        if job_start > start_at or job_end < end_at:
            continue
        covered |= {str(v) for v in cursor.get("locationIds", []) if str(v) in mapped and mapped_at.get(str(v), completed) <= completed}
        if covered == mapped:  # separate per-location imports of the full day combine
            return True
    return False


def _sales_availability(connection: SquareConnection, location_mapped: bool) -> dict[str, Any]:
    """Additive contract: distinguish "no data can be verified" from a legitimate zero-sales day."""
    reason = None
    if connection.status != "connected":
        reason = "Square is not connected, so sales cannot be verified."
    elif not location_mapped:
        reason = "Map this location to a Square location before sales can be verified."
    elif not connection.last_sync_at:
        reason = "Square has not synced yet, so sales cannot be verified."
    if reason:
        return {"salesStatus": "unavailable", "salesUnavailableReason": reason}
    return {"salesStatus": "available", "salesUnavailableReason": None}



def _money_amount(value: Any) -> Decimal:
    if not isinstance(value, dict):
        return Decimal("0")
    try:
        return Decimal(str(value.get("amount") or 0)) / Decimal("100")
    except (TypeError, ValueError):
        return Decimal("0")


def _cash_reconciliation(connection: SquareConnection | None, location: RestaurantLocation, business_date: date) -> dict[str, Any]:
    """Read bounded, business-day Square cash evidence without inventing totals."""
    unavailable = {"status": "unavailable", "mode": None, "expectedCash": None, "reconciledExpectedCash": None, "openingFloat": None,
        "cashPayments": None, "cashRefunds": None, "paidIn": None, "paidOut": None, "closedCash": None,
        "reason": "Cash drawer or payment read access is temporarily unavailable.", "reconnectRequired": False}
    if connection is None or connection.status != "connected" or str(connection.environment or "").lower() != "production":
        return unavailable
    location_ids = _square_location_ids_for_location(connection, location)
    if not location_ids:
        return {**unavailable, "reason": "Map the Square location before reconciling cash."}
    start_at, end_at = _business_date_bounds(location, business_date)
    query_start = start_at - timedelta(days=1)
    query_end = end_at + timedelta(days=1)
    start_iso = query_start.isoformat().replace("+00:00", "Z")
    end_iso = query_end.isoformat().replace("+00:00", "Z")
    try:
        token = _connection_token(connection)
    except Exception:
        return unavailable
    for square_location_id in location_ids:
        query_base = {"location_id": square_location_id, "begin_time": start_iso, "end_time": end_iso, "limit": "100"}
        shifts: list[dict[str, Any]] = []
        drawer_permission_failed = False
        drawer_temporary_failed = False
        drawer_incomplete = False
        cursor = None
        seen_cursors: set[str] = set()
        try:
            for _ in range(10):
                query = dict(query_base)
                if cursor: query["cursor"] = cursor
                drawer = _square_request("GET", "/v2/cash-drawers/shifts?" + urlencode(query), token=token, stage="daily_close_cash_drawer")
                page = drawer if isinstance(drawer, dict) else {}
                shifts.extend(item for item in (page.get("cash_drawer_shifts") or []) if isinstance(item, dict))
                next_cursor = page.get("cursor")
                if not next_cursor or next_cursor in seen_cursors: break
                seen_cursors.add(next_cursor); cursor = next_cursor
        except SquareRequestError as exc:
            if exc.status_code == 403:
                drawer_permission_failed = True
            else:
                drawer_temporary_failed = True
            shifts = []
        except Exception:
            drawer_temporary_failed = True
            shifts = []
        def parsed(value: Any) -> datetime | None:
            if not value: return None
            try: return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
            except ValueError: return None
        shifts = [s for s in shifts if (opened := parsed(s.get("opened_at"))) and opened <= end_at and (parsed(s.get("ended_at") or s.get("closed_at")) or _now()) >= start_at]
        relevant_shift_count = len(shifts)
        detailed_shifts: list[dict[str, Any]] = []
        for summary in shifts:
            shift_id = summary.get("id")
            if not shift_id:
                continue
            try:
                detail_page = _square_request("GET", f"/v2/cash-drawers/shifts/{shift_id}?" + urlencode({"location_id": square_location_id}), token=token, stage="daily_close_cash_drawer_detail")
                detail = (detail_page or {}).get("cash_drawer_shift") if isinstance(detail_page, dict) else None
                if isinstance(detail, dict):
                    detailed_shifts.append(detail)
                else:
                    drawer_incomplete = True
            except SquareRequestError as exc:
                if exc.status_code == 403:
                    drawer_permission_failed = True
                else:
                    drawer_temporary_failed = True
                drawer_incomplete = True
                continue
            except Exception:
                drawer_temporary_failed = True
                drawer_incomplete = True
                continue
        if len(detailed_shifts) != relevant_shift_count:
            drawer_incomplete = True
        shifts = detailed_shifts
        if shifts and not drawer_incomplete:
            opening = sum((_money_amount(s.get("opened_cash_money")) for s in shifts), Decimal("0"))
            payments = sum((_money_amount(s.get("cash_payment_money")) for s in shifts), Decimal("0"))
            refunds = sum((_money_amount(s.get("cash_refunds_money")) for s in shifts), Decimal("0"))
            paid_in = sum((_money_amount(s.get("cash_paid_in_money")) for s in shifts), Decimal("0"))
            paid_out = sum((_money_amount(s.get("cash_paid_out_money")) for s in shifts), Decimal("0"))
            expected_values = [s.get("expected_cash_money") for s in shifts]
            expected_parts = [(_money_amount(s.get("expected_cash_money")) if s.get("expected_cash_money") is not None else _money_amount(s.get("opened_cash_money")) + _money_amount(s.get("cash_payment_money")) - _money_amount(s.get("cash_refunds_money")) + _money_amount(s.get("cash_paid_in_money")) - _money_amount(s.get("cash_paid_out_money"))) for s in shifts]
            reconciled = [(s, expected) for s, expected in zip(shifts, expected_parts) if s.get("closed_cash_money") is not None]
            reconciled_expected = sum((expected for _, expected in reconciled), Decimal("0")) if reconciled else None
            closed = sum((_money_amount(s.get("closed_cash_money")) for s, _ in reconciled), Decimal("0")) if reconciled else None
            expected = reconciled_expected
            expected_all = sum(expected_parts, Decimal("0"))  # every shift of the day, open or closed
            basis = "square_expected_cash" if all(value is not None for value in expected_values) else "mixed" if any(value is not None for value in expected_values) else "calculated_drawer_cash"
            possible_matches: list[dict[str, Any]] = []
            for shift, shift_expected in reconciled:
                shift_id = shift.get("id")
                if not shift_id or closed is None or expected is None: continue
                try:
                    event_cursor = None; event_seen: set[str] = set()
                    for _ in range(10):
                        event_query = {"limit": "100"}
                        if event_cursor: event_query["cursor"] = event_cursor
                        event_query["location_id"] = square_location_id
                        event_page = _square_request("GET", f"/v2/cash-drawers/shifts/{shift_id}/events?" + urlencode(event_query), token=token, stage="daily_close_cash_events")
                        for event in (event_page or {}).get("cash_drawer_shift_events", []):
                            event_type = str(event.get("event_type") or "").upper()
                            if event_type not in {"CASH_TENDER_PAYMENT", "CASH_TENDER_CANCELLED_PAYMENT", "CASH_TENDER_REFUND", "PAID_IN", "PAID_OUT"}: continue
                            money = event.get("event_money") or event.get("cash_payment_money") or event.get("cash_paid_in_money") or event.get("cash_paid_out_money") or event.get("amount_money")
                            amount = _money_amount(money)
                            if amount == 0: continue
                            possible_matches.append({"type": event_type, "amount": float(amount), "createdAt": event.get("created_at"), "description": event.get("description") or event_type.replace("_", " ").title(), "differenceFromVariance": float(abs(amount - abs(_money_amount(shift.get("closed_cash_money")) - shift_expected))), "shiftId": shift_id})
                        next_cursor = (event_page or {}).get("cursor")
                        if not next_cursor or next_cursor in event_seen: break
                        event_seen.add(next_cursor); event_cursor = next_cursor
                except Exception: continue
            possible_matches.sort(key=lambda item: (round(item["differenceFromVariance"], 2), str(item.get("createdAt") or ""), str(item.get("shiftId") or ""), str(item.get("type") or "")))
            reconciled_count = len(reconciled)
            open_count = sum(1 for s in shifts if str(s.get("state") or "").upper() == "OPEN")
            # Owner policy: expected cash is verified only when every relevant shift is closed and carries Square's closed
            # count. A partly observed drawer (open, or closed without a count) yields no expected cash, so no variance.
            expected_cash_verified = bool(shifts) and open_count == 0 and reconciled_count == len(shifts)
            expected_cash_reason = None if expected_cash_verified else (
                "A Square cash drawer is still open for this business date. Expected cash can be verified once every drawer is closed."
                if open_count
                else "Square has not provided a closed-drawer count for every cash drawer shift, so expected cash is not verified."
            )
            return {"status": "available", "mode": "drawer_shift", "basis": basis, "capturedAt": _now().isoformat(), "expectedCash": float(expected_all) if expected_cash_verified else None, "partialExpectedCash": None if expected_cash_verified else float(expected_all), "expectedCashComplete": expected_cash_verified, "expectedCashUnavailableReason": expected_cash_reason, "reconciledExpectedCash": float(reconciled_expected) if reconciled_expected is not None else None, "openingFloat": float(opening), "cashPayments": float(payments), "cashRefunds": float(refunds), "paidIn": float(paid_in), "paidOut": float(paid_out), "closedCash": float(closed) if closed is not None else None, "providerClosedCash": float(closed) if closed is not None else None, "providerOverShort": float(closed - expected) if closed is not None and expected is not None else None, "possibleMatches": possible_matches[:5], "shiftCount": len(shifts), "reconciledShiftCount": reconciled_count, "unreconciledShiftCount": len(shifts) - reconciled_count, "openShiftCount": open_count, "closedShiftCount": reconciled_count, "shifts": [{"id": s.get("id"), "state": s.get("state"), "openedAt": s.get("opened_at"), "closedAt": s.get("closed_at"), "expectedCash": float(_money_amount(s.get("expected_cash_money"))) if s.get("expected_cash_money") is not None else None, "closedCash": float(_money_amount(s.get("closed_cash_money"))) if s.get("closed_cash_money") is not None else None} for s in shifts], "reconnectRequired": False}
        payments: list[dict[str, Any]] = []
        cursor = None; seen_cursors = set(); payments_ok = False
        payment_query_base = {"location_id": square_location_id, "begin_time": start_at.isoformat().replace("+00:00", "Z"), "end_time": end_at.isoformat().replace("+00:00", "Z"), "limit": "100"}
        try:
            for _ in range(10):
                query = dict(payment_query_base)
                if cursor: query["cursor"] = cursor
                response = _square_request("GET", "/v2/payments?" + urlencode(query), token=token, stage="daily_close_cash_payments")
                payments_ok = True; page = response if isinstance(response, dict) else {}
                payments.extend(item for item in (page.get("payments") or []) if isinstance(item, dict))
                next_cursor = page.get("cursor")
                if not next_cursor or next_cursor in seen_cursors: break
                seen_cursors.add(next_cursor); cursor = next_cursor
        except SquareRequestError as exc:
            if exc.status_code == 403:
                return {**unavailable, "reason": "Square access does not include payments read permission.", "reconnectRequired": True}
            payments_ok = False
        except Exception:
            payments_ok = False
        if payments_ok:
            cash = [p for p in payments if str(p.get("status") or "").upper() == "COMPLETED" and str(p.get("source_type") or "").upper() == "CASH"]
            cash_payments = sum((_money_amount(p.get("total_money")) for p in cash), Decimal("0"))
            refunds = sum((_money_amount(p.get("refunded_money")) for p in cash), Decimal("0"))
            if drawer_permission_failed:
                drawer_reason = "Reconnect Square to enable full cash drawer reconciliation."
                reconnect_required = True
            elif drawer_temporary_failed or drawer_incomplete:
                drawer_reason = "Cash drawer data is temporarily unavailable."
                reconnect_required = False
            else:
                drawer_reason = None
                reconnect_required = False
            return {"status": "available", "mode": "payments", "basis": "cash_payments", "capturedAt": _now().isoformat(), "expectedCash": None, "expectedCashTakings": float(max(Decimal("0"), cash_payments - refunds)), "openingFloat": None, "cashPayments": float(cash_payments), "cashRefunds": float(refunds), "paidIn": None, "paidOut": None, "closedCash": None, "paymentCount": len(cash), "reason": drawer_reason, "reconnectRequired": reconnect_required}
    return unavailable

def _inventory_value(location_id: int) -> float:
    total = sum(
        (Decimal(str(item.current_on_hand or 0)) * Decimal(str(item.average_unit_cost or 0)) for item in InventoryItem.query.filter_by(location_id=location_id, active=True).all()),
        start=Decimal("0"),
    )
    return float(total.quantize(Decimal("0.01")))


def _daily_close_usage(organization, location: RestaurantLocation, business_date: date, connection: SquareConnection | None) -> dict[str, Any]:
    start_at, end_at = _business_date_bounds(location, business_date)
    if connection is None:
        return {
            "period": {"startAt": start_at.isoformat().replace("+00:00", "Z"), "endAt": end_at.isoformat().replace("+00:00", "Z")},
            "coverage": {
                "totalSoldUnits": 0,
                "mappedSoldUnits": 0,
                "calculableSoldUnits": 0,
                "excludedUnmappedUnits": 0,
                "excludedIncompleteUnits": 0,
                "excludedCancelledUnits": 0,
                "mappedSalesCoveragePercent": 0,
                "calculableSalesCoveragePercent": 0,
                "mappedVariationCount": 0,
                "unmappedVariationCount": 0,
            },
            "ingredientUsage": [],
            "totals": {"theoreticalUsage": 0, "actualUsage": None, "discrepancy": None, "discrepancyPercent": None},
            "contributingMenuItems": [],
            "unmappedVariations": [],
            "warnings": ["Square is not connected."],
        }
    return _build_square_usage_report(organization, connection, location=location, start_at=start_at, end_at=end_at)


def _physical_usage_matches_period(usage: dict[str, Any], start_at: datetime, end_at: datetime) -> bool:
    rows = [row for row in usage.get("ingredientUsage", []) if row.get("actualUsage") is not None]
    if not rows:
        return False
    def parse(value: Any) -> datetime | None:
        if not value:
            return None
        try:
            return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        except ValueError:
            return None
    for row in rows:
        basis = row.get("actualUsageBasis") or {}
        opening = parse(basis.get("openingCountCompletedAt"))
        closing = parse(basis.get("closingCountCompletedAt"))
        if opening is None or closing is None or opening != start_at or closing != end_at or closing <= opening:
            return False
    return True


def _daily_close_exceptions(connection: SquareConnection | None, summary: dict[str, Any], usage: dict[str, Any], period_matches: bool = True) -> list[str]:
    exceptions: list[str] = []
    if connection is None or not connection.last_sync_at:
        exceptions.append("Square not synced.")
    if connection is not None and not summary["locationMapped"]:
        exceptions.append("Square location unmapped.")
    if connection is not None and connection.sync_status == "error":
        exceptions.append("Square sync failure.")
    if usage.get("coverage", {}).get("unmappedVariationCount", 0) > 0:
        exceptions.append("Sold Square variation unmapped.")
    if any(item.get("warnings") for item in usage.get("contributingMenuItems", [])):
        exceptions.extend(sorted({warning for item in usage.get("contributingMenuItems", []) for warning in item.get("warnings", []) if "recipe" in warning.lower()}))
    # Missing physical counts make actual usage unavailable, but are not a
    # recipe or mapping defect. Only surface warnings that describe a real
    # mapping/recipe problem as a mapping exception.
    mapping_warnings = [
        warning
        for row in usage.get("ingredientUsage", [])
        for warning in (row.get("warnings") or [])
        if "stock count" not in warning.lower()
    ]
    if mapping_warnings:
        exceptions.append("Recipe or inventory mapping gaps exist.")
    ingredient_rows = usage.get("ingredientUsage", [])
    if period_matches and any(
        row.get("actualUsage") is not None
        and
        row.get("discrepancyPercent") is not None
        and abs(float(row["discrepancyPercent"])) >= float(VARIANCE_ALERT_PERCENT)
        for row in ingredient_rows
    ):
        exceptions.append("Material usage variance exceeds threshold.")
    if summary["refunds"] or summary["cancelledOrders"]:
        exceptions.append("Refunds/cancellations present.")
    return list(dict.fromkeys(exceptions))



def _attention_items(summary: dict[str, Any], usage: dict[str, Any], location: RestaurantLocation, period_matches: bool = True) -> list[dict[str, Any]]:
    period = usage.get("period") or {}
    start_at = str(period.get("startAt") or "")
    end_at = str(period.get("endAt") or "")
    usage_href = f"/app/inventory?view=usage&locationId={location.id}&startAt={urlencode({'x': start_at})[2:]}&endAt={urlencode({'x': end_at})[2:]}"
    items: list[dict[str, Any]] = []
    if usage.get("coverage", {}).get("unmappedVariationCount", 0) > 0:
        items.append({"type": "unmapped_square_sales", "title": "Unmapped Square sales", "severity": "warning", "href": "/app/square", "detail": "Map sold Square variations before relying on recipe usage."})
    for row in usage.get("ingredientUsage", []) if period_matches else []:
        discrepancy = row.get("discrepancy")
        percent = row.get("discrepancyPercent")
        if discrepancy is None or percent is None or abs(float(percent)) < float(VARIANCE_ALERT_PERCENT):
            continue
        direction = "over" if float(discrepancy) > 0 else "under"
        items.append({"type": "usage_variance", "title": f"{row.get('inventoryItemName') or 'Item'} usage {direction}", "severity": "warning", "href": usage_href, "detail": f"{abs(float(discrepancy)):g} {row.get('unit') or ''} {direction} expected."})
    if summary.get("refunds") or summary.get("cancelledOrders"):
        items.append({"type": "sales_exceptions", "title": "Refunds or cancellations", "severity": "info", "href": "/app/square", "detail": "Review finalized Square sales before completing the close."})
    return items

def _location_uses_clover(organization_id: int, location: RestaurantLocation) -> bool:
    """True only when Clover is the sole active POS for this location (one provider per location).

    A location with no active provider, or with Square active, keeps the existing Square path unchanged.
    """
    return (
        other_active_provider(location.id, organization_id, PosProvider.SQUARE) == PosProvider.CLOVER
        and other_active_provider(location.id, organization_id, PosProvider.CLOVER) is None
    )


def _completion_eligibility(connection: SquareConnection | None, summary: dict[str, Any]) -> dict[str, Any]:
    """Server-side finalization gate. A connected POS whose sales for the day are unverified (not synced,
    unmapped, stale or partially imported) must be resolved before the close is frozen. Confirmed zero-sales
    days (salesStatus available) and tenants without a connected POS remain finalizable. No override policy
    exists until the owner decides one."""
    blockers: list[dict[str, str]] = []
    if connection is not None and connection.status == "connected" and summary.get("salesStatus") == "unavailable":
        reason = str(summary.get("salesUnavailableReason") or "Sales for this business date could not be verified.")
        blockers.append({"code": "sales_unverified", "message": "Sales not verified: " + reason})
    return {"eligible": not blockers, "blockers": blockers}


def _daily_close_snapshot(organization, location: RestaurantLocation, business_date: date) -> tuple[dict[str, Any], dict[str, Any], list[str], SquareConnection | None]:
    snapshot, usage, exceptions, connection = _build_daily_close_snapshot(organization, location, business_date)
    return _attach_negative_stock(snapshot, organization.id, location.id), usage, exceptions, connection


def _attach_negative_stock(snapshot: dict[str, Any], organization_id: int, location_id: int) -> dict[str, Any]:
    """Show POS-caused negative on-hand (#199 Option A) without touching variance, usage, cash or cost figures.

    Added only when an item is actually below zero, so closes without negative stock are unchanged.
    """
    summary = negative_stock_summary(organization_id, location_id)
    if not summary["count"]:
        return snapshot
    snapshot["negativeStock"] = summary
    snapshot["attentionItems"] = [*(snapshot.get("attentionItems") or []), negative_stock_attention_item(summary)]
    if snapshot.get("healthStatus") in {"Ready", "Reconciled"}:
        snapshot["healthStatus"] = "Ready with warnings"
    return snapshot


def _build_daily_close_snapshot(organization, location: RestaurantLocation, business_date: date) -> tuple[dict[str, Any], dict[str, Any], list[str], SquareConnection | None]:
    start_at, end_at = _business_date_bounds(location, business_date)
    if _location_uses_clover(organization.id, location):
        return build_clover_snapshot(organization, location, business_date, start_at=start_at, end_at=end_at, inventory_value=_inventory_value(location.id))
    connection = _connection_for_organization(organization.id)
    freshness = ensure_square_orders_fresh(
        organization,
        connection,
        start_at=start_at,
        end_at=end_at,
        restaurant_location_id=location.id,
    )
    summary = _sales_summary_for_day(connection, location, business_date)
    summary["freshness"] = freshness
    if summary.get("salesStatus") == "available" and str((freshness or {}).get("state")) == "current" and not _order_import_covers_day(connection, location, start_at, end_at):
        summary["salesStatus"] = "unavailable"
        summary["salesUnavailableReason"] = "Orders for this business date have not been imported from Square yet, so sales cannot be confirmed."
    if summary.get("salesStatus") == "available" and str((freshness or {}).get("state")) != "current":
        # Order-sync evidence is required: a location/catalog sync alone, or an in-progress/failed order import, is not verified sales data.
        summary["salesStatus"] = "unavailable"
        summary["salesUnavailableReason"] = "Square orders have not been verified as up to date yet (" + str((freshness or {}).get("state") or "unknown") + "), so sales cannot be confirmed."
    usage = _daily_close_usage(organization, location, business_date, connection)
    period_start, period_end = _business_date_bounds(location, business_date)
    period_matches = _physical_usage_matches_period(usage, period_start, period_end)
    if not period_matches:
        usage = {
            **usage,
            "ingredientUsage": [
                {**row, "actualUsage": None, "discrepancy": None, "discrepancyPercent": None}
                for row in usage.get("ingredientUsage", [])
            ],
            "totals": {
                **(usage.get("totals") or {}),
                "actualUsage": None,
                "discrepancy": None,
                "discrepancyPercent": None,
            },
        }
    usage_units = {str(row.get("unit") or "").strip() for row in usage.get("ingredientUsage", []) if row.get("unit") }
    if len(usage_units) > 1:
        # Totals across kg, L, each, etc. are not a meaningful Daily Close
        # quantity. Keep detailed per-item rows, but make aggregate
        # reconciliation unavailable unless all rows share one unit.
        usage = {
            **usage,
            "totals": {
                **(usage.get("totals") or {}),
                "theoreticalUsage": None,
                "actualUsage": None,
                "discrepancy": None,
                "discrepancyPercent": None,
            },
        }
    exceptions = _daily_close_exceptions(connection, summary, usage, period_matches)
    attention_items = _attention_items(summary, usage, location, period_matches)
    completion = _completion_eligibility(connection, summary)
    for blocker in completion["blockers"]:
        exceptions.insert(0, blocker["message"])
        attention_items.insert(0, {"type": blocker["code"], "title": "Sales not verified", "severity": "error", "href": "/app/square", "detail": blocker["message"]})
    actual_usage = usage.get("totals", {}).get("actualUsage")
    theoretical_usage = usage.get("totals", {}).get("theoreticalUsage") or 0
    discrepancy = usage.get("totals", {}).get("discrepancy")
    discrepancy_percent = usage.get("totals", {}).get("discrepancyPercent")
    cash_reconciliation = _cash_reconciliation(connection, location, business_date)
    # Square's own closed-drawer variance is provider evidence. The primary variance is the staff count
    # minus verified expected cash and is computed in _merge_manual_reconciliation.
    if cash_reconciliation.get("providerOverShort") is not None and abs(float(cash_reconciliation["providerOverShort"])) >= 0.01:
        amount = float(cash_reconciliation["providerOverShort"])
        direction = "over" if amount > 0 else "short"
        exceptions.append(f"Square cash drawer {direction}.")
        attention_items.append({"type": "provider_cash_variance", "title": f"Square reports the cash drawer {direction}", "severity": "warning", "detail": f"${abs(amount):.2f} {direction} per Square"})
    waste_events = InventoryWasteEvent.query.filter(
        InventoryWasteEvent.organization_id == organization.id,
        InventoryWasteEvent.location_id == location.id,
        InventoryWasteEvent.occurred_at >= start_at,
        InventoryWasteEvent.occurred_at <= end_at,
    ).all()
    waste_quantity = sum((Decimal(str(event.quantity or 0)) for event in waste_events), start=Decimal("0"))
    waste_cost = sum((Decimal(str(event.total_cost or 0)) for event in waste_events), start=Decimal("0"))
    movements = InventoryMovement.query.filter(
        InventoryMovement.organization_id == organization.id,
        InventoryMovement.location_id == location.id,
        InventoryMovement.created_at >= start_at,
        InventoryMovement.created_at <= end_at,
    ).all()
    other_adjustment_quantity = sum(
        (Decimal(str(movement.quantity_delta or 0)) for movement in movements if movement.source_type not in {"inventory waste", "invoice receipt", "stock count reconciliation"} | POS_SALE_SOURCE_TYPES),
        start=Decimal("0"),
    )
    physical_count_correction = sum(
        (Decimal(str(movement.quantity_delta or 0)) for movement in movements if movement.source_type == "stock count reconciliation"),
        start=Decimal("0"),
    )
    variance_value = 0.0
    for row in usage.get("ingredientUsage", []):
        if row.get("discrepancy") is None:
            continue
        item = InventoryItem.query.filter_by(id=row["inventoryItemId"], organization_id=organization.id, location_id=location.id).first()
        if item is None or item.average_unit_cost is None:
            continue
        variance_value += float(Decimal(str(row["discrepancy"])) * Decimal(str(item.average_unit_cost)))
    health_status = "Incomplete"
    if connection is None or connection.status != "connected":
        health_status = "Ready with warnings" if theoretical_usage or summary["orders"] else "Incomplete"
    elif not completion["eligible"]:
        health_status = "Incomplete"
    elif exceptions:
        health_status = "Ready with warnings"
    elif actual_usage is None:
        health_status = "Ready"
    else:
        health_status = "Reconciled"
    snapshot = {
        "healthStatus": health_status,
        "inventoryValue": _inventory_value(location.id),
        "sales": summary,
        "usage": {
            "period": usage.get("period"),
            "coverage": usage.get("coverage"),
            "totals": usage.get("totals"),
            "contributingMenuItems": usage.get("contributingMenuItems"),
            "unmappedVariations": usage.get("unmappedVariations"),
            "ingredientUsage": usage.get("ingredientUsage"),
        },
        "variance": {
            "quantity": discrepancy,
            "percent": discrepancy_percent,
            "value": round(variance_value, 2),
        },
        "reconciliation": {
            "theoreticalPosUsage": theoretical_usage,
            "recordedWasteQuantity": float(waste_quantity),
            "recordedWasteCost": float(waste_cost.quantize(Decimal("0.01"))),
            "otherAdjustmentQuantity": float(other_adjustment_quantity),
            "physicalCountCorrectionQuantity": float(physical_count_correction),
            "unexplainedVarianceQuantity": discrepancy,
        },
        "square": summary,
        "cashReconciliation": cash_reconciliation,
        "attentionItems": attention_items,
        "manualReconciliation": {},
        "readyToFinalize": completion["eligible"],
        "completion": completion,
    }
    snapshot = _merge_manual_reconciliation(snapshot, None)  # always expose the variance status fields
    return snapshot, usage, exceptions, connection


def _merge_manual_reconciliation(snapshot: dict[str, Any], session_record: DailyCloseSession | None, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    base_health = snapshot.get("healthStatus")
    manual = dict(snapshot.get("manualReconciliation") or {})
    if session_record is not None:
        stored = (session_record.summary_snapshot_json or {}).get("manualReconciliation") or {}
        if isinstance(stored, dict): manual.update(stored)
    reconciliation = payload.get("reconciliation") if isinstance(payload, dict) else None
    if isinstance(reconciliation, dict) and "countedCash" in reconciliation:
        raw = reconciliation.get("countedCash")
        if raw in {None, ""}: manual.pop("countedCash", None)
        else:
            try: counted = float(raw)
            except (TypeError, ValueError): counted = None
            if counted is not None and counted >= 0: manual["countedCash"] = counted
    manual.pop("baseHealthStatus", None)
    snapshot["manualReconciliation"] = manual
    cash = dict(snapshot.get("cashReconciliation") or {})
    cash.pop("overShort", None)
    counted = manual.get("countedCash")
    expected = cash.get("expectedCash")
    provider_closed = cash.get("providerClosedCash", cash.get("closedCash"))
    if counted is not None:
        cash["countedCash"] = counted
    else:
        cash.pop("countedCash", None)
    # Owner policy: variance = staff-counted cash minus verified expected cash. Never invented, never assumed zero.
    if counted is not None and expected is not None:
        cash["overShort"] = float((Decimal(str(counted)) - Decimal(str(expected))).quantize(Decimal("0.01")))
        cash["varianceStatus"] = "available"
        cash.pop("varianceUnavailableReason", None)
    else:
        cash["overShort"] = None
        cash["varianceStatus"] = "unavailable"
        cash["varianceUnavailableReason"] = (
            (cash.get("expectedCashUnavailableReason") or cash.get("reason") or "Expected cash could not be verified from Square for this business date.")
            if expected is None
            else "Enter the physically counted cash to calculate the variance."
        )
    # Square's closed-drawer count stays separate provider evidence; show any disagreement with the staff count.
    comparable = provider_closed is not None and not int(cash.get("unreconciledShiftCount") or 0)
    if counted is not None and comparable:
        difference = float((Decimal(str(counted)) - Decimal(str(provider_closed))).quantize(Decimal("0.01")))
        cash["providerCountDifference"] = difference
        cash["providerCountDisagrees"] = abs(difference) >= 0.01
    else:
        cash.pop("providerCountDifference", None)
        cash["providerCountDisagrees"] = False
    snapshot["cashReconciliation"] = cash
    attention = [item for item in (snapshot.get("attentionItems") or []) if item.get("type") not in {"cash_variance", "cash_count_disagreement"}]
    cash_warning = any(item.get("type") == "provider_cash_variance" for item in attention)
    if cash.get("overShort") is not None and abs(float(cash["overShort"])) >= 0.01:
        amount = float(cash["overShort"])
        direction = "over" if amount > 0 else "short"
        attention.append({"type": "cash_variance", "title": f"Cash drawer {direction}", "severity": "warning", "detail": f"${abs(amount):.2f} {direction}"})
        cash_warning = True
    if cash.get("providerCountDisagrees"):
        diff = float(cash["providerCountDifference"])
        attention.append({
            "type": "cash_count_disagreement", "title": "Staff count differs from Square's drawer count", "severity": "warning",
            "detail": f"Staff counted ${float(counted):.2f}; Square reported ${float(provider_closed):.2f} ({'+' if diff > 0 else '-'}${abs(diff):.2f})",
        })
        cash_warning = True
    snapshot["attentionItems"] = attention
    if cash_warning:
        if snapshot.get("healthStatus") in {"Ready", "Reconciled"}:
            snapshot["healthStatus"] = "Ready with warnings"
    elif base_health is not None:
        snapshot["healthStatus"] = base_health
    elif not attention and snapshot.get("healthStatus") == "Ready with warnings":
        snapshot["healthStatus"] = "Ready"
    return snapshot


def _stored_session_snapshot(session_record: DailyCloseSession, snapshot: dict[str, Any], usage: dict[str, Any], exceptions: list[str]) -> tuple[dict[str, Any], dict[str, Any], list[str]]:
    if session_record.status != "COMPLETED":
        return snapshot, usage, exceptions
    return (
        dict(session_record.summary_snapshot_json or snapshot),
        dict(session_record.usage_snapshot_json or usage),
        list(session_record.exceptions_snapshot_json or exceptions),
    )


def _serialize_session_with_snapshot(session_record: DailyCloseSession, snapshot: dict[str, Any]) -> dict[str, Any]:
    payload = serialize_daily_close_session(session_record)
    payload["currentSnapshot"] = snapshot
    return payload


def _require_daily_close_access():
    if not current_user.is_authenticated:
        return json_error("Authentication required.", 401)
    organization, membership, locations = get_current_organization_bundle()
    if organization is None or membership is None or not locations:
        return json_error("No pilot organization is available for the current account.", 404)
    if not organization_is_operational(organization):
        return json_error("This organization is not ready for operational access yet.", 403)
    if not organization_has_enabled_module(organization.id, "DAILY_CLOSE"):
        return json_error("This organization does not have access to that module yet.", 403)
    return organization, membership, locations


@bp.get("/api/pilot/daily-close")
@login_required
def daily_close():
    context = _require_daily_close_access()
    if isinstance(context, tuple) and len(context) == 2 and hasattr(context[0], "status_code"):
        return context
    organization, membership, locations = context
    location = _selected_location(organization.id, locations)
    if location is None:
        return json_error("Choose a location first.", 404)
    business_date = _business_date_for_location(location)
    session_record = DailyCloseSession.query.filter_by(organization_id=organization.id, location_id=location.id, business_date=business_date).first()
    snapshot, usage, exceptions, connection = _daily_close_snapshot(organization, location, business_date)
    if session_record is not None:
        snapshot = _merge_manual_reconciliation(snapshot, session_record)
        snapshot, usage, exceptions = _stored_session_snapshot(session_record, snapshot, usage, exceptions)
    history = [
        _serialize_session_with_snapshot(record, snapshot if record.status != "COMPLETED" else dict(record.summary_snapshot_json or {}))
        for record in DailyCloseSession.query.filter_by(organization_id=organization.id, location_id=location.id).order_by(DailyCloseSession.business_date.desc(), DailyCloseSession.id.desc()).all()
    ]
    return jsonify(
        {
            "session": _serialize_session_with_snapshot(session_record, snapshot) if session_record else None,
            # Keys appear only once a completed close has been corrected (absent = never corrected).
            **(_correction_payload(session_record, only_if_corrected=True) if session_record is not None else {}),
            "snapshot": snapshot,
            "usage": usage,
            "exceptions": exceptions,
            "history": history,
            "location": {"id": location.id, "name": location.name, "timezone": location.timezone},
            "businessDate": business_date.isoformat(),
            "square": snapshot.get("square"),
        }
    ), 200


@bp.post("/api/pilot/daily-close")
@login_required
def open_daily_close():
    context = _require_daily_close_access()
    if isinstance(context, tuple) and len(context) == 2 and hasattr(context[0], "status_code"):
        return context
    organization, membership, locations = context
    payload = request.get_json(silent=True) or {}
    raw_location_id = payload.get("locationId")
    raw_business_date = payload.get("businessDate")
    try:
        location_id = int(raw_location_id)
    except (TypeError, ValueError):
        return json_error("Location id is required.", 400)
    location = next((entry for entry in locations if entry.id == location_id), None)
    if location is None:
        return json_error("Restaurant location not found.", 404)
    try:
        business_date = date.fromisoformat(str(raw_business_date))
    except (TypeError, ValueError):
        business_date = _business_date_for_location(location)
    session_record = DailyCloseSession.query.filter_by(organization_id=organization.id, location_id=location.id, business_date=business_date).first()
    if session_record is None:
        session_record = DailyCloseSession(
            organization_id=organization.id,
            location_id=location.id,
            business_date=business_date,
            status="DRAFT",
            notes="",
            summary_snapshot_json={},
            usage_snapshot_json={},
            exceptions_snapshot_json=[],
            created_by_user_id=current_user.id,
        )
        db.session.add(session_record)
        db.session.flush()
    snapshot, usage, exceptions, _ = _daily_close_snapshot(organization, location, business_date)
    snapshot = _merge_manual_reconciliation(snapshot, session_record)
    if session_record.status != "COMPLETED":
        session_record.summary_snapshot_json = snapshot
        session_record.usage_snapshot_json = usage
        session_record.exceptions_snapshot_json = exceptions
    db.session.commit()
    snapshot, usage, exceptions = _stored_session_snapshot(session_record, snapshot, usage, exceptions)
    history = [
        _serialize_session_with_snapshot(record, snapshot if record.status != "COMPLETED" else dict(record.summary_snapshot_json or {}))
        for record in DailyCloseSession.query.filter_by(organization_id=organization.id, location_id=location.id).order_by(DailyCloseSession.business_date.desc(), DailyCloseSession.id.desc()).all()
    ]
    return jsonify(
        {
            "session": _serialize_session_with_snapshot(session_record, snapshot),
            "snapshot": snapshot,
            "usage": usage,
            "exceptions": exceptions,
            "history": history,
            "location": {"id": location.id, "name": location.name, "timezone": location.timezone},
            "businessDate": business_date.isoformat(),
            "square": snapshot.get("square"),
        }
    ), 200


@bp.post("/api/pilot/daily-close/<int:session_id>/sync-sales")
@login_required
def sync_daily_close_sales(session_id: int):
    context = _require_daily_close_access()
    if isinstance(context, tuple) and len(context) == 2 and hasattr(context[0], "status_code"):
        return context
    organization, membership, locations = context
    payload = request.get_json(silent=True) or {}
    session_record = DailyCloseSession.query.filter_by(id=session_id, organization_id=organization.id).first()
    if session_record is None:
        return json_error("Daily close session not found.", 404)
    if session_record.status == "COMPLETED":
        return json_error("Completed daily closes are read-only.", 409)
    location = next((entry for entry in locations if entry.id == session_record.location_id), None)
    if location is None:
        return json_error("Restaurant location not found.", 404)
    if _location_uses_clover(organization.id, location):
        return json_error("Clover sales are read from the orders already fetched in Clover settings; there is nothing to sync from Daily Close.", 409)
    connection = _connection_for_organization(organization.id)
    if connection is None:
        return json_error("Square is not connected.", 409)
    square_location_ids = _square_location_ids_for_location(connection, location)
    if not square_location_ids:
        return json_error("Map Square locations before syncing sales.", 409)
    raw_business_date = payload.get("businessDate")
    try:
        business_date = date.fromisoformat(str(raw_business_date)) if raw_business_date else session_record.business_date
    except (TypeError, ValueError):
        business_date = session_record.business_date
    start_at, end_at = _business_date_bounds(location, business_date)
    try:
        sync_square_orders_for_range(
            organization,
            connection,
            start_at=start_at,
            end_at=end_at,
            location_ids=square_location_ids,
        )
    except RuntimeError as exc:
        return json_error(str(exc), 400)
    snapshot, usage, exceptions, _ = _daily_close_snapshot(organization, location, session_record.business_date)
    snapshot = _merge_manual_reconciliation(snapshot, session_record)
    session_record.summary_snapshot_json = snapshot
    session_record.usage_snapshot_json = usage
    session_record.exceptions_snapshot_json = exceptions
    db.session.commit()
    history = [
        _serialize_session_with_snapshot(record, snapshot if record.status != "COMPLETED" else dict(record.summary_snapshot_json or {}))
        for record in DailyCloseSession.query.filter_by(organization_id=organization.id, location_id=session_record.location_id).order_by(DailyCloseSession.business_date.desc(), DailyCloseSession.id.desc()).all()
    ]
    return jsonify(
        {
            "session": _serialize_session_with_snapshot(session_record, snapshot),
            "snapshot": snapshot,
            "usage": usage,
            "exceptions": exceptions,
            "history": history,
            "location": {"id": location.id, "name": location.name, "timezone": location.timezone},
            "businessDate": session_record.business_date.isoformat(),
            "square": snapshot.get("square"),
        }
    ), 200


@bp.patch("/api/pilot/daily-close/<int:session_id>")
@login_required
def update_daily_close(session_id: int):
    context = _require_daily_close_access()
    if isinstance(context, tuple) and len(context) == 2 and hasattr(context[0], "status_code"):
        return context
    organization, membership, locations = context
    payload = request.get_json(silent=True) or {}
    session_record = DailyCloseSession.query.filter_by(id=session_id, organization_id=organization.id).first()
    if session_record is None:
        return json_error("Daily close session not found.", 404)
    if session_record.status == "COMPLETED":
        return json_error("Completed daily closes are read-only.", 409)
    session_record.notes = str(payload.get("notes") or "").strip()
    location = next((entry for entry in locations if entry.id == session_record.location_id), None)
    if location is None:
        return json_error("Restaurant location not found.", 404)
    snapshot, usage, exceptions, _ = _daily_close_snapshot(organization, location, session_record.business_date)
    snapshot = _merge_manual_reconciliation(snapshot, session_record, payload)
    session_record.summary_snapshot_json = snapshot
    session_record.usage_snapshot_json = usage
    session_record.exceptions_snapshot_json = exceptions
    try:
        db.session.commit()
    except Exception:
        db.session.rollback()
        raise
    return jsonify(
        {
            "session": _serialize_session_with_snapshot(session_record, snapshot),
            "snapshot": snapshot,
            "usage": usage,
            "exceptions": exceptions,
            "history": [
                _serialize_session_with_snapshot(record, snapshot if record.status != "COMPLETED" else dict(record.summary_snapshot_json or {}))
                for record in DailyCloseSession.query.filter_by(organization_id=organization.id, location_id=session_record.location_id).order_by(DailyCloseSession.business_date.desc(), DailyCloseSession.id.desc()).all()
            ],
            "location": {"id": location.id, "name": location.name, "timezone": location.timezone},
            "businessDate": session_record.business_date.isoformat(),
            "square": snapshot.get("square"),
        }
    ), 200


@bp.post("/api/pilot/daily-close/<int:session_id>/finalize")
@login_required
def finalize_daily_close(session_id: int):
    context = _require_daily_close_access()
    if isinstance(context, tuple) and len(context) == 2 and hasattr(context[0], "status_code"):
        return context
    organization, membership, locations = context
    session_record = DailyCloseSession.query.filter_by(id=session_id, organization_id=organization.id).first()
    if session_record is None:
        return json_error("Daily close session not found.", 404)
    if session_record.status == "COMPLETED":
        return json_error("Completed daily closes are read-only.", 409)
    location = next((entry for entry in locations if entry.id == session_record.location_id), None)
    if location is None:
        return json_error("Restaurant location not found.", 404)
    snapshot, usage, exceptions, _ = _daily_close_snapshot(organization, location, session_record.business_date)
    completion = snapshot.get("completion") or {"eligible": True, "blockers": []}
    if not completion["eligible"]:
        response, status = json_error(completion["blockers"][0]["message"], 409, code=completion["blockers"][0]["code"])
        body = response.get_json()
        body["completion"] = completion
        return jsonify(body), status
    # Preserve verified cash evidence: if Square cannot be read now but the draft already held verified
    # expected cash, keep that evidence (flagged) instead of silently dropping it from the frozen record.
    stored_cash = (session_record.summary_snapshot_json or {}).get("cashReconciliation") or {}
    fresh_cash = snapshot.get("cashReconciliation") or {}
    # Only when the read failed (not when Square answered with a still-open or uncounted drawer): that answer is current.
    # Clover reads local stored orders, so a missing figure there is current truth, never a failed read to paper over.
    if snapshot.get("provider") != "clover" and fresh_cash.get("expectedCash") is None and fresh_cash.get("mode") != "drawer_shift" and stored_cash.get("expectedCash") is not None:
        snapshot["cashReconciliation"] = {**stored_cash, "carriedFromDraft": True, "carriedFromDraftReason": fresh_cash.get("reason")}
    # Keep the manually counted cash and its variance in the frozen record, as update and sync do.
    snapshot = _merge_manual_reconciliation(snapshot, session_record)
    session_record.status = "COMPLETED"
    session_record.summary_snapshot_json = snapshot
    session_record.usage_snapshot_json = usage
    session_record.exceptions_snapshot_json = exceptions
    session_record.completed_at = _now()
    session_record.completed_by_user_id = current_user.id
    try:
        db.session.commit()
    except Exception:
        db.session.rollback()
        raise
    return jsonify(
        {
            "session": _serialize_session_with_snapshot(session_record, snapshot),
            "snapshot": snapshot,
            "usage": usage,
            "exceptions": exceptions,
            "history": [
                _serialize_session_with_snapshot(record, snapshot if record.status != "COMPLETED" else dict(record.summary_snapshot_json or {}))
                for record in DailyCloseSession.query.filter_by(organization_id=organization.id, location_id=session_record.location_id).order_by(DailyCloseSession.business_date.desc(), DailyCloseSession.id.desc()).all()
            ],
            "location": {"id": location.id, "name": location.name, "timezone": location.timezone},
            "businessDate": session_record.business_date.isoformat(),
            "square": snapshot.get("square"),
        }
    ), 200


# --- Completed-close correction policy -------------------------------------------------------------
# A completed close is an immutable record: its frozen snapshot, notes and completed_at never change. A
# manager/owner may append an explicit, reasoned correction to the two staff-entered fields only (counted
# cash and notes). POS sales, tips and inventory usage come from provider/ledger evidence and are not
# correctable here; they are fixed at the source (inventory adjustments/reversals stay in the ledger).
# Each correction is an audit event holding the before/after values; the corrected view is derived from
# the original snapshot, so the original is always still readable.
CORRECTION_EVENT = "daily_close.correction"
MIN_CORRECTION_REASON = 10
MAX_COUNTED_CASH = 10_000_000


def _session_corrections(session_record: DailyCloseSession) -> list[AuditEvent]:
    return (
        AuditEvent.query.filter_by(
            organization_id=session_record.organization_id, event_type=CORRECTION_EVENT,
            entity_type="daily_close_session", entity_id=str(session_record.id),
        ).order_by(AuditEvent.id.asc()).all()
    )


def _effective_manual_fields(session_record: DailyCloseSession, events: list[AuditEvent]) -> dict[str, Any]:
    original = (session_record.summary_snapshot_json or {}).get("manualReconciliation") or {}
    fields = {"countedCash": original.get("countedCash"), "notes": session_record.notes or ""}
    for event in events:
        after = (event.metadata_json or {}).get("after") or {}
        for key in ("countedCash", "notes"):
            if key in after:
                fields[key] = after[key]
    return fields


def _correction_payload(session_record: DailyCloseSession, only_if_corrected: bool = False) -> dict[str, Any]:
    empty: dict[str, Any] = {} if only_if_corrected else {"corrections": [], "effectiveSnapshot": None}
    if session_record.status != "COMPLETED":
        return empty
    events = _session_corrections(session_record)
    if not events:
        return empty
    fields = _effective_manual_fields(session_record, events)
    import copy
    effective = copy.deepcopy(dict(session_record.summary_snapshot_json or {}))
    # Drop the staff-count warnings from the copy so health is recomputed from the non-cash state; the
    # merge re-adds them if the corrected count still warrants one. The stored original is untouched.
    remaining = [i for i in (effective.get("attentionItems") or []) if i.get("type") not in {"cash_variance", "cash_count_disagreement"}]
    effective["attentionItems"] = remaining
    # Frozen exceptions (recipe/mapping/sync/refund) are all non-cash evidence: they keep the warning.
    if effective.get("healthStatus") == "Ready with warnings" and not remaining and not (session_record.exceptions_snapshot_json or []):
        # Same rule as the original build: verified physical usage on file means Reconciled, otherwise Ready.
        has_actual = ((session_record.usage_snapshot_json or {}).get("totals") or {}).get("actualUsage") is not None
        effective["healthStatus"] = "Reconciled" if has_actual else "Ready"
    effective = _merge_manual_reconciliation(effective, None, {"reconciliation": {"countedCash": fields["countedCash"]}})
    effective["notes"] = fields["notes"]
    effective["corrected"] = True
    return {
        "corrections": [
            {
                "id": event.id, "sequence": index + 1, "createdAt": event.created_at.isoformat() if event.created_at else None,
                "actorUserId": event.actor_user_id, "reason": (event.metadata_json or {}).get("reason"),
                "before": (event.metadata_json or {}).get("before"), "after": (event.metadata_json or {}).get("after"),
            }
            for index, event in enumerate(events)
        ],
        "effectiveSnapshot": effective,
    }


@bp.post("/api/pilot/daily-close/<int:session_id>/corrections")
@login_required
def correct_completed_daily_close(session_id: int):
    context = _require_daily_close_access()
    if isinstance(context, tuple) and len(context) == 2 and hasattr(context[0], "status_code"):
        return context
    organization, membership, locations = context
    if not membership_has_permission(membership.role, "daily_close.correct"):
        return json_error("You do not have permission to do that.", 403, errors={"permission": "Access is restricted for this action."})
    payload = request.get_json(silent=True) or {}
    session_record = DailyCloseSession.query.filter_by(id=session_id, organization_id=organization.id).with_for_update().first()
    if session_record is None:
        return json_error("Daily close session not found.", 404)
    if session_record.status != "COMPLETED":
        return json_error("Only a completed daily close can be corrected; edit the draft instead.", 409, code="not_completed")
    if not any(entry.id == session_record.location_id for entry in locations):
        return json_error("Restaurant location not found.", 404)
    reason = str(payload.get("reason") or "").strip()
    if len(reason) < MIN_CORRECTION_REASON:
        return json_error(f"Explain the correction (at least {MIN_CORRECTION_REASON} characters).", 400, errors={"reason": "A reason is required."})
    if "countedCash" not in payload and "notes" not in payload:
        return json_error("Provide countedCash and/or notes to correct.", 400)
    events = _session_corrections(session_record)
    raw_key = payload.get("idempotencyKey")
    key = str(raw_key).strip()[:120] if raw_key not in (None, "") and isinstance(raw_key, (str, int)) and not isinstance(raw_key, bool) else ""
    if key:
        # A retry of an already-committed request is recognised by its key, whatever the values are now.
        prior = next((e for e in events if (e.metadata_json or {}).get("idempotencyKey") == key), None)
        if prior is not None:
            applied = (prior.metadata_json or {}).get("after") or {}
            same = True
            try:
                if "countedCash" in payload:
                    raw = payload["countedCash"]
                    same &= (applied.get("countedCash") is None) if raw in (None, "") else round(float(raw), 2) == applied.get("countedCash")
                if "notes" in payload:
                    same &= str(payload.get("notes") or "").strip() == applied.get("notes")
            except (TypeError, ValueError):
                same = False
            if not same:
                return json_error("That idempotency key was already used for a different correction.", 409, code="idempotency_conflict")
            snapshot = dict(session_record.summary_snapshot_json or {})
            return jsonify({"session": _serialize_session_with_snapshot(session_record, snapshot), "snapshot": snapshot, "replayed": True, **_correction_payload(session_record)}), 200
    before = _effective_manual_fields(session_record, events)
    after = dict(before)
    if "countedCash" in payload:
        raw = payload.get("countedCash")
        if raw is None or raw == "":
            after["countedCash"] = None
        else:
            if isinstance(raw, bool) or not isinstance(raw, (int, float, str)):
                return json_error("Counted cash must be a number.", 400)
            try:
                value = float(raw)
            except (TypeError, ValueError):
                return json_error("Counted cash must be a number.", 400)
            if not math.isfinite(value) or value < 0 or value > MAX_COUNTED_CASH:
                return json_error("Counted cash must be a finite amount between 0 and 10,000,000.", 400)
            after["countedCash"] = round(value, 2)
    if "notes" in payload:
        after["notes"] = str(payload.get("notes") or "").strip()
    if after == before:
        return json_error("That correction does not change the recorded values.", 409, code="no_change")
    record_audit_event(
        event_type=CORRECTION_EVENT, entity_type="daily_close_session", entity_id=session_record.id,
        organization_id=organization.id, location_id=session_record.location_id, actor_user_id=current_user.id,
        metadata={"businessDate": session_record.business_date.isoformat(), "reason": reason, "before": before, "after": after, **({"idempotencyKey": key} if key else {})},
    )
    try:
        db.session.commit()
    except Exception:
        db.session.rollback()
        raise
    snapshot = dict(session_record.summary_snapshot_json or {})
    return jsonify({"session": _serialize_session_with_snapshot(session_record, snapshot), "snapshot": snapshot, **_correction_payload(session_record)}), 200
