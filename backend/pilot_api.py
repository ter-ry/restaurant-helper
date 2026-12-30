from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from decimal import ROUND_CEILING, Decimal, InvalidOperation
import re
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import joinedload, selectinload

from flask import Blueprint, Response, jsonify, request, session
from flask_login import current_user, login_required

from .audit import record_audit_event
from .access import organization_has_enabled_module
from .costing import reverse_weighted_average_inventory_cost, stock_unit_cost_from_purchase, transfer_weighted_average_inventory_cost, weighted_average_inventory_cost
from .extensions import db
from .verified_free_cost import (
    EVIDENCE_TYPES as VERIFIED_FREE_EVIDENCE_TYPES,
    VerificationBatch,
    VerificationError,
    idempotent_outcome as verification_idempotent_outcome,
    validate_correction as validate_verification_correction,
    validate_new_verification,
    validate_revocation as validate_verification_revocation,
    verification_fingerprint,
    zero_cost_transfer_decision,
)
from .pos import PosProvider
from .pos_provider import active_providers
from .models import (
    AuditEvent,
    CloverShadowOrder,
    DailyCloseSession,
    InventoryItem,
    InventoryMovement,
    InventoryCostVerification,
    InventoryTransfer,
    InventoryWasteEvent,
    OrganizationModule,
    OrganizationMembership,
    MenuItem,
    PurchaseInvoice,
    PurchaseInvoiceLine,
    ReorderPlan,
    ReorderPlanLine,
    ReorderIntent,
    Recipe,
    RecipeIngredient,
    RestaurantLocation,
    SquareCatalogMapping,
    SquareCatalogObject,
    SquareConnection,
    SquareDailySalesSummary,
    SquareOrder,
    StockCountSession,
    StockCountSessionLine,
    Supplier,
    SupplierItemMapping,
)
from .menu_costing import current_inventory_unit_cost, serialize_menu_item, serialize_recipe
from .square_integration import ensure_square_orders_fresh
from . import exports as exports_service
from . import ocr_evidence
from .ocr import ALLOWED_INVOICE_EXTENSIONS, validate_upload_content
from .policy import require_permission
from .utils import (
    decimal_to_float,
    isoformat,
    get_current_location,
    get_current_membership,
    get_current_organization_bundle,
    json_error,
    serialize_count_session,
    serialize_inventory_item,
    serialize_inventory_movement,
    serialize_inventory_movements,
    serialize_location,
    serialize_purchase_invoice,
    serialize_purchase_invoice_line,
    serialize_audit_event,
    serialize_daily_close_session,
    serialize_reorder_plan,
    serialize_reorder_plan_line,
    serialize_reorder_intent,
    serialize_supplier,
    serialize_supplier_item_mapping,
    purchase_review_summary,
)
from .validation import RequestValidationError
from invoice_ocr import InvoiceOCRFailure, InvoiceOCRTemporaryFailure, extract_invoice_document

bp = Blueprint("pilot_api", __name__)

MONEY = Decimal("0.01")
QTY = Decimal("0.0001")
PURCHASE_QUANTITY_STEP = Decimal("0.01")
# These units represent discrete purchasable packages/counts in the existing
# inventory data. Weight/volume units retain hundredth-unit precision.
WHOLE_PURCHASE_UNITS = {
    "each", "unit", "pack", "case", "bag", "box", "dozen", "head",
    "bottle", "can", "carton", "crate", "sleeve", "jar",
}


def _commit_json(payload: Any, status_code: int = 200):
    db.session.commit()
    return jsonify(payload), status_code


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _business_week_window(location: RestaurantLocation | None, now: datetime | None = None):
    """Current calendar week (Monday-Sunday) in the location's business timezone, as (monday, sunday) dates (#351)."""
    now = now or _now()
    try:
        zone = ZoneInfo((location.timezone if location else None) or "America/Toronto")
    except ZoneInfoNotFoundError:
        zone = timezone.utc
    today = now.astimezone(zone).date()
    monday = today - timedelta(days=today.weekday())
    return monday, monday + timedelta(days=6)


def _aware_datetime(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _normalize_name(value: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9]+", " ", value.strip().lower())).strip()


def _to_decimal(value: Any, *, field: str, required: bool = True, places: str = "0.01") -> Decimal:
    if value in (None, ""):
        if required:
            raise RequestValidationError("Validation failed.", {field: "This field is required."})
        return Decimal("0")
    try:
        return Decimal(str(value)).quantize(Decimal(places))
    except (InvalidOperation, ValueError):
        raise RequestValidationError("Validation failed.", {field: "Enter a valid number."}) from None


def _to_quantity(value: Any, *, field: str, required: bool = True) -> Decimal:
    return _to_decimal(value, field=field, required=required, places="0.0001")


def _purchase_quantity_for_stock(stock_quantity: Decimal, conversion_factor: Decimal, purchase_unit: str) -> Decimal | None:
    """Convert stock units to a purchase quantity without rounding down.

    A conversion factor is stock units per purchase unit, while the stored
    purchase price is per purchase unit. Existing package/count units are
    indivisible; continuous units remain editable to hundredths.
    """
    if conversion_factor <= 0:
        return None
    raw_quantity = stock_quantity / conversion_factor
    if raw_quantity <= 0:
        return Decimal("0")
    step = Decimal("1") if purchase_unit.strip().lower() in WHOLE_PURCHASE_UNITS else PURCHASE_QUANTITY_STEP
    return raw_quantity.quantize(step, rounding=ROUND_CEILING)


def _to_int(value: Any, *, field: str, required: bool = True) -> int:
    if value in (None, ""):
        if required:
            raise RequestValidationError("Validation failed.", {field: "This field is required."})
        return 0
    try:
        return int(value)
    except (TypeError, ValueError):
        raise RequestValidationError("Validation failed.", {field: "Enter a valid whole number."}) from None


def _parse_date(value: Any, *, field: str) -> date:
    if not value:
      raise RequestValidationError("Validation failed.", {field: "This field is required."})
    try:
        return date.fromisoformat(str(value))
    except ValueError:
        raise RequestValidationError("Validation failed.", {field: "Enter a valid date (YYYY-MM-DD)."}) from None


def _json_body() -> dict[str, Any]:
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        raise RequestValidationError("Request body must be JSON.", {"body": "Expected a JSON object."})
    return payload


def _parse_utc_datetime(value: Any) -> datetime | None:
    if value in (None, ""):
        return None
    text = str(value).strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    parsed = datetime.fromisoformat(text)
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _receipt_stock_unit_cost(line: PurchaseInvoiceLine) -> Decimal:
    return stock_unit_cost_from_purchase(line.unit_price, line.conversion_factor)


def _current_context():
    organization, membership, locations = get_current_organization_bundle()
    location = get_current_location()
    if organization is None or membership is None or location is None:
        return None, None, None, None
    return organization, membership, locations, location


def _require_context():
    organization, membership, locations, location = _current_context()
    if organization is None or membership is None or location is None:
        return None
    return organization, membership, locations, location


def _check_location_access(location_id: int, locations: list[RestaurantLocation]) -> RestaurantLocation | None:
    return next((candidate for candidate in locations if candidate.id == location_id), None)


def _require_role(membership, permission: str):
    return require_permission(membership.role if membership else None, permission)


def _status_for_item(item: InventoryItem) -> dict[str, Any]:
    avg_usage = decimal_to_float(item.average_daily_usage)
    current = decimal_to_float(item.current_on_hand) or 0
    min_quantity = decimal_to_float(item.min_quantity) or 0
    par_level = decimal_to_float(item.par_level) or 0
    days_remaining = None
    if avg_usage and avg_usage > 0:
        days_remaining = round(current / avg_usage, 1)

    if current <= 0:
        status = "Out of stock"
    elif current <= min_quantity:
        status = "Reorder now"
    elif current < par_level:
        status = "Low stock"
    else:
        status = "In stock"

    return {"status": status, "daysRemaining": days_remaining}


def _reorder_suggestion_for_item(item: InventoryItem) -> dict[str, Any] | None:
    status_data = _status_for_item(item)
    status = status_data["status"]
    if status not in {"Out of stock", "Reorder now", "Low stock"}:
        return None

    target_decimal = Decimal(item.par_level or item.min_quantity or 0)
    current_decimal = Decimal(item.current_on_hand or 0)
    required_stock = target_decimal - current_decimal
    suggested_decimal = required_stock.quantize(QTY, rounding=ROUND_CEILING) if required_stock > 0 else Decimal("0")
    if suggested_decimal <= 0:
        return None
    conversion_factor = Decimal(item.last_purchase_conversion_factor or 1)
    purchase_unit = item.last_purchase_unit or item.stock_unit or "each"
    purchase_quantity = _purchase_quantity_for_stock(suggested_decimal, conversion_factor, purchase_unit)
    latest_price = Decimal(item.latest_purchase_price or 0)
    estimated_cost = (
        round((purchase_quantity * latest_price).quantize(MONEY), 2)
        if purchase_quantity is not None and latest_price > 0
        else None
    )

    return {
        "id": item.id,
        "inventoryItemId": item.id,
        "inventoryItemName": item.name,
        "category": item.category,
        "supplier": item.preferred_supplier_name or (item.supplier.name if item.supplier else "Unknown supplier"),
        "supplierArchived": bool(item.supplier is not None and not item.supplier.is_active),
        "currentQuantity": decimal_to_float(current_decimal) or 0,
        "unit": item.stock_unit,
        "minimumQuantity": decimal_to_float(item.min_quantity) or 0,
        "parLevel": decimal_to_float(item.par_level) or 0,
        "suggestedQuantity": decimal_to_float(suggested_decimal) or 0,
        "adjustedQuantity": decimal_to_float(suggested_decimal) or 0,
        "latestPurchasePrice": decimal_to_float(item.latest_purchase_price) if latest_price > 0 else None,
        "purchaseUnit": purchase_unit,
        "conversionFactor": decimal_to_float(conversion_factor) or 1,
        "suggestedPurchaseQuantity": decimal_to_float(purchase_quantity),
        "estimateStatus": "complete" if estimated_cost is not None else "unknown",
        "estimatedCost": decimal_to_float(estimated_cost),
        "stockStatus": status,
        "status": "Needs ordering",
        "daysRemaining": status_data["daysRemaining"],
    }


def _inventory_summary(
    location_id: int,
    *,
    items: list[InventoryItem] | None = None,
):
    items = items if items is not None else InventoryItem.query.filter_by(location_id=location_id, active=True).all()
    statuses = [_status_for_item(item)["status"] for item in items]
    low = sum(1 for status in statuses if status == "Low stock")
    reorder = sum(1 for status in statuses if status == "Reorder now")
    out = sum(1 for status in statuses if status == "Out of stock")
    count_needed = sum(1 for item in items if item.last_counted_at is None or (_now() - _aware_datetime(item.last_counted_at)).days > 14)
    value = sum((decimal_to_float(item.current_on_hand) or 0) * (decimal_to_float(item.average_unit_cost) or 0) for item in items)
    return {
        "inventoryItemCount": len(items),
        "inventoryLowStockCount": low,
        "inventoryReorderNowCount": reorder,
        "inventoryOutOfStockCount": out,
        "inventoryCountNeededCount": count_needed,
        "inventoryMovementCount": InventoryMovement.query.filter_by(location_id=location_id).count(),
        "inventoryReceiptCount": PurchaseInvoice.query.filter_by(location_id=location_id, status="Completed").count(),
        "inventoryValue": round(value, 2),
    }


def _price_changes_for_location(
    location_id: int,
    *,
    invoices: list[PurchaseInvoice] | None = None,
    limit: int | None = 25,
):
    invoices = invoices if invoices is not None else PurchaseInvoice.query.filter_by(location_id=location_id).order_by(PurchaseInvoice.invoice_date.asc(), PurchaseInvoice.created_at.asc()).all()
    invoices = sorted((invoice for invoice in invoices if invoice.status != "Corrected"), key=lambda invoice: (invoice.invoice_date, invoice.created_at))
    seen: dict[tuple[str, str], Decimal] = {}
    changes: list[dict[str, Any]] = []
    for invoice in invoices:
        for line in invoice.lines:
            item_key = _normalize_name(line.description)
            key = (invoice.supplier.normalized_name, item_key)
            previous = seen.get(key)
            if previous is not None and previous > 0:
                current = Decimal(line.unit_price).quantize(MONEY)
                change = ((current - previous) / previous) * 100
                if abs(change) >= 0.01:
                    changes.append(
                        {
                            "id": f"pc-{invoice.id}-{line.id}",
                            "invoiceId": invoice.id,
                            "invoiceDate": invoice.invoice_date.isoformat(),
                            "previousInvoiceDate": invoice.invoice_date.isoformat(),
                            "supplier": invoice.supplier.name,
                            "itemName": line.description,
                            "originalDescription": line.description,
                            "rawSourceLine": line.description,
                            "comparisonKey": line.normalized_description,
                            "category": line.inventory_item.category if line.inventory_item else "Other",
                            "previousPrice": float(previous),
                            "currentPrice": float(current),
                            "changePercent": round(float(change), 1),
                            "status": "Increased" if change > 0 else "Decreased" if change < 0 else "Stable",
                            "severity": "High" if abs(change) >= 10 else "Medium" if abs(change) >= 5 else "Low",
                        }
                    )
            seen[key] = Decimal(line.unit_price).quantize(MONEY)
    return list(reversed(changes if limit is None else changes[-limit:]))


def _business_month_start(location: RestaurantLocation | None, now: datetime | None = None):
    """First day of the current month in the location's business timezone (shared by Dashboard and Purchases)."""
    now = now or _now()
    try:
        zone = ZoneInfo((location.timezone if location else None) or "America/Toronto")
    except ZoneInfoNotFoundError:
        zone = timezone.utc
    return now.astimezone(zone).date().replace(day=1)


def _is_month_to_date_spend(invoice, month_start) -> bool:
    """Invoice spend counted for the current month: dated this month or later, not voided."""
    return invoice.invoice_date >= month_start and invoice.status != VOIDED_INVOICE_STATUS


def _location_has_pos_sales(location: RestaurantLocation, *, uses_clover: bool) -> bool:
    """True when the location's connected POS has supplied at least one non-cancelled order."""
    if uses_clover:
        return CloverShadowOrder.query.filter(
            CloverShadowOrder.organization_id == location.organization_id,
            CloverShadowOrder.restaurant_location_id == location.id,
            CloverShadowOrder.normalized_status != "cancelled",
        ).first() is not None
    connection = SquareConnection.query.filter_by(organization_id=location.organization_id, status="connected").first()
    if connection is None:
        return False
    return SquareOrder.query.filter_by(
        square_connection_id=connection.id,
        restaurant_location_id=location.id,
        is_deleted=False,
    ).filter(SquareOrder.order_state.notin_(["CANCELED", "CANCELLED"])).first() is not None


def _dashboard_snapshot(location_id: int, *, location: RestaurantLocation | None = None):
    location = location or RestaurantLocation.query.filter_by(id=location_id).first()
    if location is None:
        return {}
    enabled_modules = {
        module.module_key
        for module in OrganizationModule.query.filter_by(organization_id=location.organization_id, status="ENABLED").all()
    }
    square_connection_for_freshness = (
        SquareConnection.query.filter_by(organization_id=location.organization_id, status="connected").first()
        if "SQUARE_INTEGRATION" in enabled_modules
        else None
    )
    try:
        business_timezone = ZoneInfo(location.timezone or "America/Toronto")
    except ZoneInfoNotFoundError:
        business_timezone = timezone.utc
    local_now = _now().astimezone(business_timezone)
    today_start = datetime(
        local_now.year,
        local_now.month,
        local_now.day,
        tzinfo=business_timezone,
    ).astimezone(timezone.utc)
    square_freshness = ensure_square_orders_fresh(
        location.organization,
        square_connection_for_freshness,
        start_at=today_start,
        end_at=today_start + timedelta(days=1),
        restaurant_location_id=location.id,
    )
    week_start, week_end = _business_week_window(location)
    invoices = (
        PurchaseInvoice.query.filter_by(location_id=location_id)
        .options(
            joinedload(PurchaseInvoice.supplier),
            selectinload(PurchaseInvoice.lines).joinedload(PurchaseInvoiceLine.inventory_item),
        )
        .all()
    )
    recent_invoices = sorted(invoices, key=lambda invoice: (invoice.created_at, invoice.invoice_date), reverse=True)[:5]
    draft_invoices = [invoice for invoice in invoices if invoice.status == "Draft"]
    movements = (
        InventoryMovement.query.filter_by(location_id=location_id)
        .options(joinedload(InventoryMovement.inventory_item))
        .order_by(InventoryMovement.created_at.desc())
        .limit(6)
        .all()
    )
    count_sessions = StockCountSession.query.filter_by(location_id=location_id).order_by(StockCountSession.updated_at.desc()).all()
    reorder_plans = ReorderPlan.query.filter_by(location_id=location_id).order_by(ReorderPlan.updated_at.desc()).all()
    daily_close_sessions = DailyCloseSession.query.filter_by(location_id=location_id).order_by(DailyCloseSession.updated_at.desc()).all()
    inventory_items = (
        InventoryItem.query.filter_by(location_id=location_id, active=True)
        .options(joinedload(InventoryItem.supplier))
        .all()
    )
    price_changes = _price_changes_for_location(location_id, invoices=invoices, limit=None)
    inventory_summary = _inventory_summary(location_id, items=inventory_items)
    # Square state is organization-wide; it does not apply to a location whose only POS is Clover.
    uses_clover = active_providers(location.id, location.organization_id) == [PosProvider.CLOVER]
    square_attention = {"syncErrorCount": 0, "unmappedVariationCount": 0}
    if "SQUARE_INTEGRATION" in enabled_modules and not uses_clover:
        connection = SquareConnection.query.filter_by(organization_id=location.organization_id, status="connected").first()
        if connection is not None:
            square_attention["syncErrorCount"] = 1 if connection.sync_error else 0
            square_attention["unmappedVariationCount"] = (
                SquareCatalogObject.query.outerjoin(
                    SquareCatalogMapping,
                    SquareCatalogMapping.square_catalog_object_id == SquareCatalogObject.id,
                )
                .filter(
                    SquareCatalogObject.square_connection_id == connection.id,
                    SquareCatalogObject.object_type == "ITEM_VARIATION",
                    SquareCatalogObject.is_deleted.is_(False),
                    or_(SquareCatalogMapping.id.is_(None), SquareCatalogMapping.status == "unmapped"),
                )
                .count()
            )
    daily_close_attention = 0
    # Daily Close is keyed by the location's business date, which differs from the UTC date in the evening.
    today_daily_close = next((session for session in daily_close_sessions if session.business_date == local_now.date()), None)
    if "DAILY_CLOSE" in enabled_modules and (today_daily_close is None or today_daily_close.status == "DRAFT"):
        daily_close_attention = 1 if _location_has_pos_sales(location, uses_clover=uses_clover) else 0
    invoices = [invoice for invoice in invoices if invoice.status != VOIDED_INVOICE_STATUS]  # voided invoices are not spend (#232)
    week_invoices = [invoice for invoice in invoices if week_start <= invoice.invoice_date <= week_end]
    week_spend = round(sum(float(invoice.total_amount) for invoice in week_invoices), 2)
    month_start = _business_month_start(location)
    month_invoices = [invoice for invoice in invoices if _is_month_to_date_spend(invoice, month_start)]
    purchase_workflow = {
        "invoiceReviewQueueCount": len(draft_invoices),
        "inventoryReceiptCount": inventory_summary["inventoryReceiptCount"],
        "inventoryItemsToReorderCount": inventory_summary["inventoryReorderNowCount"] + inventory_summary["inventoryOutOfStockCount"],
        "todayReconciliationStatus": "Incomplete",
        "todayReconciliationVariance": 0,
    }
    top_supplier_totals: dict[str, dict[str, Any]] = {}
    for invoice in invoices:
        key = invoice.supplier.name
        bucket = top_supplier_totals.setdefault(key, {"supplier": key, "spend": 0.0, "invoiceCount": 0})
        bucket["spend"] += float(invoice.total_amount)
        bucket["invoiceCount"] += 1
    top_supplier = sorted(top_supplier_totals.values(), key=lambda entry: entry["spend"], reverse=True)[:3]
    top_reorder = [_reorder_suggestion_for_item(item) for item in inventory_items]
    top_reorder = [entry for entry in top_reorder if entry is not None]
    top_reorder.sort(key=lambda entry: (entry["stockStatus"] != "Out of stock", entry["stockStatus"] != "Reorder now", entry["suggestedQuantity"]), reverse=False)
    recommendation_count = len(top_reorder)
    urgent_reorder_count = inventory_summary["inventoryReorderNowCount"] + inventory_summary["inventoryOutOfStockCount"]
    return {
        "summary": {
            "weeklyInvoiceCount": len(week_invoices),
            "weeklyInvoiceSpend": week_spend,
            "weeklyWindow": {"label": "This week", "startDate": week_start.isoformat(), "endDate": week_end.isoformat()},
            "monthlyInvoiceCount": len(month_invoices),
            "monthlyInvoiceSpend": round(sum(float(invoice.total_amount) for invoice in month_invoices), 2),
            "invoiceReviewQueueCount": len(draft_invoices),
            **inventory_summary,
            "inventoryItemsToReorderCount": recommendation_count,
            "inventoryRecommendationCount": recommendation_count,
            # Non-overlapping reorder categories (#351): urgent = out of stock or at/below minimum; running low = above minimum but below PAR.
            "inventoryUrgentReorderCount": inventory_summary["inventoryReorderNowCount"] + inventory_summary["inventoryOutOfStockCount"],
            "inventoryRunningLowCount": inventory_summary["inventoryLowStockCount"],
            # Shown beside weeklyWindow, so only changes on invoices dated in that week (#315).
            "recentPriceChangeCount": sum(week_start.isoformat() <= change["invoiceDate"] <= week_end.isoformat() for change in price_changes),
        },
        "recentInvoices": [serialize_purchase_invoice(invoice) for invoice in recent_invoices],
        "recentMovements": serialize_inventory_movements(movements),
        "recentPriceChanges": price_changes[:6],
        "pendingDraftInvoices": [serialize_purchase_invoice(invoice) for invoice in draft_invoices[:5]],
        "pendingDraftCountSessions": [serialize_count_session(session_record) for session_record in count_sessions if session_record.status == "Draft"][:5],
        "pendingDraftDailyCloseSessions": [serialize_daily_close_session(session_record) for session_record in daily_close_sessions if session_record.status == "DRAFT"][:5],
        "pendingDraftReorderPlans": [serialize_reorder_plan(plan) for plan in reorder_plans if plan.status == "Draft"][:5],
        "supplierSpend": top_supplier,
        "reorderSuggestions": top_reorder[:12],
        "workflow": {
            "purchase": "Done" if any(invoice.status == "Completed" for invoice in invoices) else "Needs review",
            "review": "Needs review" if draft_invoices else "Done",
            "inventory": "Updated" if inventory_summary["inventoryReceiptCount"] > 0 else "Not ready",
            "reorder": "Alert" if recommendation_count else "Done",
            "close": "Complete" if today_daily_close and today_daily_close.status == "COMPLETED" else "In progress" if today_daily_close and today_daily_close.status == "DRAFT" else "Open",
            "export": "Not ready",
        },
            "operationalAttention": {
                "reorder": {"count": urgent_reorder_count, "severity": "urgent" if urgent_reorder_count else "none"},
            "square": {**square_attention, "severity": "urgent" if square_attention["syncErrorCount"] else "attention" if square_attention["unmappedVariationCount"] else "none"},
            "dailyClose": {"count": daily_close_attention, "severity": "attention" if daily_close_attention else "none"},
        },
        "squareFreshness": square_freshness,
    }


def _require_active_supplier(supplier: Supplier, *, allow_existing_id: int | None = None, field: str = "supplierName") -> None:
    """Reject a new/changed reference to an archived supplier.

    Historical records may keep pointing at an archived supplier: pass that supplier's id as
    ``allow_existing_id`` when the record's supplier is not being changed.
    """
    if not supplier.is_active and supplier.id != allow_existing_id:
        raise RequestValidationError(
            "Supplier validation failed.",
            {field: f"{supplier.name} is archived. Restore it before using it for new purchasing."},
        )


def _get_supplier_by_name(organization_id: int, name: str, *, reject_archived_except_id: int | None = None, reject_archived: bool = False) -> Supplier:
    normalized = _normalize_name(name)
    supplier = Supplier.query.filter_by(organization_id=organization_id, normalized_name=normalized).first()
    if supplier is not None and reject_archived:
        _require_active_supplier(supplier, allow_existing_id=reject_archived_except_id)
    if supplier is None:
        supplier = Supplier(organization_id=organization_id, name=name.strip(), normalized_name=normalized, category_focus="Other", notes="")
        db.session.add(supplier)
        db.session.flush()
    return supplier


def _require_management_role(membership: OrganizationMembership):
    return _require_role(membership, "suppliers.manage")


def _validate_supplier_payload(payload: dict[str, Any]) -> dict[str, Any]:
    errors: dict[str, str] = {}
    name = str(payload.get("name") or "").strip()
    if not name:
        errors["name"] = "Supplier name is required."
    contact_email = str(payload.get("contactEmail") or "").strip()
    if contact_email and ("@" not in contact_email or "." not in contact_email.rsplit("@", 1)[-1]):
        errors["contactEmail"] = "Enter a valid email address."
    if errors:
        raise RequestValidationError("Supplier validation failed.", errors)
    return payload


def _serialize_supplier_with_counts(
    supplier: Supplier,
    *,
    inventory_item_count: int = 0,
    purchase_invoice_count: int = 0,
    supplier_item_mapping_count: int = 0,
    latest_invoice_date: date | None = None,
    historical_reference_count: int = 0,
    recent_invoices: list[dict[str, Any]] | None = None,
    recent_mappings: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    payload = serialize_supplier(supplier)
    payload.update(
        {
            "inventoryItemCount": inventory_item_count,
            "purchaseInvoiceCount": purchase_invoice_count,
            "supplierItemMappingCount": supplier_item_mapping_count,
            "latestInvoiceDate": latest_invoice_date.isoformat() if latest_invoice_date else None,
            "historicalReferenceCount": historical_reference_count,
            "recentInvoices": recent_invoices or [],
            "recentMappings": recent_mappings or [],
        }
    )
    return payload


def _validate_invoice_payload(payload: dict[str, Any]) -> dict[str, Any]:
    errors: dict[str, str] = {}
    supplier_name = str(payload.get("supplierName") or payload.get("supplier") or "").strip()
    if not supplier_name:
        errors["supplierName"] = "Supplier is required."
    invoice_number = str(payload.get("invoiceNumber") or "").strip()
    invoice_date_value = payload.get("invoiceDate")
    if not invoice_date_value:
        errors["invoiceDate"] = "Invoice date is required."
    total_amount = payload.get("totalAmount")
    if total_amount in (None, ""):
        errors["totalAmount"] = "Total is required."
    lines = payload.get("lineItems")
    if not isinstance(lines, list) or not lines:
        errors["lineItems"] = "Add at least one invoice line."
    if errors:
        raise RequestValidationError("Invoice validation failed.", errors)
    return payload


def _invoice_from_payload(organization_id: int, location_id: int, payload: dict[str, Any], *, existing: PurchaseInvoice | None = None):
    supplier = _get_supplier_by_name(
        organization_id,
        str(payload.get("supplierName") or payload.get("supplier") or ""),
        reject_archived=True,
        reject_archived_except_id=existing.supplier_id if existing is not None else None,
    )
    invoice = existing or PurchaseInvoice(
        organization_id=organization_id,
        location_id=location_id,
        supplier_id=supplier.id,
        invoice_number=str(payload.get("invoiceNumber") or "").strip(),
        invoice_date=_parse_date(payload.get("invoiceDate"), field="invoiceDate"),
    )
    invoice.supplier_id = supplier.id
    invoice.invoice_number = str(payload.get("invoiceNumber") or "").strip()
    invoice.invoice_date = _parse_date(payload.get("invoiceDate"), field="invoiceDate")
    invoice.subtotal = _to_decimal(payload.get("subtotal", 0), field="subtotal", required=False)
    invoice.tax = _to_decimal(payload.get("tax", 0), field="tax", required=False)
    invoice.total_amount = _to_decimal(payload.get("totalAmount"), field="totalAmount")
    invoice.notes = str(payload.get("notes") or "").strip()
    invoice.status = str(payload.get("status") or "Draft")
    invoice.source_file_name = str(payload.get("sourceFileName") or payload.get("fileName") or "").strip()
    invoice.source_file_type = str(payload.get("sourceFileType") or payload.get("fileType") or "").strip()
    invoice.source_file_key = str(payload.get("sourceFileKey") or "").strip()
    invoice.extracted_text = str(payload.get("extractedText") or "").strip()
    invoice.extraction_status = str(payload.get("extractionStatus") or "manual").strip()
    return invoice, supplier


def _attach_ocr_evidence(invoice: PurchaseInvoice, payload: dict[str, Any], organization_id: int, location_id: int):
    """Store the signed OCR printed amounts on a NEW invoice (#169). An "ocr" draft without valid evidence is refused."""
    token = str(payload.get("ocrEvidenceToken") or "").strip()
    if not token:
        if invoice.extraction_status == "ocr":
            return json_error("Invoice validation failed.", 400, errors={"ocrEvidenceToken": "OCR invoices must be saved with their extraction evidence. Upload the invoice again."})
        return None
    try:
        amounts = ocr_evidence.verify_token(token, organization_id=organization_id, location_id=location_id, extracted_text=invoice.extracted_text)
    except ocr_evidence.EvidenceTokenError as exc:
        return json_error("Invoice validation failed.", 400, errors={"ocrEvidenceToken": str(exc)})
    invoice.ocr_printed_subtotal = amounts["subtotal"]
    invoice.ocr_printed_tax = amounts["tax"]
    invoice.ocr_printed_total = amounts["total"]
    invoice.ocr_evidence_captured_at = ocr_evidence.now()
    return None


def _duplicate_invoice_response(duplicate: PurchaseInvoice):
    return json_error(
        "A purchase with this supplier and invoice number already exists.",
        409,
        errors={"duplicateInvoiceId": str(duplicate.id), "duplicateStatus": duplicate.status},
    )


def _find_duplicate_invoice(organization_id: int, location_id: int, payload: dict[str, Any], *, exclude_invoice_id: int) -> PurchaseInvoice | None:
    """Pure read: another invoice with the target supplier + invoice number in this location (#259).

    Never creates the supplier (``_get_supplier_by_name`` would) and never mutates the session, so a rejected
    PATCH leaves both invoices exactly as they were.
    """
    invoice_number = str(payload.get("invoiceNumber") or "").strip()
    supplier_name = str(payload.get("supplierName") or payload.get("supplier") or "")
    if not invoice_number:
        return None
    supplier = Supplier.query.filter_by(organization_id=organization_id, normalized_name=_normalize_name(supplier_name)).first()
    if supplier is None:
        return None
    return (
        PurchaseInvoice.query.filter(
            PurchaseInvoice.organization_id == organization_id,
            PurchaseInvoice.location_id == location_id,
            PurchaseInvoice.supplier_id == supplier.id,
            PurchaseInvoice.invoice_number == invoice_number,
            PurchaseInvoice.id != exclude_invoice_id,
        )
        .order_by(PurchaseInvoice.id.asc())
        .first()
    )


def _replace_invoice_lines(invoice: PurchaseInvoice, organization_id: int, payload_lines: list[dict[str, Any]]):
    with db.session.no_autoflush:
        invoice.lines = []
    db.session.flush()
    line_map: list[PurchaseInvoiceLine] = []
    for index, line_payload in enumerate(payload_lines):
        description = str(line_payload.get("description") or line_payload.get("itemName") or "").strip()
        if not description:
            raise RequestValidationError("Invoice validation failed.", {f"lineItems[{index}].description": "Description is required."})
        mapped_item_id = line_payload.get("inventoryItemId")
        inventory_item = None
        if mapped_item_id:
            inventory_item = InventoryItem.query.filter_by(id=int(mapped_item_id), organization_id=organization_id, location_id=invoice.location_id).first()
            if inventory_item is None:
                raise RequestValidationError("Invoice validation failed.", {f"lineItems[{index}].inventoryItemId": "That inventory item is not available for this location."})

        quantity = _to_quantity(line_payload.get("quantity", 0), field=f"lineItems[{index}].quantity", required=False)
        unit_price = _to_decimal(line_payload.get("unitPrice", 0), field=f"lineItems[{index}].unitPrice", required=False)
        line_total = _to_decimal(line_payload.get("lineTotal", quantity * unit_price), field=f"lineItems[{index}].lineTotal", required=False)
        confidence = _to_decimal(line_payload.get("confidence", 0), field=f"lineItems[{index}].confidence", required=False, places="0.0001")
        conversion_factor = _to_quantity(line_payload.get("conversionFactor", 1), field=f"lineItems[{index}].conversionFactor", required=False)
        previous_price = line_payload.get("previousUnitPrice")
        price_change_percent = line_payload.get("priceChangePercent")
        line_map.append(
            PurchaseInvoiceLine(
                invoice=invoice,
                inventory_item_id=inventory_item.id if inventory_item else None,
                line_index=index,
                description=description,
                normalized_description=_normalize_name(str(line_payload.get("normalizedDescription") or description)),
                purchase_unit=str(line_payload.get("purchaseUnit") or "each").strip(),
                inventory_unit=str(line_payload.get("inventoryUnit") or (inventory_item.stock_unit if inventory_item else "each")).strip(),
                conversion_factor=conversion_factor,
                quantity=quantity,
                unit_price=unit_price,
                line_total=line_total,
                confidence=confidence,
                needs_review=bool(line_payload.get("needsReview", True)),
                previous_unit_price=_to_decimal(previous_price, field=f"lineItems[{index}].previousUnitPrice", required=False) if previous_price not in (None, "") else None,
                price_change_percent=_to_decimal(price_change_percent, field=f"lineItems[{index}].priceChangePercent", required=False, places="0.01") if price_change_percent not in (None, "") else None,
                note=str(line_payload.get("note") or "").strip(),
            )
        )
    invoice.lines = line_map


def _sync_supplier_item_mappings(invoice: PurchaseInvoice, actor_id: int):
    now = _now()
    with db.session.no_autoflush:
        for line in invoice.lines:
            if line.inventory_item_id is None:
                continue
            if line.conversion_factor <= 0:
                raise RequestValidationError("Invoice validation failed.", {f"lineItems[{line.line_index}].conversionFactor": "Conversion factor must be greater than zero."})
            inventory_item = InventoryItem.query.filter_by(id=line.inventory_item_id, organization_id=invoice.organization_id, location_id=invoice.location_id).first()
            if inventory_item is None:
                continue
            mapping = SupplierItemMapping.query.filter_by(
                organization_id=invoice.organization_id,
                supplier_id=invoice.supplier_id,
                inventory_item_id=inventory_item.id,
                normalized_supplier_item_name=_normalize_name(line.description),
            ).first()
            if mapping is None:
                mapping = SupplierItemMapping(
                    organization_id=invoice.organization_id,
                    supplier_id=invoice.supplier_id,
                    inventory_item_id=inventory_item.id,
                    supplier_item_name=line.description,
                    normalized_supplier_item_name=_normalize_name(line.description),
                    purchase_unit=line.purchase_unit,
                    inventory_unit=line.inventory_unit or inventory_item.stock_unit,
                    conversion_factor=line.conversion_factor,
                    last_seen_at=invoice.invoice_date,
                    created_by_user_id=actor_id,
                    updated_by_user_id=actor_id,
                )
                db.session.add(mapping)
            else:
                mapping.supplier_item_name = line.description
                mapping.purchase_unit = line.purchase_unit
                mapping.inventory_unit = line.inventory_unit or inventory_item.stock_unit
                mapping.conversion_factor = line.conversion_factor
                mapping.last_seen_at = invoice.invoice_date
                mapping.updated_by_user_id = actor_id
            line.supplier_item_mapping = mapping


def lock_inventory_items(organization_id: int, location_id: int, item_ids) -> dict[int, InventoryItem]:
    """Lock inventory item rows (``SELECT ... FOR UPDATE``) and return them keyed by id (#248).

    Every writer that reads ``current_on_hand`` and then writes a movement plus the new on-hand
    (receipt, invoice correction, manual adjustment, waste, count finalize) must call this *before*
    reading the quantity, so concurrent writers serialize instead of losing updates. Rows are
    locked in ascending item-id order (the order the POS consumption paths and the import use),
    which makes two multi-item writers over overlapping items deadlock-free. ``populate_existing``
    overwrites any copy already in the session identity map, so a stale ORM object cannot defeat
    the lock; later queries in the same transaction (READ COMMITTED) also see the winner's commits.
    Items outside the organization/location are simply not returned.
    """
    ids = sorted({int(item_id) for item_id in item_ids if item_id is not None})
    if not ids:
        return {}
    rows = (
        InventoryItem.query.execution_options(populate_existing=True)
        .filter(
            InventoryItem.id.in_(ids),
            InventoryItem.organization_id == organization_id,
            InventoryItem.location_id == location_id,
        )
        .order_by(InventoryItem.id.asc())
        .with_for_update()
        .all()
    )
    return {row.id: row for row in rows}


def _record_receipt(invoice: PurchaseInvoice, actor_id: int):
    if invoice.status in {"Completed", "Corrected"}:
        raise RequestValidationError("Invoice already received.", {"invoice": "This invoice has already been received."})

    mapped_lines = [line for line in invoice.lines if line.inventory_item_id]
    if not mapped_lines:
        raise RequestValidationError("Invoice receipt failed.", {"lineItems": "Map at least one line to inventory before receiving."})

    unmapped = [line.description for line in invoice.lines if not line.inventory_item_id]
    if unmapped:
        raise RequestValidationError("Invoice receipt failed.", {"lineItems": f"Map all invoice lines before receiving. Unmapped: {', '.join(unmapped[:3])}{'...' if len(unmapped) > 3 else ''}"})

    review = purchase_review_summary(invoice)
    if review["blockers"]:
        raise RequestValidationError("Invoice receipt failed.", {"review": "Resolve invoice review blockers before receiving."})

    now = _now()
    locked_items = lock_inventory_items(invoice.organization_id, invoice.location_id, [line.inventory_item_id for line in invoice.lines])
    for line in invoice.lines:
        item = locked_items.get(line.inventory_item_id) if line.inventory_item_id else None
        if item is None:
            continue
        quantity_delta = (Decimal(line.quantity) * Decimal(line.conversion_factor)).quantize(QTY)
        receipt_unit_cost = _receipt_stock_unit_cost(line)
        before = Decimal(item.current_on_hand)
        after = (before + quantity_delta).quantize(QTY)
        # #249 Option A: a positive receipt may lift an existing POS-caused negative without reaching zero.
        if after < 0 and quantity_delta < 0:
            raise RequestValidationError("Inventory receipt failed.", {"inventory": f"Receiving {line.description} would make {item.name} negative."})

        existing = InventoryMovement.query.filter_by(
            organization_id=invoice.organization_id,
            location_id=invoice.location_id,
            source_type="invoice receipt",
            source_record_id=str(invoice.id),
            source_line_id=str(line.id),
        ).first()
        if existing is not None:
            raise RequestValidationError("Invoice already received.", {"invoice": "This invoice has already been received."})

        movement = InventoryMovement(
            organization_id=invoice.organization_id,
            location_id=invoice.location_id,
            inventory_item_id=item.id,
            quantity_delta=quantity_delta,
            quantity_before=before,
            quantity_after=after,
            unit=item.stock_unit,
            source_type="invoice receipt",
            source_record_id=str(invoice.id),
            source_line_id=str(line.id),
            reason=f"Invoice {invoice.invoice_number} received",
            actor_user_id=actor_id,
        )
        item.current_on_hand = after
        item.latest_purchase_price = line.unit_price
        item.last_purchase_unit = line.purchase_unit
        item.last_purchase_conversion_factor = line.conversion_factor
        item.average_unit_cost = weighted_average_inventory_cost(before, item.average_unit_cost, quantity_delta, receipt_unit_cost)
        item.preferred_supplier_name = invoice.supplier.name
        item.last_received_at = now
        item.updated_by_user_id = actor_id
        item.updated_at = now

        mapping = SupplierItemMapping.query.filter_by(
            organization_id=invoice.organization_id,
            supplier_id=invoice.supplier_id,
            inventory_item_id=item.id,
            normalized_supplier_item_name=_normalize_name(line.description),
        ).first()
        if mapping is None:
            mapping = SupplierItemMapping(
                organization_id=invoice.organization_id,
                supplier_id=invoice.supplier_id,
                inventory_item_id=item.id,
                supplier_item_name=line.description,
                normalized_supplier_item_name=_normalize_name(line.description),
                purchase_unit=line.purchase_unit,
                inventory_unit=item.stock_unit,
                conversion_factor=line.conversion_factor,
                last_seen_at=invoice.invoice_date,
                created_by_user_id=actor_id,
                updated_by_user_id=actor_id,
            )
            db.session.add(mapping)
        else:
            mapping.supplier_item_name = line.description
            mapping.purchase_unit = line.purchase_unit
            mapping.inventory_unit = item.stock_unit
            mapping.conversion_factor = line.conversion_factor
            mapping.last_seen_at = now
            mapping.updated_by_user_id = actor_id

        if line.previous_unit_price and line.previous_unit_price > 0:
            line.price_change_percent = (((line.unit_price - line.previous_unit_price) / line.previous_unit_price) * 100).quantize(Decimal("0.1"))
        else:
            line.price_change_percent = None
        line.previous_unit_price = line.previous_unit_price
        line.needs_review = False

        db.session.add(movement)

    invoice.status = "Completed"
    invoice.received_at = now
    invoice.received_by_user_id = actor_id
    invoice.updated_by_user_id = actor_id
    invoice.posted_at = now


def _latest_completed_receipt_line_for_item(organization_id: int, location_id: int, item_id: int, *, excluded_invoice_id: int | None = None):
    query = (
        PurchaseInvoiceLine.query.join(PurchaseInvoice, PurchaseInvoiceLine.invoice_id == PurchaseInvoice.id)
        .filter(
            PurchaseInvoice.organization_id == organization_id,
            PurchaseInvoice.location_id == location_id,
            PurchaseInvoice.status == "Completed",
            PurchaseInvoiceLine.inventory_item_id == item_id,
        )
    )
    if excluded_invoice_id is not None:
        query = query.filter(PurchaseInvoice.id != excluded_invoice_id)
    return query.order_by(
        PurchaseInvoice.invoice_date.desc(),
        PurchaseInvoice.created_at.desc(),
        PurchaseInvoice.id.desc(),
        PurchaseInvoiceLine.line_index.desc(),
    ).first()


def _refresh_inventory_snapshot_from_recent_receipt(
    organization_id: int,
    location_id: int,
    item: InventoryItem,
    *,
    excluded_invoice_id: int | None = None,
    actor_id: int | None = None,
):
    latest_line = _latest_completed_receipt_line_for_item(organization_id, location_id, item.id, excluded_invoice_id=excluded_invoice_id)
    now = _now()
    if actor_id is not None:
        item.updated_by_user_id = actor_id
    item.updated_at = now
    if latest_line is None:
        item.latest_purchase_price = Decimal("0")
        item.last_purchase_unit = item.stock_unit
        item.last_purchase_conversion_factor = Decimal("1")
        item.preferred_supplier_name = ""
        item.supplier_id = None
        item.last_received_at = None
        return

    item.latest_purchase_price = latest_line.unit_price
    item.last_purchase_unit = latest_line.purchase_unit
    item.last_purchase_conversion_factor = latest_line.conversion_factor
    item.preferred_supplier_name = latest_line.invoice.supplier.name if latest_line.invoice and latest_line.invoice.supplier else ""
    item.supplier_id = latest_line.invoice.supplier_id if latest_line.invoice else None
    item.last_received_at = latest_line.invoice.received_at or latest_line.invoice.posted_at or now


INVOICE_VOID_SOURCE_TYPE = "invoice correction"
VOIDED_INVOICE_STATUS = "Corrected"  # legacy status name kept: the UI and reports already treat it as voided


def _find_void_replay(invoice: PurchaseInvoice, idempotency_key: str) -> bool:
    if not idempotency_key:
        return False
    events = AuditEvent.query.filter_by(
        organization_id=invoice.organization_id, event_type="purchases.invoice_corrected", entity_type="purchase_invoice", entity_id=str(invoice.id)
    ).all()
    return any((event.metadata_json or {}).get("idempotencyKey") == idempotency_key for event in events)


def _create_correction_draft(invoice: PurchaseInvoice, actor_id: int) -> PurchaseInvoice:
    """Copy a voided invoice into a new Draft that is reviewed and received as a new transaction (#232).

    The supplier + number is unique per location, so the copy gets a ``-C<n>`` suffix the user can edit
    to the supplier's real corrected number. The original rows are never touched.
    """
    number = 1

    def _candidate(n: int) -> str:
        suffix = f"-C{n}"
        # Reserve room for the suffix so a 120-character original can never truncate back onto itself.
        return f"{invoice.invoice_number[: 120 - len(suffix)]}{suffix}"

    while PurchaseInvoice.query.filter_by(
        organization_id=invoice.organization_id, location_id=invoice.location_id, supplier_id=invoice.supplier_id, invoice_number=_candidate(number)
    ).first() is not None:
        number += 1
    draft = PurchaseInvoice(
        organization_id=invoice.organization_id,
        location_id=invoice.location_id,
        supplier_id=invoice.supplier_id,
        invoice_number=_candidate(number),
        invoice_date=invoice.invoice_date,
        subtotal=invoice.subtotal,
        tax=invoice.tax,
        total_amount=invoice.total_amount,
        notes=f"Corrected copy of invoice {invoice.invoice_number}. {invoice.notes}".strip(),
        status="Draft",
        source_file_name=invoice.source_file_name,
        source_file_type=invoice.source_file_type,
        source_file_key=invoice.source_file_key,
        extracted_text=invoice.extracted_text,
        extraction_status=invoice.extraction_status,
        # The correction is still the same printed document: carry the immutable printed amounts, never the override.
        ocr_printed_subtotal=invoice.ocr_printed_subtotal,
        ocr_printed_tax=invoice.ocr_printed_tax,
        ocr_printed_total=invoice.ocr_printed_total,
        ocr_evidence_captured_at=invoice.ocr_evidence_captured_at,
        corrects_invoice_id=invoice.id,
        created_by_user_id=actor_id,
        updated_by_user_id=actor_id,
    )
    for line in invoice.lines:
        draft.lines.append(
            PurchaseInvoiceLine(
                inventory_item_id=line.inventory_item_id,
                supplier_item_mapping_id=line.supplier_item_mapping_id,
                line_index=line.line_index,
                description=line.description,
                normalized_description=line.normalized_description,
                purchase_unit=line.purchase_unit,
                inventory_unit=line.inventory_unit,
                conversion_factor=line.conversion_factor,
                quantity=line.quantity,
                unit_price=line.unit_price,
                line_total=line.line_total,
                confidence=line.confidence,
                needs_review=True,
                previous_unit_price=line.previous_unit_price,
                note=line.note,
            )
        )
    db.session.add(draft)
    return draft


def _void_received_invoice(invoice_id: int, organization, location, reason: str, idempotency_key: str, create_draft: bool):
    """Void a received invoice with append-only compensating movements, exactly once (#232).

    Order matters: the invoice row is locked first (so a concurrent void sees the committed result),
    then the item rows in id order (#248), then every line is validated *before* anything is written,
    so a failure leaves no partial state. Returns a Flask ``(response, status)`` tuple.
    """
    invoice = (
        PurchaseInvoice.query.execution_options(populate_existing=True)
        .filter_by(id=invoice_id, organization_id=organization.id, location_id=location.id)
        .with_for_update()
        .first()
    )
    if invoice is None:
        db.session.rollback()
        return json_error("Purchase invoice not found.", 404)
    if invoice.status == VOIDED_INVOICE_STATUS:
        replay = _find_void_replay(invoice, idempotency_key)
        db.session.rollback()
        if replay:
            body = serialize_purchase_invoice(invoice)
            body["replayed"] = True
            return jsonify(body), 200
        return json_error("This invoice has already been corrected.", 409)
    if invoice.status != "Completed":
        db.session.rollback()
        return json_error("Only completed invoices can be corrected.", 409)

    locked_items = lock_inventory_items(invoice.organization_id, invoice.location_id, [line.inventory_item_id for line in invoice.lines])
    if InventoryMovement.query.filter_by(
        organization_id=invoice.organization_id, location_id=invoice.location_id, source_type=INVOICE_VOID_SOURCE_TYPE, source_record_id=str(invoice.id)
    ).first() is not None:
        db.session.rollback()
        return json_error("This invoice has already been corrected.", 409)

    plans: list[tuple[PurchaseInvoiceLine, InventoryItem, InventoryMovement]] = []
    for line in invoice.lines:
        if line.inventory_item_id is None:
            continue
        item = locked_items.get(line.inventory_item_id)
        receipt_movement = InventoryMovement.query.filter_by(
            organization_id=invoice.organization_id,
            location_id=invoice.location_id,
            source_type="invoice receipt",
            source_record_id=str(invoice.id),
            source_line_id=str(line.id),
        ).first()
        if item is None or receipt_movement is None:
            db.session.rollback()
            return json_error("This invoice cannot be corrected because its receipt movements are missing.", 409)
        if receipt_movement.unit != item.stock_unit:
            db.session.rollback()
            return json_error(
                "This invoice cannot be corrected because an item's stock unit changed after it was received.",
                409,
                errors={"inventory": f"{item.name} was received in {receipt_movement.unit} but is now counted in {item.stock_unit}."},
            )
        plans.append((line, item, receipt_movement))

    # Safety check per item across all of its lines: stock must still cover what this receipt added.
    shortages: dict[str, str] = {}
    totals: dict[int, Decimal] = {}
    for _, item, receipt_movement in plans:
        totals[item.id] = totals.get(item.id, Decimal("0")) + Decimal(receipt_movement.quantity_delta)
    for item_id, received in totals.items():
        item = locked_items[item_id]
        on_hand = Decimal(item.current_on_hand)
        if (on_hand - received).quantize(QTY) < 0:
            shortages[f"inventory.{item.id}"] = (
                f"{item.name}: this invoice added {received.normalize():f} {item.stock_unit} but only {on_hand.normalize():f} {item.stock_unit} is on hand now "
                "(the stock was used or adjusted after the receipt). Resolve the stock first, then void again."
            )
    if shortages:
        db.session.rollback()
        return json_error("This invoice cannot be corrected because stock has already moved.", 409, errors=shortages)

    now = _now()
    affected_items: set[int] = set()
    movement_ids: list[int] = []
    for line, item, receipt_movement in plans:
        correction_delta = (Decimal(receipt_movement.quantity_delta) * Decimal("-1")).quantize(QTY)
        before = Decimal(item.current_on_hand)
        after = (before + correction_delta).quantize(QTY)
        movement = InventoryMovement(
            organization_id=invoice.organization_id,
            location_id=invoice.location_id,
            inventory_item_id=item.id,
            quantity_delta=correction_delta,
            quantity_before=before,
            quantity_after=after,
            unit=item.stock_unit,
            source_type=INVOICE_VOID_SOURCE_TYPE,
            source_record_id=str(invoice.id),
            source_line_id=str(line.id),
            reason=f"Correction for invoice {invoice.invoice_number}: {reason}",
            actor_user_id=current_user.id,
        )
        item.current_on_hand = after
        item.average_unit_cost = reverse_weighted_average_inventory_cost(
            before, item.average_unit_cost, Decimal(receipt_movement.quantity_delta), _receipt_stock_unit_cost(line)
        )
        item.updated_by_user_id = current_user.id
        item.updated_at = now
        affected_items.add(item.id)
        db.session.add(movement)

    invoice.status = VOIDED_INVOICE_STATUS
    invoice.voided_at = now
    invoice.voided_by_user_id = current_user.id
    invoice.void_reason = reason
    invoice.updated_by_user_id = current_user.id
    invoice.posted_at = now
    try:
        db.session.flush()  # the unique movement source key is the database backstop for exactly-once
    except IntegrityError:
        db.session.rollback()
        return json_error("This invoice has already been corrected.", 409)

    for item_id in sorted(affected_items):
        _refresh_inventory_snapshot_from_recent_receipt(
            invoice.organization_id, invoice.location_id, locked_items[item_id], excluded_invoice_id=invoice.id, actor_id=current_user.id
        )
    draft = _create_correction_draft(invoice, current_user.id) if create_draft else None
    if draft is not None:
        db.session.flush()
        db.session.expire(invoice, ["corrected_by_invoice_id"])  # loaded before the draft existed
    record_audit_event(
        event_type="purchases.invoice_corrected",
        entity_type="purchase_invoice",
        entity_id=invoice.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={
            "invoiceNumber": invoice.invoice_number,
            "reason": reason,
            "affectedItemIds": sorted(affected_items),
            "idempotencyKey": idempotency_key,
            "correctionDraftInvoiceId": draft.id if draft is not None else None,
        },
    )
    body = serialize_purchase_invoice(invoice)
    body["replayed"] = False
    return _commit_json(body)


def _void_invoice_route(invoice_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "purchases.manage")
    if permission_error is not None:
        return permission_error
    payload = _json_body()
    reason = str(payload.get("reason") or "").strip()
    if not reason:
        return json_error("Validation failed.", 400, errors={"reason": "Enter a correction reason."})
    idempotency_key = _reversal_idempotency_key(payload)
    create_draft = bool(payload.get("createCorrectionDraft", False))
    try:
        return _void_received_invoice(invoice_id, organization, location, reason, idempotency_key, create_draft)
    except Exception:
        db.session.rollback()
        raise


@bp.post("/api/pilot/purchases/invoices/<int:invoice_id>/void")
@login_required
def void_purchase_invoice(invoice_id: int):
    """Void a received invoice (compensating movements, once) and optionally open a linked corrected draft (#232)."""
    return _void_invoice_route(invoice_id)


@bp.post("/api/pilot/purchases/invoices/<int:invoice_id>/correct")
@login_required
def correct_purchase_invoice(invoice_id: int):
    """Backward-compatible alias of the void endpoint (same service, same guarantees)."""
    return _void_invoice_route(invoice_id)


@bp.get("/api/pilot/bootstrap")
@login_required
def bootstrap():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, locations, location = context
    permission_error = _require_role(membership, "operational.read")
    if permission_error is not None:
        return permission_error
    return (
        jsonify(
            {
                "user": {
                    "id": current_user.id,
                    "email": current_user.email,
                },
                "membershipRole": membership.role,
                "organization": {
                    "id": organization.id,
                    "name": organization.name,
                },
                "locations": [serialize_location(entry) for entry in locations],
                "currentLocation": serialize_location(location),
            }
        ),
        200,
    )


@bp.post("/api/locations/current")
@login_required
def set_current_location():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, locations, _ = context
    permission_error = _require_role(membership, "operational.read")
    if permission_error is not None:
        return permission_error
    payload = _json_body()
    location_id = _to_int(payload.get("locationId"), field="locationId")
    location = _check_location_access(location_id, locations)
    if location is None:
        return json_error("That location is not available to the current account.", 403)
    session["pilot_current_location_id"] = location.id
    record_audit_event(
        event_type="tenant.location_selected",
        entity_type="restaurant_location",
        entity_id=location.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"source": "legacy-location-endpoint", "membershipRole": membership.role},
    )
    response_payload = {"currentLocation": serialize_location(location)}
    return _commit_json(response_payload)


@bp.patch("/api/pilot/locations/<int:location_id>")
@login_required
def update_pilot_location(location_id: int):
    """Update the active tenant's own location settings.

    This deliberately lives with the pilot API rather than the platform-admin
    configuration endpoints: the selected location is already tenant-scoped by
    ``_require_context`` and operational writers use the same permission gate.
    """
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, locations, _ = context
    permission_error = _require_role(membership, "organization.manage")
    if permission_error is not None:
        return permission_error
    location = _check_location_access(location_id, locations)
    if location is None or location.organization_id != organization.id:
        return json_error("That location is not available to the current account.", 403)

    payload = _json_body()
    fields = ("name", "addressLine1", "addressLine2", "city", "region", "postalCode", "country", "timezone")
    values = {field: str(payload.get(field, getattr(location, re.sub(r"(?<!^)(?=[A-Z])", "_", field).lower(), ""))).strip() for field in fields}
    if not values["name"]:
        raise RequestValidationError("Validation failed.", {"name": "Location name is required."})
    if not values["timezone"]:
        raise RequestValidationError("Validation failed.", {"timezone": "Timezone is required."})
    try:
        ZoneInfo(values["timezone"])
    except ZoneInfoNotFoundError:
        raise RequestValidationError("Validation failed.", {"timezone": "Use a valid IANA timezone, such as America/Toronto."}) from None

    location.name = values["name"]
    location.address_line1 = values["addressLine1"]
    location.address_line2 = values["addressLine2"]
    location.city = values["city"]
    location.region = values["region"]
    location.postal_code = values["postalCode"]
    location.country = values["country"] or "Canada"
    location.timezone = values["timezone"]
    record_audit_event(event_type="tenant.location_updated", entity_type="restaurant_location", entity_id=location.id, organization_id=organization.id, location_id=location.id, actor_user_id=current_user.id, metadata={"source": "pilot-settings"})
    return _commit_json({"location": serialize_location(location)})


@bp.get("/api/pilot/dashboard")
@login_required
def dashboard():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "operational.read")
    if permission_error is not None:
        return permission_error
    snapshot = _dashboard_snapshot(location.id, location=location)
    if organization_has_enabled_module(organization.id, "REPORTING"):
        business_date = datetime.now(timezone.utc).date()
        summaries = (
            SquareDailySalesSummary.query.filter_by(restaurant_location_id=location.id)
            .order_by(SquareDailySalesSummary.sale_date.desc())
            .limit(8)
            .all()
        )
        today_summaries = [summary for summary in summaries if summary.sale_date == business_date]
        total_collected = sum((Decimal(str(summary.net_amount or 0)) for summary in today_summaries), Decimal("0"))
        order_count = sum(int(summary.order_count or 0) for summary in today_summaries)
        snapshot["insights"] = {
            "today": {
                "totalCollected": float(total_collected),
                "orderCount": order_count,
                "topMenuItem": None,
            },
            "week": {
                "totalCollected": float(sum((Decimal(str(summary.net_amount or 0)) for summary in summaries), Decimal("0"))),
                "salesChange": None,
                "purchaseSpendChange": None,
            },
            "estimatedFoodCost": {"estimatedFoodCostPercent": None, "costCoveragePercent": 0, "costReadySalesAmount": 0, "totalMappedMenuSalesAmount": 0},
            "exceptions": [],
        }
    return jsonify(snapshot), 200


@bp.get("/api/pilot/pos/location-status")
@login_required
def pos_location_status():
    """Authoritative per-location POS provider state (read-only; minimum necessary fields).

    Scoped to the caller's current organization and a location of that organization. Returns provider
    names only: no merchant ids, tokens or mapping counts. ``status`` is ``conflict`` when more than one
    provider is active (workspaces stay blocked until an owner removes a mapping elsewhere).
    """
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, locations, current = context
    permission_error = _require_role(membership, "operational.read")
    if permission_error is not None:
        return permission_error
    raw_location_id = request.args.get("locationId")
    if raw_location_id in (None, ""):
        location = current
    else:
        try:
            location = _check_location_access(int(raw_location_id), locations)
        except ValueError:
            return json_error("locationId must be a number.", 400)
        if location is None:
            return json_error("Location not found.", 404)
    providers = [provider.value for provider in active_providers(location.id, organization.id)]
    status = "conflict" if len(providers) > 1 else providers[0] if providers else "unconnected"
    return jsonify({"locationId": location.id, "activeProviders": providers, "status": status, "canManage": membership.role == "owner"}), 200


@bp.get("/api/pilot/usage-variance")
@login_required
def usage_variance():
    """Provider-neutral read-only Usage & Variance for one location (#439). Never imports or writes anything."""
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, locations, current = context
    permission_error = _require_role(membership, "operational.read")
    if permission_error is not None:
        return permission_error
    raw_location_id = request.args.get("locationId")
    if raw_location_id in (None, ""):
        location = current
    else:
        try:
            location = _check_location_access(int(raw_location_id), locations)
        except ValueError:
            return json_error("locationId must be a number.", 400)
        if location is None:
            return json_error("Location not found.", 404)
    try:
        start_date = date.fromisoformat(request.args.get("startDate") or "")
        end_date = date.fromisoformat(request.args.get("endDate") or "")
    except ValueError:
        return json_error("startDate and endDate are required and must use YYYY-MM-DD format.", 400)
    from .usage_variance import build_usage_variance
    return jsonify(build_usage_variance(organization, location, start_date, end_date)), 200


@bp.get("/api/pilot/reports")
@login_required
def reports():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    _, membership, _, location = context
    permission_error = _require_role(membership, "operational.read")
    if permission_error is not None:
        return permission_error
    view = request.args.get("view", "daily")
    if view not in {"daily", "weekly"}:
        return json_error("Report view must be daily or weekly.", 400)
    selected_date = request.args.get("date") or request.args.get("startDate")
    end_value = request.args.get("endDate")
    try:
        report_date = date.fromisoformat(selected_date) if selected_date else None
        end_date = date.fromisoformat(end_value) if end_value else None
    except ValueError:
        return json_error("Report dates must use YYYY-MM-DD format.", 400)
    if view == "weekly" and report_date and end_date and report_date > end_date:
        return json_error("Weekly report startDate must be on or before endDate.", 400)
    from .reporting import build_report
    return jsonify(build_report(location=location, view=view, start=report_date, end=end_date)), 200


@bp.get("/api/pilot/attention")
@login_required
def attention():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "operational.read")
    if permission_error is not None:
        return permission_error
    items = InventoryItem.query.filter_by(organization_id=organization.id, location_id=location.id, active=True).all()
    reorder_count = sum(1 for item in items if _status_for_item(item)["status"] in {"Reorder now", "Out of stock"})
    return jsonify({"reorder": {"count": reorder_count}}), 200


@bp.post("/api/pilot/purchases/ocr")
@login_required
def purchases_ocr():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    _, membership, _, _ = context
    permission_error = _require_role(membership, "purchases.manage")
    if permission_error is not None:
        return permission_error

    uploaded = request.files.get("file")
    if not uploaded:
        return json_error("No invoice file uploaded.", 400)
    if not uploaded.filename:
        return json_error("The uploaded file is missing a filename.", 400)
    try:
        content = uploaded.read()
        validate_upload_content(uploaded.filename, content, ALLOWED_INVOICE_EXTENSIONS)
        parsed = extract_invoice_document(uploaded.filename, content, uploaded.mimetype or "")
    except InvoiceOCRTemporaryFailure as exc:
        return json_error(str(exc), 503)
    except (ValueError, InvoiceOCRFailure) as exc:
        return json_error(str(exc), 422)
    # Signed, server-issued record of what the document printed; saving the draft stores it durably (#169).
    organization, _, _, location = context
    parsed["evidenceToken"] = ocr_evidence.issue_token(parsed, organization_id=organization.id, location_id=location.id, user_id=current_user.id)
    return jsonify(parsed), 200


@bp.get("/api/pilot/purchases")
@login_required
def purchases():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    _, membership, _, location = context
    permission_error = _require_role(membership, "operational.read")
    if permission_error is not None:
        return permission_error
    invoices = (
        PurchaseInvoice.query.filter_by(location_id=location.id)
        .options(
            joinedload(PurchaseInvoice.supplier),
            selectinload(PurchaseInvoice.lines).joinedload(PurchaseInvoiceLine.inventory_item),
        )
        .order_by(PurchaseInvoice.invoice_date.desc(), PurchaseInvoice.created_at.desc())
        .all()
    )
    suppliers = Supplier.query.filter_by(organization_id=location.organization_id, is_active=True).order_by(Supplier.name.asc()).all()
    purchase_lines = [line for invoice in invoices for line in invoice.lines]
    price_changes = [change for change in _price_changes_for_location(location.id, invoices=invoices) if change["status"] in {"Increased", "Decreased"}]
    ready_for_csv = sum(1 for invoice in invoices if invoice.status == "Completed")
    first_of_month = _business_month_start(location)
    received_this_month = sum(1 for invoice in invoices if invoice.status == "Completed" and invoice.invoice_date >= first_of_month)
    needs_review = sum(1 for invoice in invoices if invoice.status == "Draft")
    needs_mapping = sum(1 for invoice in invoices if invoice.status == "Ready" and any(not line.inventory_item_id for line in invoice.lines))
    return (
        jsonify(
            {
                "invoices": [serialize_purchase_invoice(invoice) for invoice in invoices],
                "suppliers": [serialize_supplier(supplier) for supplier in suppliers],
                "purchaseLines": [serialize_purchase_invoice_line(line) for line in purchase_lines],
                "priceChanges": price_changes,
                "summary": {
                    "thisMonthSpend": round(sum(float(invoice.total_amount) for invoice in invoices if _is_month_to_date_spend(invoice, first_of_month)), 2),
                    "receivedThisMonth": received_this_month,
                    "uploadsNeedingReview": needs_review,
                    "priceChangesFlagged": len(price_changes),
                    "mappedItems": sum(1 for line in purchase_lines if line.inventory_item_id),
                    "exportReady": ready_for_csv,
                    "needsMapping": needs_mapping,
                },
                "exportReadiness": {
                    "readyForCsv": ready_for_csv,
                    "needsReview": needs_review,
                    "needsMapping": needs_mapping,
                    "quickBooksFutureOnly": True,
                },
            }
        ),
        200,
    )


@bp.get("/api/pilot/suppliers")
@login_required
def suppliers():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "suppliers.manage")
    if permission_error is not None:
        return permission_error
    supplier_rows = Supplier.query.filter_by(organization_id=organization.id).order_by(Supplier.is_active.desc(), Supplier.name.asc()).all()
    inventory_items = InventoryItem.query.filter_by(organization_id=organization.id, location_id=location.id).all()
    invoices = (
        PurchaseInvoice.query.filter_by(organization_id=organization.id, location_id=location.id)
        .options(joinedload(PurchaseInvoice.supplier))
        .all()
    )
    mappings = (
        SupplierItemMapping.query.filter_by(organization_id=organization.id)
        .options(joinedload(SupplierItemMapping.inventory_item))
        .all()
    )
    item_counts: dict[int, int] = {}
    invoice_counts: dict[int, int] = {}
    mapping_counts: dict[int, int] = {}
    latest_invoice_dates: dict[int, date] = {}
    for item in inventory_items:
        if item.supplier_id is None:
            continue
        item_counts[item.supplier_id] = item_counts.get(item.supplier_id, 0) + 1
    for mapping in mappings:
        mapping_counts[mapping.supplier_id] = mapping_counts.get(mapping.supplier_id, 0) + 1
    for invoice in invoices:
        supplier_id = invoice.supplier_id
        if supplier_id is None:
            continue
        invoice_counts[supplier_id] = invoice_counts.get(supplier_id, 0) + 1
        previous = latest_invoice_dates.get(supplier_id)
        if previous is None or invoice.invoice_date > previous:
            latest_invoice_dates[supplier_id] = invoice.invoice_date
    invoices_by_supplier: dict[int, list[PurchaseInvoice]] = {}
    for invoice in sorted(invoices, key=lambda entry: (entry.invoice_date, entry.created_at), reverse=True):
        invoices_by_supplier.setdefault(invoice.supplier_id, []).append(invoice)
    mappings_by_supplier: dict[int, list[SupplierItemMapping]] = {}
    for mapping in sorted(mappings, key=lambda entry: (entry.updated_at or entry.created_at, entry.created_at), reverse=True):
        mappings_by_supplier.setdefault(mapping.supplier_id, []).append(mapping)
    return (
        jsonify(
            {
                "suppliers": [
                    _serialize_supplier_with_counts(
                        supplier,
                        inventory_item_count=item_counts.get(supplier.id, 0),
                        purchase_invoice_count=invoice_counts.get(supplier.id, 0),
                        supplier_item_mapping_count=mapping_counts.get(supplier.id, 0),
                        latest_invoice_date=latest_invoice_dates.get(supplier.id),
                        historical_reference_count=item_counts.get(supplier.id, 0) + invoice_counts.get(supplier.id, 0) + mapping_counts.get(supplier.id, 0),
                        recent_invoices=[
                            {
                                "id": invoice.id,
                                "invoiceNumber": invoice.invoice_number,
                                "invoiceDate": invoice.invoice_date.isoformat(),
                                "status": invoice.status,
                                "totalAmount": decimal_to_float(invoice.total_amount) or 0,
                            }
                            for invoice in invoices_by_supplier.get(supplier.id, [])[:3]
                        ],
                        recent_mappings=[
                            {
                                "id": mapping.id,
                                "supplierItemName": mapping.supplier_item_name,
                                "inventoryItemName": mapping.inventory_item.name if mapping.inventory_item else "",
                                "purchaseUnit": mapping.purchase_unit,
                                "inventoryUnit": mapping.inventory_unit,
                                "conversionFactor": decimal_to_float(mapping.conversion_factor) or 1,
                                "lastSeenAt": isoformat(mapping.last_seen_at),
                            }
                            for mapping in mappings_by_supplier.get(supplier.id, [])[:3]
                        ],
                    )
                    for supplier in supplier_rows
                ]
            }
        ),
        200,
    )


@bp.post("/api/pilot/suppliers")
@login_required
def create_supplier():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, _ = context
    permission_error = _require_role(membership, "suppliers.manage")
    if permission_error is not None:
        return permission_error
    payload = _validate_supplier_payload(_json_body())
    name = str(payload.get("name") or "").strip()
    normalized = _normalize_name(name)
    existing = Supplier.query.filter_by(organization_id=organization.id, normalized_name=normalized).first()
    if existing is not None:
        return json_error("A supplier with that name already exists.", 409)
    supplier = Supplier(
        organization_id=organization.id,
        name=name,
        normalized_name=normalized,
        category_focus=str(payload.get("categoryFocus") or "Other").strip() or "Other",
        contact_name=str(payload.get("contactName") or "").strip(),
        contact_phone=str(payload.get("contactPhone") or "").strip(),
        contact_email=str(payload.get("contactEmail") or "").strip(),
        ordering_notes=str(payload.get("orderingNotes") or "").strip(),
        notes=str(payload.get("notes") or "").strip(),
        is_active=bool(payload.get("isActive", True)),
    )
    db.session.add(supplier)
    db.session.flush()
    record_audit_event(
        event_type="suppliers.created",
        entity_type="supplier",
        entity_id=supplier.id,
        organization_id=organization.id,
        actor_user_id=current_user.id,
        metadata={"supplierName": supplier.name, "categoryFocus": supplier.category_focus, "isActive": supplier.is_active},
    )
    response_payload = _serialize_supplier_with_counts(supplier)
    return _commit_json(response_payload, 201)


@bp.patch("/api/pilot/suppliers/<int:supplier_id>")
@login_required
def update_supplier(supplier_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, _ = context
    permission_error = _require_role(membership, "suppliers.manage")
    if permission_error is not None:
        return permission_error
    supplier = Supplier.query.filter_by(id=supplier_id, organization_id=organization.id).first()
    if supplier is None:
        return json_error("Supplier not found.", 404)
    payload = _json_body()
    if "name" in payload:
        _validate_supplier_payload(payload)
    if "name" in payload:
        name = str(payload.get("name") or "").strip()
        if not name:
            return json_error("Validation failed.", 400, errors={"name": "Supplier name is required."})
        normalized = _normalize_name(name)
        duplicate = Supplier.query.filter(
            Supplier.organization_id == organization.id,
            Supplier.normalized_name == normalized,
            Supplier.id != supplier.id,
        ).first()
        if duplicate is not None:
            return json_error("A supplier with that name already exists.", 409)
        supplier.name = name
        supplier.normalized_name = normalized
    if "categoryFocus" in payload:
        supplier.category_focus = str(payload.get("categoryFocus") or "Other").strip() or "Other"
    if "contactName" in payload:
        supplier.contact_name = str(payload.get("contactName") or "").strip()
    if "contactPhone" in payload:
        supplier.contact_phone = str(payload.get("contactPhone") or "").strip()
    if "contactEmail" in payload:
        contact_email = str(payload.get("contactEmail") or "").strip()
        if contact_email and ("@" not in contact_email or "." not in contact_email.rsplit("@", 1)[-1]):
            return json_error("Validation failed.", 400, errors={"contactEmail": "Enter a valid email address."})
        supplier.contact_email = contact_email
    if "orderingNotes" in payload:
        supplier.ordering_notes = str(payload.get("orderingNotes") or "").strip()
    if "notes" in payload:
        supplier.notes = str(payload.get("notes") or "").strip()
    if "isActive" in payload:
        supplier.is_active = bool(payload.get("isActive"))
    record_audit_event(
        event_type="suppliers.updated",
        entity_type="supplier",
        entity_id=supplier.id,
        organization_id=organization.id,
        actor_user_id=current_user.id,
        metadata={"supplierName": supplier.name, "isActive": supplier.is_active},
    )
    response_payload = _serialize_supplier_with_counts(supplier)
    return _commit_json(response_payload)


def _parse_mapping_payload(payload: dict, *, partial: bool) -> tuple[dict, dict]:
    values: dict = {}
    errors: dict = {}
    if not partial or "supplierItemName" in payload:
        name = str(payload.get("supplierItemName") or "").strip()
        if not name:
            errors["supplierItemName"] = "Supplier item name is required."
        elif len(name) > 255:
            errors["supplierItemName"] = "Supplier item name is too long."
        else:
            values["supplierItemName"] = name
    if not partial or "inventoryItemId" in payload:
        try:
            values["inventoryItemId"] = int(payload.get("inventoryItemId"))
        except (TypeError, ValueError):
            errors["inventoryItemId"] = "Choose an inventory item."
    for key in ("purchaseUnit", "inventoryUnit"):
        if not partial or key in payload:
            unit = str(payload.get(key) or "").strip()
            if not unit or len(unit) > 60:
                errors[key] = "Unit is required."
            else:
                values[key] = unit
    if not partial or "conversionFactor" in payload:
        try:
            factor = Decimal(str(payload.get("conversionFactor")))
            if not factor.is_finite() or factor <= 0 or factor >= Decimal("100000000"):
                raise ValueError
            values["conversionFactor"] = factor.quantize(Decimal("0.0001"))
            if values["conversionFactor"] <= 0:
                raise ValueError
        except (ArithmeticError, ValueError):
            errors["conversionFactor"] = "Conversion factor must be greater than 0."
    return values, errors


def _mapping_duplicate(organization_id: int, supplier_id: int, inventory_item_id: int, name: str, exclude_id: int | None = None):
    query = SupplierItemMapping.query.filter(
        SupplierItemMapping.organization_id == organization_id,
        SupplierItemMapping.supplier_id == supplier_id,
        SupplierItemMapping.inventory_item_id == inventory_item_id,
        SupplierItemMapping.normalized_supplier_item_name == _normalize_name(name),
    )
    if exclude_id is not None:
        query = query.filter(SupplierItemMapping.id != exclude_id)
    return query.first()


def _location_mappings(organization_id: int, location_id: int):
    """Mappings visible in one location: SupplierItemMapping has no location_id, so scope through its inventory item."""
    return (
        SupplierItemMapping.query.join(InventoryItem, InventoryItem.id == SupplierItemMapping.inventory_item_id)
        .filter(
            SupplierItemMapping.organization_id == organization_id,
            InventoryItem.organization_id == organization_id,
            InventoryItem.location_id == location_id,
        )
    )


def _mapping_conflict_response():
    db.session.rollback()
    return json_error("That supplier item is already mapped to this inventory item.", 409)


@bp.get("/api/pilot/suppliers/<int:supplier_id>/item-mappings")
@login_required
def list_supplier_item_mappings(supplier_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "suppliers.manage")
    if permission_error is not None:
        return permission_error
    if Supplier.query.filter_by(id=supplier_id, organization_id=organization.id).first() is None:
        return json_error("Supplier not found.", 404)
    rows = (
        _location_mappings(organization.id, location.id)
        .filter(SupplierItemMapping.supplier_id == supplier_id)
        .options(joinedload(SupplierItemMapping.inventory_item))
        .order_by(SupplierItemMapping.supplier_item_name.asc(), SupplierItemMapping.id.asc())
        .all()
    )
    return jsonify({"mappings": [_serialize_mapping_row(row) for row in rows]})


def _serialize_mapping_row(mapping: SupplierItemMapping) -> dict:
    payload = serialize_supplier_item_mapping(mapping)
    payload["inventoryItemName"] = mapping.inventory_item.name if mapping.inventory_item is not None else ""
    return payload


def _resolve_mapping_item(organization_id: int, location_id: int, item_id: int):
    return InventoryItem.query.filter_by(id=item_id, organization_id=organization_id, location_id=location_id).first()


@bp.post("/api/pilot/suppliers/<int:supplier_id>/item-mappings")
@login_required
def create_supplier_item_mapping(supplier_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "suppliers.manage")
    if permission_error is not None:
        return permission_error
    mapping_supplier = Supplier.query.filter_by(id=supplier_id, organization_id=organization.id).first()
    if mapping_supplier is None:
        return json_error("Supplier not found.", 404)
    if not mapping_supplier.is_active:
        return json_error("Supplier is archived. Restore it before adding item mappings.", 409, errors={"supplierId": "Supplier is archived."})
    values, errors = _parse_mapping_payload(_json_body(), partial=False)
    if errors:
        return json_error("Validation failed.", 400, errors=errors)
    if _resolve_mapping_item(organization.id, location.id, values["inventoryItemId"]) is None:
        return json_error("Inventory item not found.", 404)
    if _mapping_duplicate(organization.id, supplier_id, values["inventoryItemId"], values["supplierItemName"]) is not None:
        return json_error("That supplier item is already mapped to this inventory item.", 409)
    mapping = SupplierItemMapping(
        organization_id=organization.id,
        supplier_id=supplier_id,
        inventory_item_id=values["inventoryItemId"],
        supplier_item_name=values["supplierItemName"],
        normalized_supplier_item_name=_normalize_name(values["supplierItemName"]),
        purchase_unit=values["purchaseUnit"],
        inventory_unit=values["inventoryUnit"],
        conversion_factor=values["conversionFactor"],
        created_by_user_id=current_user.id,
        updated_by_user_id=current_user.id,
    )
    db.session.add(mapping)
    try:
        db.session.flush()
    except IntegrityError:
        return _mapping_conflict_response()
    record_audit_event(
        event_type="supplier_item_mappings.created",
        entity_type="supplier_item_mapping",
        entity_id=mapping.id,
        organization_id=organization.id,
        actor_user_id=current_user.id,
        metadata={"supplierId": supplier_id, "inventoryItemId": mapping.inventory_item_id, "supplierItemName": mapping.supplier_item_name},
    )
    try:
        db.session.flush()
        db.session.refresh(mapping)
        return _commit_json(_serialize_mapping_row(mapping), 201)
    except IntegrityError:
        return _mapping_conflict_response()


@bp.patch("/api/pilot/suppliers/<int:supplier_id>/item-mappings/<int:mapping_id>")
@login_required
def update_supplier_item_mapping(supplier_id: int, mapping_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "suppliers.manage")
    if permission_error is not None:
        return permission_error
    mapping = _location_mappings(organization.id, location.id).filter(SupplierItemMapping.id == mapping_id, SupplierItemMapping.supplier_id == supplier_id).first()
    if mapping is None:
        return json_error("Mapping not found.", 404)
    values, errors = _parse_mapping_payload(_json_body(), partial=True)
    if errors:
        return json_error("Validation failed.", 400, errors=errors)
    item_id = values.get("inventoryItemId", mapping.inventory_item_id)
    name = values.get("supplierItemName", mapping.supplier_item_name)
    if mapping.supplier is not None and not mapping.supplier.is_active:
        # A historical mapping on an archived supplier stays editable (units, conversion factor, resubmitting
        # the same item/name). Changing the item or the supplier item name would create a new association.
        if item_id != mapping.inventory_item_id or _normalize_name(name) != mapping.normalized_supplier_item_name:
            return json_error(
                "Supplier is archived. Restore it before pointing a mapping at a different item or supplier item name.",
                409,
                errors={"supplierId": "Supplier is archived."},
            )
    if "inventoryItemId" in values and _resolve_mapping_item(organization.id, location.id, item_id) is None:
        return json_error("Inventory item not found.", 404)
    if _mapping_duplicate(organization.id, supplier_id, item_id, name, exclude_id=mapping.id) is not None:
        return json_error("That supplier item is already mapped to this inventory item.", 409)
    mapping.inventory_item_id = item_id
    mapping.supplier_item_name = name
    mapping.normalized_supplier_item_name = _normalize_name(name)
    for key, attr in (("purchaseUnit", "purchase_unit"), ("inventoryUnit", "inventory_unit"), ("conversionFactor", "conversion_factor")):
        if key in values:
            setattr(mapping, attr, values[key])
    mapping.updated_by_user_id = current_user.id
    record_audit_event(
        event_type="supplier_item_mappings.updated",
        entity_type="supplier_item_mapping",
        entity_id=mapping.id,
        organization_id=organization.id,
        actor_user_id=current_user.id,
        metadata={"supplierId": supplier_id, "inventoryItemId": item_id, "supplierItemName": name},
    )
    try:
        db.session.flush()
        db.session.refresh(mapping)
        return _commit_json(_serialize_mapping_row(mapping))
    except IntegrityError:
        return _mapping_conflict_response()


@bp.delete("/api/pilot/suppliers/<int:supplier_id>/item-mappings/<int:mapping_id>")
@login_required
def delete_supplier_item_mapping(supplier_id: int, mapping_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "suppliers.manage")
    if permission_error is not None:
        return permission_error
    mapping = _location_mappings(organization.id, location.id).filter(SupplierItemMapping.id == mapping_id, SupplierItemMapping.supplier_id == supplier_id).first()
    if mapping is None:
        return json_error("Mapping not found.", 404)
    record_audit_event(
        event_type="supplier_item_mappings.deleted",
        entity_type="supplier_item_mapping",
        entity_id=mapping.id,
        organization_id=organization.id,
        actor_user_id=current_user.id,
        metadata={"supplierId": supplier_id, "inventoryItemId": mapping.inventory_item_id, "supplierItemName": mapping.supplier_item_name},
    )
    db.session.delete(mapping)
    return _commit_json({"deleted": True, "id": mapping_id})


@bp.get("/api/pilot/purchases/invoices/<int:invoice_id>")
@login_required
def purchase_invoice_detail(invoice_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "operational.read")
    if permission_error is not None:
        return permission_error
    invoice = PurchaseInvoice.query.filter_by(id=invoice_id, organization_id=organization.id, location_id=location.id).first()
    if invoice is None:
        return json_error("Purchase invoice not found.", 404)
    return jsonify(serialize_purchase_invoice(invoice)), 200


@bp.post("/api/pilot/purchases/invoices")
@login_required
def create_purchase_invoice():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "purchases.manage")
    if permission_error is not None:
        return permission_error
    payload = _validate_invoice_payload(_json_body())
    supplier_name = str(payload.get("supplierName") or payload.get("supplier") or "").strip()
    invoice_number = str(payload.get("invoiceNumber") or "").strip()
    existing_supplier = Supplier.query.filter_by(organization_id=organization.id, normalized_name=_normalize_name(supplier_name)).first()
    if existing_supplier and invoice_number:
        duplicate = PurchaseInvoice.query.filter_by(
            organization_id=organization.id,
            location_id=location.id,
            supplier_id=existing_supplier.id,
            invoice_number=invoice_number,
        ).first()
        if duplicate is not None:
            return json_error("A purchase with this supplier and invoice number already exists.", 409, errors={"duplicateInvoiceId": str(duplicate.id), "duplicateStatus": duplicate.status})
    invoice, supplier = _invoice_from_payload(organization.id, location.id, payload)
    invoice.created_by_user_id = current_user.id
    invoice.updated_by_user_id = current_user.id
    invoice.extraction_status = str(payload.get("extractionStatus") or "manual")
    evidence_error = _attach_ocr_evidence(invoice, payload, organization.id, location.id)
    if evidence_error is not None:
        return evidence_error
    _replace_invoice_lines(invoice, organization.id, list(payload.get("lineItems") or []))
    _sync_supplier_item_mappings(invoice, current_user.id)
    db.session.add(invoice)
    db.session.flush()
    with db.session.no_autoflush:
        for line in invoice.lines:
            if line.inventory_item_id is None:
                continue
            mapping = SupplierItemMapping.query.filter_by(
                organization_id=organization.id,
                supplier_id=supplier.id,
                inventory_item_id=line.inventory_item_id,
                normalized_supplier_item_name=_normalize_name(line.description),
            ).first()
            if mapping:
                line.supplier_item_mapping = mapping
    record_audit_event(
        event_type="purchases.invoice_created",
        entity_type="purchase_invoice",
        entity_id=invoice.invoice_number,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"invoiceId": invoice.id, "invoiceNumber": invoice.invoice_number, "status": invoice.status},
    )
    response_payload = serialize_purchase_invoice(invoice)
    return _commit_json(response_payload, 201)


@bp.get("/api/pilot/purchases/invoices/<int:invoice_id>/preview")
@login_required
def purchase_invoice_preview(invoice_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "operational.read")
    if permission_error is not None:
        return permission_error
    invoice = PurchaseInvoice.query.filter_by(id=invoice_id, organization_id=organization.id, location_id=location.id).first()
    if invoice is None:
        return json_error("Purchase invoice not found.", 404)
    rows = []
    for line in invoice.lines:
        item = InventoryItem.query.filter_by(id=line.inventory_item_id, organization_id=organization.id, location_id=location.id).first() if line.inventory_item_id else None
        quantity_delta = (Decimal(line.quantity) * Decimal(line.conversion_factor)).quantize(QTY)
        before = Decimal(item.current_on_hand) if item else None
        receipt_cost = _receipt_stock_unit_cost(line) if item else None
        after = (before + quantity_delta).quantize(QTY) if before is not None else None
        average_after = weighted_average_inventory_cost(before, item.average_unit_cost, quantity_delta, receipt_cost) if item and receipt_cost is not None else None
        rows.append({
            "lineId": line.id,
            "description": line.description,
            "inventoryItemId": line.inventory_item_id,
            "inventoryItemName": item.name if item else None,
            "unit": item.stock_unit if item else line.inventory_unit,
            "quantityDelta": decimal_to_float(quantity_delta),
            "currentOnHand": decimal_to_float(before),
            "afterOnHand": decimal_to_float(after),
            "averageUnitCostBefore": decimal_to_float(item.average_unit_cost) if item else None,
            "averageUnitCostAfter": decimal_to_float(average_after),
            "receiptUnitCost": decimal_to_float(receipt_cost),
            "priceChangePercent": decimal_to_float(line.price_change_percent),
        })
    return jsonify({"invoiceId": invoice.id, "reviewSummary": serialize_purchase_invoice(invoice)["reviewSummary"], "lines": rows, "mutatesInventory": False}), 200


@bp.patch("/api/pilot/purchases/invoices/<int:invoice_id>")
@login_required
def update_purchase_invoice(invoice_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, _, _, location = context
    permission_error = _require_role(get_current_membership(), "purchases.manage")
    if permission_error is not None:
        return permission_error
    invoice = PurchaseInvoice.query.filter_by(id=invoice_id, organization_id=organization.id, location_id=location.id).first()
    if invoice is None:
        return json_error("Purchase invoice not found.", 404)
    if invoice.status in {"Completed", "Corrected"}:
        return json_error("Completed invoices are read-only.", 409)
    body = _json_body()
    payload = _validate_invoice_payload({**body, "supplierName": body.get("supplierName") or body.get("supplier")})
    # Reject a supplier + invoice-number collision before anything is mutated or flushed (#259).
    duplicate = _find_duplicate_invoice(organization.id, location.id, payload, exclude_invoice_id=invoice.id)
    if duplicate is not None:
        return _duplicate_invoice_response(duplicate)
    try:
        return _apply_invoice_update(organization, location, invoice, payload)
    except IntegrityError:
        # Lost a race with a concurrent create/PATCH that took the number after the check above: roll back everything.
        db.session.rollback()
        racing = _find_duplicate_invoice(organization.id, location.id, payload, exclude_invoice_id=invoice_id)
        if racing is None:
            raise
        return _duplicate_invoice_response(racing)


def _apply_invoice_update(organization, location, invoice: PurchaseInvoice, payload: dict[str, Any]):
    invoice, _ = _invoice_from_payload(organization.id, location.id, payload, existing=invoice)
    invoice.updated_by_user_id = current_user.id
    _replace_invoice_lines(invoice, organization.id, list(payload.get("lineItems") or []))
    _sync_supplier_item_mappings(invoice, current_user.id)
    with db.session.no_autoflush:
        for line in invoice.lines:
            if line.inventory_item_id is None:
                continue
            mapping = SupplierItemMapping.query.filter_by(
                organization_id=organization.id,
                supplier_id=invoice.supplier_id,
                inventory_item_id=line.inventory_item_id,
                normalized_supplier_item_name=_normalize_name(line.description),
            ).first()
            if mapping:
                line.supplier_item_mapping = mapping
    record_audit_event(
        event_type="purchases.invoice_updated",
        entity_type="purchase_invoice",
        entity_id=invoice.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"invoiceNumber": invoice.invoice_number, "status": invoice.status},
    )
    response_payload = serialize_purchase_invoice(invoice)
    return _commit_json(response_payload)


@bp.post("/api/pilot/purchases/invoices/<int:invoice_id>/ocr-override")
@login_required
def override_ocr_discrepancy(invoice_id: int):
    """Audited manual acknowledgement that the saved lines legitimately differ from the printed invoice amount (#169).

    Bound to the exact line total acknowledged: any later line edit invalidates it. The printed amounts are never changed.
    """
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, _, _, location = context
    permission_error = _require_role(get_current_membership(), "purchases.manage")
    if permission_error is not None:
        return permission_error
    invoice = (
        PurchaseInvoice.query.filter_by(id=invoice_id, organization_id=organization.id, location_id=location.id)
        .with_for_update()
        .first()
    )
    if invoice is None:
        return json_error("Purchase invoice not found.", 404)
    if invoice.status in {"Completed", "Corrected"}:
        return json_error("Completed invoices are read-only.", 409)
    if invoice.ocr_evidence_captured_at is None:
        return json_error("This invoice has no OCR evidence to override.", 409)
    body = _json_body()
    reason = str(body.get("reason") or "").strip()
    if len(reason) < 10:
        return json_error("Override failed.", 400, errors={"reason": "Explain why the saved lines differ from the printed invoice (at least 10 characters)."})
    verdict = ocr_evidence.evaluate(invoice)
    if verdict["status"] == "matched":
        return json_error("The saved lines already match the printed invoice amount.", 409)
    if verdict["expectedAmount"] is None:
        return json_error("The invoice amount could not be read, so there is nothing to override.", 409)
    try:
        acknowledged = _to_decimal(body.get("acknowledgedLineTotal"), field="acknowledgedLineTotal")
    except RequestValidationError as exc:
        return json_error(exc.message, 400, errors=exc.errors)
    if abs(acknowledged - verdict["lineTotal"]) > ocr_evidence.TOLERANCE:
        return json_error("The invoice lines changed. Review the current difference and confirm again.", 409, errors={"lineTotal": f"{verdict['lineTotal']:.2f}"})
    if verdict["status"] == "overridden" and invoice.ocr_override_reason == reason:
        return jsonify(serialize_purchase_invoice(invoice)), 200  # idempotent replay
    invoice.ocr_override_reason = reason
    invoice.ocr_override_line_total = verdict["lineTotal"]
    invoice.ocr_override_expected_amount = verdict["expectedAmount"]
    invoice.ocr_override_by_user_id = current_user.id
    invoice.ocr_override_at = ocr_evidence.now()
    invoice.updated_by_user_id = current_user.id
    record_audit_event(
        event_type="purchases.ocr_discrepancy_override",
        entity_type="purchase_invoice",
        entity_id=invoice.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={
            "invoiceNumber": invoice.invoice_number,
            "expectedAmount": f"{verdict['expectedAmount']:.2f}",
            "lineTotal": f"{verdict['lineTotal']:.2f}",
            "difference": f"{verdict['difference']:.2f}",
            "reason": reason[:500],
        },
    )
    return _commit_json(serialize_purchase_invoice(invoice))


@bp.post("/api/pilot/purchases/invoices/<int:invoice_id>/receive")
@login_required
def receive_purchase_invoice(invoice_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, _, _, location = context
    permission_error = _require_role(get_current_membership(), "purchases.manage")
    if permission_error is not None:
        return permission_error
    invoice = PurchaseInvoice.query.filter_by(id=invoice_id, organization_id=organization.id, location_id=location.id).first()
    if invoice is None:
        return json_error("Purchase invoice not found.", 404)
    if invoice.status == "Corrected":
        return json_error("This invoice has already been corrected.", 409)
    try:
        _record_receipt(invoice, current_user.id)
        record_audit_event(
            event_type="purchases.invoice_received",
            entity_type="purchase_invoice",
            entity_id=invoice.id,
            organization_id=organization.id,
            location_id=location.id,
            actor_user_id=current_user.id,
            metadata={"invoiceNumber": invoice.invoice_number, "status": invoice.status},
        )
        response_payload = serialize_purchase_invoice(invoice)
        return _commit_json(response_payload)
    except RequestValidationError as exc:
        db.session.rollback()
        if exc.message == "Invoice already received.":
            return json_error(exc.message, 409, errors=exc.errors)
        return json_error(exc.message, 400, errors=exc.errors)


@bp.get("/api/pilot/inventory")
@login_required
def inventory():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "operational.read")
    if permission_error is not None:
        return permission_error
    items = (
        InventoryItem.query.filter_by(organization_id=organization.id, location_id=location.id)
        .options(joinedload(InventoryItem.supplier))
        .order_by(InventoryItem.updated_at.desc(), InventoryItem.created_at.desc())
        .all()
    )
    movements = (
        InventoryMovement.query.filter_by(organization_id=organization.id, location_id=location.id)
        .options(joinedload(InventoryMovement.inventory_item))
        .order_by(InventoryMovement.created_at.desc())
        .limit(50)
        .all()
    )
    count_sessions = (
        StockCountSession.query.filter_by(organization_id=organization.id, location_id=location.id)
        .options(selectinload(StockCountSession.lines))
        .order_by(StockCountSession.updated_at.desc())
        .all()
    )
    reorder_intents = ReorderIntent.query.filter_by(organization_id=organization.id, location_id=location.id).all()
    reorder_suggestions = [entry for entry in (_reorder_suggestion_for_item(item) for item in items) if entry]
    for suggestion in reorder_suggestions:
        intent = next((entry for entry in reorder_intents if entry.inventory_item_id == suggestion["inventoryItemId"]), None)
        if intent:
            suggestion["status"] = intent.status
            suggestion["adjustedQuantity"] = float(intent.adjusted_quantity)
    reorder_suggestions.sort(key=lambda entry: (entry["stockStatus"] != "Out of stock", entry["stockStatus"] != "Reorder now", entry["inventoryItemName"]))
    return (
        jsonify(
            {
                "items": [serialize_inventory_item(item) for item in items],
                "movements": serialize_inventory_movements(movements),
                "countSessions": [serialize_count_session(session_record) for session_record in count_sessions],
                "reorderPlan": {
                    "suggestions": reorder_suggestions,
                    "groupedBySupplier": _group_reorder_by_supplier(reorder_suggestions),
                },
                "summary": _inventory_summary(location.id, items=items),
            }
        ),
        200,
    )


def _group_reorder_by_supplier(suggestions: list[dict[str, Any]]):
    groups: dict[str, list[dict[str, Any]]] = {}
    for suggestion in suggestions:
        groups.setdefault(suggestion["supplier"] or "Unknown supplier", []).append(suggestion)
    return [
        {
            "supplier": supplier,
            "lines": lines,
            "itemCount": len(lines),
            "estimatedOrderTotal": round(sum(float(line["estimatedCost"] or 0) for line in lines), 2),
            "estimateStatus": "complete" if all(line.get("estimatedCost") is not None for line in lines) else "partial",
        }
        for supplier, lines in sorted(groups.items(), key=lambda entry: entry[0].lower())
    ]


def _inventory_item_has_history(item: InventoryItem, organization_id: int, location_id: int) -> bool:
    has_invoice_history = (
        PurchaseInvoiceLine.query.join(PurchaseInvoice, PurchaseInvoiceLine.invoice_id == PurchaseInvoice.id)
        .filter(
            PurchaseInvoice.organization_id == organization_id,
            PurchaseInvoice.location_id == location_id,
            PurchaseInvoiceLine.inventory_item_id == item.id,
        )
        .first()
        is not None
    )
    if has_invoice_history:
        return True

    has_movement_history = InventoryMovement.query.filter_by(
        organization_id=organization_id,
        location_id=location_id,
        inventory_item_id=item.id,
    ).first()
    if has_movement_history is not None:
        return True
    # Verified-free evidence is denominated in the item's stock unit, so it also pins the unit (#279).
    return (
        InventoryCostVerification.query.filter_by(organization_id=organization_id, location_id=location_id, inventory_item_id=item.id).first()
        is not None
    )


@bp.get("/api/pilot/inventory/items/<int:item_id>")
@login_required
def inventory_item_detail(item_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "operational.read")
    if permission_error is not None:
        return permission_error
    item = InventoryItem.query.filter_by(id=item_id, organization_id=organization.id, location_id=location.id).first()
    if item is None:
        return json_error("Inventory item not found.", 404)

    purchase_history = (
        PurchaseInvoiceLine.query.join(PurchaseInvoice, PurchaseInvoiceLine.invoice_id == PurchaseInvoice.id)
        .filter(
            PurchaseInvoice.organization_id == organization.id,
            PurchaseInvoice.location_id == location.id,
            PurchaseInvoiceLine.inventory_item_id == item.id,
        )
        .order_by(PurchaseInvoice.invoice_date.desc(), PurchaseInvoice.created_at.desc(), PurchaseInvoiceLine.line_index.desc())
        .limit(12)
        .all()
    )
    movement_history = (
        InventoryMovement.query.filter_by(organization_id=organization.id, location_id=location.id, inventory_item_id=item.id)
        .order_by(InventoryMovement.created_at.desc())
        .limit(20)
        .all()
    )
    supplier_mappings = (
        SupplierItemMapping.query.filter_by(organization_id=organization.id, inventory_item_id=item.id)
        .order_by(SupplierItemMapping.updated_at.desc(), SupplierItemMapping.created_at.desc())
        .limit(10)
        .all()
    )

    return (
        jsonify(
            {
                "item": serialize_inventory_item(item),
                "purchaseHistory": [serialize_purchase_invoice_line(line) for line in purchase_history],
                "movementHistory": _serialize_movements_with_reversal_links(organization.id, location.id, movement_history),
                "supplierMappings": [serialize_supplier_item_mapping(mapping) for mapping in supplier_mappings],
            }
        ),
        200,
    )


@bp.post("/api/pilot/inventory/items")
@login_required
def create_inventory_item():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "inventory.manage")
    if permission_error is not None:
        return permission_error
    payload = _json_body()
    name = str(payload.get("name") or "").strip()
    if not name:
        return json_error("Validation failed.", 400, errors={"name": "Name is required."})
    normalized = _normalize_name(name)
    existing = InventoryItem.query.filter_by(organization_id=organization.id, location_id=location.id, normalized_name=normalized).first()
    if existing:
        return json_error("An inventory item with that name already exists.", 409)
    supplier_name = str(payload.get("preferredSupplierName") or payload.get("preferredSupplier") or "").strip()
    supplier = _get_supplier_by_name(organization.id, supplier_name, reject_archived=True) if supplier_name else None
    latest_purchase_price = _to_decimal(payload.get("latestPurchasePrice", 0), field="latestPurchasePrice", required=False)
    last_purchase_conversion_factor = _to_quantity(payload.get("lastPurchaseConversionFactor", 1), field="lastPurchaseConversionFactor", required=False)
    item = InventoryItem(
        organization_id=organization.id,
        location_id=location.id,
        supplier_id=supplier.id if supplier else None,
        name=name,
        normalized_name=normalized,
        category=str(payload.get("category") or "Other").strip() or "Other",
        stock_unit=str(payload.get("stockUnit") or payload.get("unit") or "each").strip() or "each",
        current_on_hand=_to_quantity(payload.get("currentOnHand", 0), field="currentOnHand", required=False),
        min_quantity=_to_quantity(payload.get("minQuantity", 0), field="minQuantity", required=False),
        par_level=_to_quantity(payload.get("parLevel", 0), field="parLevel", required=False),
        preferred_supplier_name=supplier_name,
        latest_purchase_price=latest_purchase_price,
        last_purchase_unit=str(payload.get("lastPurchaseUnit") or payload.get("stockUnit") or payload.get("unit") or "each"),
        last_purchase_conversion_factor=last_purchase_conversion_factor,
        average_unit_cost=stock_unit_cost_from_purchase(latest_purchase_price, last_purchase_conversion_factor),
        average_daily_usage=_to_quantity(payload.get("averageDailyUsage"), field="averageDailyUsage", required=False) if payload.get("averageDailyUsage") not in (None, "") else None,
        active=bool(payload.get("active", True)),
        notes=str(payload.get("notes") or "").strip(),
        created_by_user_id=current_user.id,
        updated_by_user_id=current_user.id,
    )
    db.session.add(item)
    db.session.flush()
    record_audit_event(
        event_type="inventory.item_created",
        entity_type="inventory_item",
        entity_id=item.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"itemName": item.name, "stockUnit": item.stock_unit, "active": item.active},
    )
    response_payload = serialize_inventory_item(item)
    return _commit_json(response_payload, 201)


@bp.patch("/api/pilot/inventory/items/<int:item_id>")
@login_required
def update_inventory_item(item_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "inventory.manage")
    if permission_error is not None:
        return permission_error
    item = InventoryItem.query.filter_by(id=item_id, organization_id=organization.id, location_id=location.id).first()
    if item is None:
        return json_error("Inventory item not found.", 404)
    payload = _json_body()
    if "name" in payload:
        name = str(payload.get("name") or "").strip()
        if not name:
            return json_error("Validation failed.", 400, errors={"name": "Name is required."})
        item.name = name
        item.normalized_name = _normalize_name(name)
    if "category" in payload:
        item.category = str(payload.get("category") or "Other").strip() or "Other"
    if "stockUnit" in payload or "unit" in payload:
        new_stock_unit = str(payload.get("stockUnit") or payload.get("unit") or "each").strip() or "each"
        if new_stock_unit != item.stock_unit and _inventory_item_has_history(item, organization.id, location.id):
            return json_error(
                "Changing the base unit is blocked after inventory history exists.",
                409,
                errors={"stockUnit": "Create a new item instead of changing the base unit on a used item."},
            )
        item.stock_unit = new_stock_unit
    protected_fields = {}
    if "currentOnHand" in payload:
        protected_fields["currentOnHand"] = "Current on hand is controlled by receipts, adjustments, and stock counts."
    if "averageUnitCost" in payload:
        protected_fields["averageUnitCost"] = "Average unit cost is derived from purchase history."
    if "latestPurchasePrice" in payload:
        protected_fields["latestPurchasePrice"] = "Latest price is derived from purchase receipts."
    if "lastPurchaseUnit" in payload:
        protected_fields["lastPurchaseUnit"] = "Last purchase unit is derived from purchase receipts."
    if "lastPurchaseConversionFactor" in payload:
        protected_fields["lastPurchaseConversionFactor"] = "Purchase conversion is derived from purchase receipts."
    if protected_fields:
        return json_error("Validation failed.", 400, errors=protected_fields)
    if "minQuantity" in payload:
        item.min_quantity = _to_quantity(payload.get("minQuantity"), field="minQuantity")
    if "parLevel" in payload:
        item.par_level = _to_quantity(payload.get("parLevel"), field="parLevel")
    if "preferredSupplierName" in payload or "preferredSupplier" in payload:
        previous_supplier_id = item.supplier_id
        item.preferred_supplier_name = str(payload.get("preferredSupplierName") or payload.get("preferredSupplier") or "").strip()
        if item.preferred_supplier_name:
            supplier = _get_supplier_by_name(
                organization.id, item.preferred_supplier_name, reject_archived=True, reject_archived_except_id=previous_supplier_id
            )
            item.supplier_id = supplier.id
    if "latestPurchasePrice" in payload:
        item.latest_purchase_price = _to_decimal(payload.get("latestPurchasePrice"), field="latestPurchasePrice")
    if "averageDailyUsage" in payload:
        item.average_daily_usage = _to_quantity(payload.get("averageDailyUsage"), field="averageDailyUsage", required=False)
    if "notes" in payload:
        item.notes = str(payload.get("notes") or "").strip()
    if "active" in payload:
        item.active = bool(payload.get("active"))
    item.updated_by_user_id = current_user.id
    record_audit_event(
        event_type="inventory.item_updated",
        entity_type="inventory_item",
        entity_id=item.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"itemName": item.name, "stockUnit": item.stock_unit, "active": item.active},
    )
    response_payload = serialize_inventory_item(item)
    return _commit_json(response_payload)


@bp.post("/api/pilot/inventory/items/<int:item_id>/adjustments")
@login_required
def create_inventory_adjustment(item_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "inventory.manage")
    if permission_error is not None:
        return permission_error
    item = lock_inventory_items(organization.id, location.id, [item_id]).get(item_id)
    if item is None:
        return json_error("Inventory item not found.", 404)
    payload = _json_body()
    reason = str(payload.get("reason") or "").strip()
    if not reason:
        return json_error("Validation failed.", 400, errors={"reason": "Reason is required."})
    movement_type = str(payload.get("movementType") or "manual decrease").strip()
    delta = _to_quantity(payload.get("quantityDelta"), field="quantityDelta")
    if movement_type in {"manual decrease", "waste", "spoilage / expired", "damaged", "staff meal / comped", "breakage"}:
        delta = -abs(delta)
    elif movement_type in {"manual increase", "manual addition", "adjustment", "correction"}:
        delta = abs(delta)
    before = Decimal(item.current_on_hand)
    after = (before + delta).quantize(QTY)
    if after < 0 and delta < 0:
        return json_error("Adjustment would make inventory negative.", 400, errors={"quantityDelta": "Quantity cannot reduce stock below zero."})
    movement = InventoryMovement(
        organization_id=organization.id,
        location_id=location.id,
        inventory_item_id=item.id,
        quantity_delta=delta,
        quantity_before=before,
        quantity_after=after,
        unit=item.stock_unit,
        source_type=movement_type,
        source_record_id=str(payload.get("sourceRecordId") or "manual"),
        source_line_id=str(payload.get("sourceLineId") or "manual"),
        reason=reason,
        actor_user_id=current_user.id,
    )
    item.current_on_hand = after
    item.updated_by_user_id = current_user.id
    item.updated_at = _now()
    db.session.add(movement)
    db.session.flush()
    record_audit_event(
        event_type="inventory.adjustment_created",
        entity_type="inventory_movement",
        entity_id=movement.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={
            "inventoryItemId": item.id,
            "sourceType": movement.source_type,
            "quantityDelta": float(delta),
            "reason": reason,
        },
    )
    response_payload = serialize_inventory_movement(movement)
    return _commit_json(response_payload, 201)


ADJUSTMENT_REVERSAL_SOURCE_TYPE = "adjustment reversal"
ADJUSTMENT_REVERSAL_LINE_ID = "reversal"
# Only movements written by the manual adjustment endpoint can be reversed (#231, owner decision #196).
# POS sales, receipts, invoice corrections, waste events, count reconciliations and reversals are excluded.
REVERSIBLE_ADJUSTMENT_SOURCE_TYPES = frozenset(
    {
        "manual decrease",
        "waste",
        "spoilage / expired",
        "damaged",
        "staff meal / comped",
        "breakage",
        "manual increase",
        "manual addition",
        "adjustment",
        "correction",
    }
)


def _reversal_movements_by_original(organization_id: int, location_id: int, original_ids) -> dict[int, InventoryMovement]:
    ids = {str(int(original_id)) for original_id in original_ids}
    if not ids:
        return {}
    rows = InventoryMovement.query.filter(
        InventoryMovement.organization_id == organization_id,
        InventoryMovement.location_id == location_id,
        InventoryMovement.source_type == ADJUSTMENT_REVERSAL_SOURCE_TYPE,
        InventoryMovement.source_line_id == ADJUSTMENT_REVERSAL_LINE_ID,
        InventoryMovement.source_record_id.in_(ids),
    ).all()
    return {int(row.source_record_id): row for row in rows}


def _serialize_movements_with_reversal_links(organization_id: int, location_id: int, movements) -> list[dict[str, Any]]:
    movements = list(movements)
    reversals = _reversal_movements_by_original(organization_id, location_id, [movement.id for movement in movements])
    payloads = []
    for movement in movements:
        payload = serialize_inventory_movement(movement)
        reversal = reversals.get(movement.id)
        is_reversal = movement.source_type == ADJUSTMENT_REVERSAL_SOURCE_TYPE
        payload["reversalOfMovementId"] = int(movement.source_record_id) if is_reversal and str(movement.source_record_id).isdigit() else None
        payload["reversedByMovementId"] = reversal.id if reversal else None
        payload["reversible"] = movement.source_type in REVERSIBLE_ADJUSTMENT_SOURCE_TYPES and reversal is None
        payloads.append(payload)
    return payloads


def _reversal_idempotency_key(payload: dict[str, Any]) -> str:
    key = str(payload.get("idempotencyKey") or "").strip()
    if len(key) > 120:
        raise RequestValidationError("Validation failed.", {"idempotencyKey": "Idempotency key must be 120 characters or fewer."})
    return key


@bp.post("/api/pilot/inventory/movements/<int:movement_id>/reverse")
@login_required
def reverse_inventory_adjustment(movement_id: int):
    """Reverse a manual adjustment exactly once with a linked compensating movement (#231).

    Append-only: the original movement is never modified. The compensating movement is keyed
    ``(adjustment reversal, <original id>, reversal)`` so the existing unique source constraint is the
    database backstop for exactly-once; the item row lock (#248) serializes concurrent attempts.
    """
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "inventory.manage")
    if permission_error is not None:
        return permission_error
    payload = _json_body()
    reason = str(payload.get("reason") or "").strip()
    if not reason:
        return json_error("Validation failed.", 400, errors={"reason": "A reason for the reversal is required."})
    idempotency_key = _reversal_idempotency_key(payload)

    original = InventoryMovement.query.filter_by(id=movement_id, organization_id=organization.id, location_id=location.id).first()
    if original is None:
        return json_error("Inventory movement not found.", 404)
    item = lock_inventory_items(organization.id, location.id, [original.inventory_item_id]).get(original.inventory_item_id)
    if item is None:
        return json_error("Inventory item not found.", 404)

    # Checked after the item lock so a concurrent reversal that just committed is always visible.
    existing = _reversal_movements_by_original(organization.id, location.id, [original.id]).get(original.id)
    if existing is not None:
        replay_key = ""
        if idempotency_key:
            events = AuditEvent.query.filter_by(
                organization_id=organization.id, event_type="inventory.adjustment_reversed", entity_type="inventory_movement", entity_id=str(existing.id)
            ).all()
            replay_key = next((event.metadata_json.get("idempotencyKey", "") for event in events if event.metadata_json.get("idempotencyKey") == idempotency_key), "")
        db.session.rollback()
        if replay_key:
            body = serialize_inventory_movement(existing)
            body["replayed"] = True
            return jsonify(body), 200
        return json_error("This adjustment has already been reversed.", 409, errors={"movement": "An adjustment can only be reversed once."})

    if original.source_type not in REVERSIBLE_ADJUSTMENT_SOURCE_TYPES:
        db.session.rollback()
        return json_error("This movement cannot be reversed.", 400, errors={"movement": "Only manual adjustments can be reversed."})
    if original.unit != item.stock_unit:
        db.session.rollback()
        return json_error("This movement cannot be reversed.", 409, errors={"movement": "The item's stock unit changed after this adjustment."})

    delta = (-Decimal(original.quantity_delta)).quantize(QTY)
    before = Decimal(item.current_on_hand)
    after = (before + delta).quantize(QTY)
    if after < 0 and delta < 0:
        db.session.rollback()
        return json_error(
            "Reversal would make inventory negative.",
            409,
            errors={"movement": f"Reversing this adjustment would leave {after} {item.stock_unit} on hand. Stock cannot go below zero."},
        )
    reversal = InventoryMovement(
        organization_id=organization.id,
        location_id=location.id,
        inventory_item_id=item.id,
        quantity_delta=delta,
        quantity_before=before,
        quantity_after=after,
        unit=item.stock_unit,
        source_type=ADJUSTMENT_REVERSAL_SOURCE_TYPE,
        source_record_id=str(original.id),
        source_line_id=ADJUSTMENT_REVERSAL_LINE_ID,
        reason=reason,
        actor_user_id=current_user.id,
    )
    # Manual adjustments never touch the weighted-average cost, so neither does their reversal.
    item.current_on_hand = after
    item.updated_by_user_id = current_user.id
    item.updated_at = _now()
    db.session.add(reversal)
    try:
        db.session.flush()
    except IntegrityError:
        db.session.rollback()
        return json_error("This adjustment has already been reversed.", 409, errors={"movement": "An adjustment can only be reversed once."})
    record_audit_event(
        event_type="inventory.adjustment_reversed",
        entity_type="inventory_movement",
        entity_id=reversal.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={
            "inventoryItemId": item.id,
            "originalMovementId": original.id,
            "originalSourceType": original.source_type,
            "originalQuantityDelta": float(original.quantity_delta),
            "quantityDelta": float(delta),
            "quantityBefore": float(before),
            "quantityAfter": float(after),
            "reason": reason,
            "idempotencyKey": idempotency_key,
        },
    )
    body = serialize_inventory_movement(reversal)
    body["replayed"] = False
    return _commit_json(body, 201)


def _verification_batch(row: InventoryCostVerification) -> VerificationBatch:
    return VerificationBatch(
        id=row.id,
        organization_id=row.organization_id,
        location_id=row.location_id,
        item_id=row.inventory_item_id,
        quantity=Decimal(row.quantity),
        consumed_quantity=Decimal(row.consumed_quantity or 0),
        revoked=row.revoked_at is not None,
    )


def _serialize_cost_verification(row: InventoryCostVerification) -> dict[str, Any]:
    batch = _verification_batch(row)
    return {
        "id": row.id,
        "locationId": row.location_id,
        "itemId": row.inventory_item_id,
        "quantity": decimal_to_float(row.quantity),
        "consumedQuantity": decimal_to_float(row.consumed_quantity),
        "remainingQuantity": decimal_to_float(batch.remaining),
        "unit": row.unit,
        "evidenceType": row.evidence_type,
        "evidenceNote": row.evidence_note,
        "sourceType": row.source_type,
        "sourceRecordId": row.source_record_id,
        "sourceLineId": row.source_line_id,
        "idempotencyKey": row.idempotency_key,
        "correctionOfId": row.correction_of_id,
        "verifiedAt": isoformat(row.verified_at),
        "revokedAt": isoformat(row.revoked_at),
        "revokedReason": row.revoked_reason,
    }


def _verification_rows_for_item(organization_id: int, location_id: int, item_id: int, *, lock: bool = False) -> list[InventoryCostVerification]:
    query = InventoryCostVerification.query.filter_by(organization_id=organization_id, location_id=location_id, inventory_item_id=item_id).order_by(InventoryCostVerification.id)
    if lock:
        query = query.populate_existing().with_for_update()
    return query.all()


def _verification_error_response(exc: VerificationError):
    db.session.rollback()
    return json_error("Verification rejected.", 409 if exc.code in {"exceeds_unverified_stock", "already_revoked", "below_consumed_quantity"} else 400, errors={"verification": str(exc), "code": exc.code})


def _verification_fingerprint_of(row: InventoryCostVerification) -> tuple:
    return verification_fingerprint(
        item_id=row.inventory_item_id,
        quantity=row.quantity,
        evidence_type=row.evidence_type,
        evidence_note=row.evidence_note,
        source_type=row.source_type,
        source_record_id=row.source_record_id,
        source_line_id=row.source_line_id,
    )


def _parse_verification_request(payload: dict[str, Any]):
    errors: dict[str, str] = {}
    key = _reversal_idempotency_key(payload)
    if not key:
        errors["idempotencyKey"] = "An idempotency key is required."
    evidence_type = str(payload.get("evidenceType") or "").strip()
    if evidence_type not in VERIFIED_FREE_EVIDENCE_TYPES:
        errors["evidenceType"] = "Choose one of: " + ", ".join(VERIFIED_FREE_EVIDENCE_TYPES) + "."
    evidence_note = str(payload.get("evidenceNote") or "").strip()
    if not evidence_note:
        errors["evidenceNote"] = "Explain how you know this stock was free."
    try:
        quantity = _to_quantity(payload.get("quantity"), field="quantity")
    except RequestValidationError as exc:
        quantity = Decimal("0")
        errors.update(exc.errors or {"quantity": "Enter a valid quantity."})
    if "quantity" not in errors and quantity <= 0:
        errors["quantity"] = "Quantity must be greater than zero."
    return key, evidence_type, evidence_note, quantity, errors


@bp.get("/api/pilot/inventory/items/<int:item_id>/cost-verifications")
@login_required
def list_item_cost_verifications(item_id: int):
    """Verified-free evidence for one item, newest last, including revoked rows (#279). Read-only."""
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _locations, location = context
    item = InventoryItem.query.filter_by(id=item_id, organization_id=organization.id, location_id=location.id).first()
    if item is None:
        return json_error("Inventory item not found.", 404)
    rows = _verification_rows_for_item(organization.id, location.id, item.id)
    return jsonify({"itemId": item.id, "verifications": [_serialize_cost_verification(row) for row in rows]})


@bp.post("/api/pilot/inventory/items/<int:item_id>/cost-verifications")
@login_required
def create_item_cost_verification(item_id: int):
    """Record that a quantity of an item was genuinely free ($0), not merely missing a price (#279).

    Locks the item row, refuses to verify more than the on-hand stock not already verified, requires a written
    evidence note and an idempotency key (same key + same request replays; a different request is a 409), and writes
    an audit event. It changes no quantity and no cost: it only makes that quantity eligible to move at $0.
    """
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _locations, location = context
    permission_error = _require_role(membership, "inventory.manage")
    if permission_error is not None:
        return permission_error
    payload = _json_body()
    key, evidence_type, evidence_note, quantity, errors = _parse_verification_request(payload)
    if errors:
        return json_error("Validation failed.", 400, errors=errors)
    source_type = str(payload.get("sourceType") or "").strip()[:60]
    source_record_id = str(payload.get("sourceRecordId") or "").strip()[:120]
    source_line_id = str(payload.get("sourceLineId") or "").strip()[:120]

    locked = lock_inventory_items(organization.id, location.id, [item_id])
    item = locked.get(item_id)
    if item is None:
        db.session.rollback()
        return json_error("Inventory item not found.", 404)
    fingerprint = verification_fingerprint(
        item_id=item.id, quantity=quantity, evidence_type=evidence_type, evidence_note=evidence_note,
        source_type=source_type, source_record_id=source_record_id, source_line_id=source_line_id,
    )
    existing = InventoryCostVerification.query.filter_by(organization_id=organization.id, idempotency_key=key).first()
    if existing is not None:
        outcome = verification_idempotent_outcome(_verification_fingerprint_of(existing), fingerprint)
        db.session.rollback()
        if outcome == "conflict":
            return json_error("Idempotency key already used.", 409, errors={"idempotencyKey": "This key was already used for a different verification."})
        body = _serialize_cost_verification(existing)
        body["replayed"] = True
        return jsonify(body), 200
    existing_rows = _verification_rows_for_item(organization.id, location.id, item.id, lock=True)
    try:
        validate_new_verification(
            organization_id=organization.id, location_id=location.id,
            item_organization_id=item.organization_id, item_location_id=item.location_id,
            on_hand=item.current_on_hand, quantity=quantity, evidence_type=evidence_type, evidence_note=evidence_note,
            existing_batches=[_verification_batch(row) for row in existing_rows],
        )
    except VerificationError as exc:
        return _verification_error_response(exc)
    if Decimal(item.average_unit_cost or 0) > 0:
        db.session.rollback()
        return json_error(
            "Item already has a cost.",
            409,
            errors={"itemId": f"{item.name} already carries an average cost, so its stock is not zero-cost. Verified-free evidence applies to zero-cost stock only."},
        )
    row = InventoryCostVerification(
        organization_id=organization.id, location_id=location.id, inventory_item_id=item.id,
        quantity=quantity, consumed_quantity=Decimal("0"), unit=item.stock_unit,
        evidence_type=evidence_type, evidence_note=evidence_note,
        source_type=source_type, source_record_id=source_record_id, source_line_id=source_line_id,
        idempotency_key=key, verified_by_user_id=current_user.id, verified_at=_now(),
    )
    db.session.add(row)
    try:
        db.session.flush()
    except IntegrityError:
        db.session.rollback()
        return json_error("This verification was already submitted.", 409, errors={"idempotencyKey": "This key was already used."})
    record_audit_event(
        event_type="inventory.cost_verification_created", entity_type="inventory_cost_verification", entity_id=row.id,
        organization_id=organization.id, location_id=location.id, actor_user_id=current_user.id,
        metadata={"itemId": item.id, "quantity": float(quantity), "evidenceType": evidence_type, "evidenceNote": evidence_note, "idempotencyKey": key},
    )
    body = _serialize_cost_verification(row)
    body["replayed"] = False
    return _commit_json(body, 201)


def _load_verification_for_update(organization_id: int, location_id: int, verification_id: int):
    row = (
        InventoryCostVerification.query.populate_existing()
        .filter_by(id=verification_id, organization_id=organization_id, location_id=location_id)
        .with_for_update()
        .first()
    )
    return row


@bp.post("/api/pilot/inventory/cost-verifications/<int:verification_id>/revoke")
@login_required
def revoke_cost_verification(verification_id: int):
    """Revoke unused verified-free evidence with a mandatory reason (#279). Rows are never deleted.

    Evidence already consumed by a $0 transfer cannot be revoked (the stock has moved); use a correction instead.
    Revoking an already-revoked row with the same reason replays 200; a different reason is a 409.
    """
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _locations, location = context
    permission_error = _require_role(membership, "inventory.manage")
    if permission_error is not None:
        return permission_error
    reason = str(_json_body().get("reason") or "").strip()
    probe = InventoryCostVerification.query.filter_by(id=verification_id, organization_id=organization.id, location_id=location.id).first()
    if probe is None:
        return json_error("Verification not found.", 404)
    lock_inventory_items(organization.id, location.id, [probe.inventory_item_id])
    row = _load_verification_for_update(organization.id, location.id, verification_id)
    if row is None:
        db.session.rollback()
        return json_error("Verification not found.", 404)
    if row.revoked_at is not None and row.revoked_reason == reason:
        body = _serialize_cost_verification(row)
        body["replayed"] = True
        db.session.rollback()
        return jsonify(body), 200
    try:
        validate_verification_revocation(_verification_batch(row), reason)
    except VerificationError as exc:
        return _verification_error_response(exc)
    if Decimal(row.consumed_quantity or 0) > 0:
        db.session.rollback()
        return json_error("Evidence already used.", 409, errors={"verification": "Part of this free stock has already been moved at $0. Correct the quantity instead of revoking it."})
    row.revoked_at = _now()
    row.revoked_by_user_id = current_user.id
    row.revoked_reason = reason
    db.session.flush()
    record_audit_event(
        event_type="inventory.cost_verification_revoked", entity_type="inventory_cost_verification", entity_id=row.id,
        organization_id=organization.id, location_id=location.id, actor_user_id=current_user.id,
        metadata={"itemId": row.inventory_item_id, "quantity": float(row.quantity), "reason": reason},
    )
    body = _serialize_cost_verification(row)
    body["replayed"] = False
    return _commit_json(body, 200)


@bp.post("/api/pilot/inventory/cost-verifications/<int:verification_id>/correct")
@login_required
def correct_cost_verification(verification_id: int):
    """Correct a verification: revoke the original and record a new batch linked by ``correctionOfId`` (#279).

    The corrected quantity cannot drop below what was already moved at $0; that consumed quantity carries over.
    """
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _locations, location = context
    permission_error = _require_role(membership, "inventory.manage")
    if permission_error is not None:
        return permission_error
    payload = _json_body()
    key, evidence_type, evidence_note, quantity, errors = _parse_verification_request(payload)
    reason = str(payload.get("reason") or "").strip()
    if not reason:
        errors["reason"] = "Explain why the verification is being corrected."
    if errors:
        return json_error("Validation failed.", 400, errors=errors)
    probe = InventoryCostVerification.query.filter_by(id=verification_id, organization_id=organization.id, location_id=location.id).first()
    if probe is None:
        return json_error("Verification not found.", 404)
    locked = lock_inventory_items(organization.id, location.id, [probe.inventory_item_id])
    item = locked.get(probe.inventory_item_id)
    original = _load_verification_for_update(organization.id, location.id, verification_id)
    if item is None or original is None:
        db.session.rollback()
        return json_error("Verification not found.", 404)
    existing = InventoryCostVerification.query.filter_by(organization_id=organization.id, idempotency_key=key).first()
    if existing is not None:
        same = existing.correction_of_id == original.id and _verification_fingerprint_of(existing) == verification_fingerprint(
            item_id=item.id, quantity=quantity, evidence_type=evidence_type, evidence_note=evidence_note,
            source_type=original.source_type, source_record_id=original.source_record_id, source_line_id=original.source_line_id,
        )
        db.session.rollback()
        if not same:
            return json_error("Idempotency key already used.", 409, errors={"idempotencyKey": "This key was already used for a different request."})
        body = _serialize_cost_verification(existing)
        body["replayed"] = True
        return jsonify(body), 200
    try:
        validate_verification_correction(_verification_batch(original), quantity)
    except VerificationError as exc:
        return _verification_error_response(exc)
    consumed = Decimal(original.consumed_quantity or 0)
    others = [_verification_batch(r) for r in _verification_rows_for_item(organization.id, location.id, item.id, lock=True) if r.id != original.id]
    try:
        validate_new_verification(
            organization_id=organization.id, location_id=location.id,
            item_organization_id=item.organization_id, item_location_id=item.location_id,
            on_hand=Decimal(item.current_on_hand) + consumed, quantity=quantity, evidence_type=evidence_type, evidence_note=evidence_note,
            existing_batches=others,
        )
    except VerificationError as exc:
        return _verification_error_response(exc)
    original.revoked_at = _now()
    original.revoked_by_user_id = current_user.id
    original.revoked_reason = reason
    replacement = InventoryCostVerification(
        organization_id=organization.id, location_id=location.id, inventory_item_id=item.id,
        quantity=quantity, consumed_quantity=consumed, unit=item.stock_unit,
        evidence_type=evidence_type, evidence_note=evidence_note,
        source_type=original.source_type, source_record_id=original.source_record_id, source_line_id=original.source_line_id,
        idempotency_key=key, correction_of_id=original.id, verified_by_user_id=current_user.id, verified_at=_now(),
    )
    db.session.add(replacement)
    try:
        db.session.flush()
    except IntegrityError:
        db.session.rollback()
        return json_error("This correction was already submitted.", 409, errors={"idempotencyKey": "This key was already used."})
    record_audit_event(
        event_type="inventory.cost_verification_corrected", entity_type="inventory_cost_verification", entity_id=replacement.id,
        organization_id=organization.id, location_id=location.id, actor_user_id=current_user.id,
        metadata={"itemId": item.id, "correctionOfId": original.id, "oldQuantity": float(original.quantity), "newQuantity": float(quantity), "reason": reason},
    )
    body = _serialize_cost_verification(replacement)
    body["replayed"] = False
    return _commit_json(body, 201)


TRANSFER_OUT_SOURCE_TYPE = "inventory transfer out"
TRANSFER_IN_SOURCE_TYPE = "inventory transfer in"


def _serialize_transfer(transfer: InventoryTransfer, out_movement: InventoryMovement | None = None, in_movement: InventoryMovement | None = None) -> dict[str, Any]:
    return {
        "id": transfer.id,
        "fromLocationId": transfer.from_location_id,
        "toLocationId": transfer.to_location_id,
        "fromItemId": transfer.from_item_id,
        "toItemId": transfer.to_item_id,
        "quantity": decimal_to_float(transfer.quantity),
        "unit": transfer.unit,
        "unitCost": decimal_to_float(transfer.unit_cost),
        "reason": transfer.reason,
        "idempotencyKey": transfer.idempotency_key,
        "createdAt": isoformat(transfer.created_at),
        "outMovement": serialize_inventory_movement(out_movement) if out_movement else None,
        "inMovement": serialize_inventory_movement(in_movement) if in_movement else None,
    }


def _transfer_response(transfer: InventoryTransfer, status_code: int, replayed: bool):
    movements = {
        movement.source_type: movement
        for movement in InventoryMovement.query.filter(
            InventoryMovement.organization_id == transfer.organization_id,
            InventoryMovement.source_type.in_([TRANSFER_OUT_SOURCE_TYPE, TRANSFER_IN_SOURCE_TYPE]),
            InventoryMovement.source_record_id == str(transfer.id),
        ).all()
    }
    body = _serialize_transfer(transfer, movements.get(TRANSFER_OUT_SOURCE_TYPE), movements.get(TRANSFER_IN_SOURCE_TYPE))
    body["replayed"] = replayed
    return body, status_code


def _transfer_replay_or_conflict(existing: InventoryTransfer, source_location_id: int, source_item_id: int, destination_location_id: int, destination_item_id: int | None, quantity: Decimal):
    same = (
        existing.from_location_id == source_location_id
        and existing.from_item_id == source_item_id
        and existing.to_location_id == destination_location_id
        and (destination_item_id is None or existing.to_item_id == destination_item_id)
        and Decimal(existing.quantity) == quantity
    )
    if not same:
        db.session.rollback()
        return json_error("Idempotency key already used.", 409, errors={"idempotencyKey": "This key was already used for a different transfer."})
    body, status = _transfer_response(existing, 200, True)
    db.session.rollback()
    return jsonify(body), status


@bp.post("/api/pilot/inventory/transfers")
@login_required
def create_inventory_transfer():
    """Move stock between two locations of the same organization atomically (#233, owner decision #197 A).

    One transaction writes a transfer row plus a paired ``inventory transfer out`` / ``inventory transfer in``
    movement (keyed by the transfer id, so the unique movement source constraint backstops exactly-once), moves
    both on-hand quantities and carries the *source* weighted-average cost to the destination. Both item rows are
    locked in ascending id order (#248), so opposing transfers cannot deadlock. A send that would leave the source
    below zero is refused (#199). ``idempotencyKey`` is required: the same key and payload replays, a different
    payload under the same key is a 409.
    """
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, locations, location = context
    permission_error = _require_role(membership, "inventory.manage")
    if permission_error is not None:
        return permission_error
    payload = _json_body()
    errors: dict[str, str] = {}
    idempotency_key = _reversal_idempotency_key(payload)
    if not idempotency_key:
        errors["idempotencyKey"] = "An idempotency key is required."
    reason = str(payload.get("reason") or "").strip()
    try:
        source_item_id = int(payload.get("sourceItemId"))
    except (TypeError, ValueError):
        source_item_id = None
        errors["sourceItemId"] = "Choose the item to send."
    try:
        destination_location_id = int(payload.get("destinationLocationId"))
    except (TypeError, ValueError):
        destination_location_id = None
        errors["destinationLocationId"] = "Choose a destination location."
    destination_item_id = None
    if payload.get("destinationItemId") not in (None, ""):
        try:
            destination_item_id = int(payload.get("destinationItemId"))
        except (TypeError, ValueError):
            errors["destinationItemId"] = "Choose a valid destination item."
    try:
        quantity = _to_quantity(payload.get("quantity"), field="quantity")
    except RequestValidationError as exc:
        quantity = Decimal("0")
        errors.update(exc.errors or {"quantity": "Enter a valid quantity."})
    if not errors and quantity <= 0:
        errors["quantity"] = "Quantity must be greater than zero."
    if not errors and destination_location_id == location.id:
        errors["destinationLocationId"] = "Destination must be a different location."
    if errors:
        return json_error("Validation failed.", 400, errors=errors)
    destination = _check_location_access(destination_location_id, locations)
    if destination is None:
        return json_error("Destination location not found.", 404)

    existing = InventoryTransfer.query.filter_by(organization_id=organization.id, idempotency_key=idempotency_key).first()
    if existing is not None:
        return _transfer_replay_or_conflict(existing, location.id, source_item_id, destination.id, destination_item_id, quantity)

    source_probe = InventoryItem.query.filter_by(id=source_item_id, organization_id=organization.id, location_id=location.id).first()
    if source_probe is None:
        return json_error("Inventory item not found.", 404)
    if destination_item_id is not None:
        destination_probe = InventoryItem.query.filter_by(id=destination_item_id, organization_id=organization.id, location_id=destination.id).first()
    else:
        destination_probe = InventoryItem.query.filter_by(
            organization_id=organization.id, location_id=destination.id, normalized_name=source_probe.normalized_name
        ).first()
    if destination_probe is None:
        return json_error(
            "No matching item at the destination.",
            404,
            errors={"destinationItemId": f"{destination.name} has no item matching {source_probe.name}. Add it there first, or choose the destination item."},
        )

    # Lock both rows in ascending id order (each helper call is location-scoped, so order the calls by item id).
    locked: dict[int, InventoryItem] = {}
    for item_id, location_id in sorted([(source_probe.id, location.id), (destination_probe.id, destination.id)]):
        locked.update(lock_inventory_items(organization.id, location_id, [item_id]))
    source, target = locked.get(source_probe.id), locked.get(destination_probe.id)
    if source is None or target is None:
        db.session.rollback()
        return json_error("Inventory item not found.", 404)

    # Re-checked after the locks so a concurrent identical request that just committed is always visible.
    existing = InventoryTransfer.query.filter_by(organization_id=organization.id, idempotency_key=idempotency_key).first()
    if existing is not None:
        return _transfer_replay_or_conflict(existing, location.id, source.id, destination.id, target.id, quantity)

    if not source.active or not target.active:
        db.session.rollback()
        return json_error("Item is inactive.", 409, errors={"sourceItemId": "Both items must be active to transfer stock."})
    if source.stock_unit != target.stock_unit:
        db.session.rollback()
        return json_error(
            "Units do not match.",
            400,
            errors={"destinationItemId": f"{source.name} is counted in {source.stock_unit} but the destination item is counted in {target.stock_unit}."},
        )
    source_before = Decimal(source.current_on_hand)
    source_after = (source_before - quantity).quantize(QTY)
    if source_after < 0:
        db.session.rollback()
        return json_error(
            "Not enough stock to transfer.",
            409,
            errors={"quantity": f"Only {source_before} {source.stock_unit} of {source.name} is on hand here. Stock cannot go below zero."},
        )
    unit_cost = Decimal(source.average_unit_cost or 0)
    free_batches: list[InventoryCostVerification] = []
    if unit_cost <= 0:
        # A zero cost is unknown unless verified-free evidence covers the whole quantity (#279).
        # Evidence recorded in a different unit never covers the item's current stock unit.
        free_batches = [
            row
            for row in _verification_rows_for_item(organization.id, location.id, source.id, lock=True)
            if row.revoked_at is None and row.unit == source.stock_unit
        ]
        decision = zero_cost_transfer_decision(source_before, unit_cost, quantity, [_verification_batch(row) for row in free_batches])
        if not decision.allowed:
            db.session.rollback()
            return json_error(
                "Source item has no cost.",
                409,
                errors={"sourceItemId": f"{source.name} has no average cost yet, so the value to carry to {destination.name} is unknown. Receive it on an invoice, set its cost first, or record verified-free evidence if it was genuinely free."},
            )
    target_before = Decimal(target.current_on_hand)
    target_after = (target_before + quantity).quantize(QTY)

    transfer = InventoryTransfer(
        organization_id=organization.id,
        from_location_id=location.id,
        to_location_id=destination.id,
        from_item_id=source.id,
        to_item_id=target.id,
        quantity=quantity,
        unit=source.stock_unit,
        unit_cost=unit_cost,
        idempotency_key=idempotency_key,
        reason=reason,
        created_by_user_id=current_user.id,
    )
    db.session.add(transfer)
    try:
        db.session.flush()
    except IntegrityError:
        db.session.rollback()
        return json_error("This transfer was already submitted.", 409, errors={"idempotencyKey": "This key was already used."})
    note = reason or f"Transfer {location.name} -> {destination.name}"
    db.session.add(
        InventoryMovement(
            organization_id=organization.id,
            location_id=location.id,
            inventory_item_id=source.id,
            quantity_delta=-quantity,
            quantity_before=source_before,
            quantity_after=source_after,
            unit=source.stock_unit,
            source_type=TRANSFER_OUT_SOURCE_TYPE,
            source_record_id=str(transfer.id),
            source_line_id="out",
            reason=note,
            actor_user_id=current_user.id,
        )
    )
    db.session.add(
        InventoryMovement(
            organization_id=organization.id,
            location_id=destination.id,
            inventory_item_id=target.id,
            quantity_delta=quantity,
            quantity_before=target_before,
            quantity_after=target_after,
            unit=target.stock_unit,
            source_type=TRANSFER_IN_SOURCE_TYPE,
            source_record_id=str(transfer.id),
            source_line_id="in",
            reason=note,
            actor_user_id=current_user.id,
        )
    )
    if free_batches:
        # Verified-free stock: consume the source evidence oldest first and re-create it at the destination (#279).
        remaining = quantity
        # Incoming units first cover any negative (POS-oversold) destination balance; that covered part is consumed
        # evidence and must not be re-created as unconsumed verified-free stock at the destination.
        deficit_left = max(-target_before, Decimal("0"))
        for batch_row in free_batches:
            take = min(_verification_batch(batch_row).remaining, remaining)
            if take <= 0:
                continue
            batch_row.consumed_quantity = Decimal(batch_row.consumed_quantity or 0) + take
            covered = min(take, deficit_left)
            deficit_left -= covered
            dest_take = take - covered
            remaining -= take
            if dest_take <= 0:
                if remaining <= 0:
                    break
                continue
            db.session.add(
                InventoryCostVerification(
                    organization_id=organization.id, location_id=destination.id, inventory_item_id=target.id,
                    quantity=dest_take, consumed_quantity=Decimal("0"), unit=target.stock_unit,
                    evidence_type=batch_row.evidence_type,
                    evidence_note=f"Transferred from {location.name} (verification #{batch_row.id}): {batch_row.evidence_note}",
                    source_type=TRANSFER_IN_SOURCE_TYPE, source_record_id=str(transfer.id), source_line_id=str(batch_row.id),
                    idempotency_key=f"transfer-{transfer.id}-v{batch_row.id}", verified_by_user_id=current_user.id, verified_at=_now(),
                )
            )
            if remaining <= 0:
                break
    # Source cost is unchanged by a send; the destination blends the carried cost into its own average (#197).
    target.average_unit_cost = transfer_weighted_average_inventory_cost(target_before, target.average_unit_cost, quantity, unit_cost)
    source.current_on_hand = source_after
    target.current_on_hand = target_after
    for row in (source, target):
        row.updated_by_user_id = current_user.id
        row.updated_at = _now()
    try:
        db.session.flush()
    except IntegrityError:
        db.session.rollback()
        return json_error("This transfer was already submitted.", 409, errors={"idempotencyKey": "This key was already used."})
    record_audit_event(
        event_type="inventory.transfer_created",
        entity_type="inventory_transfer",
        entity_id=transfer.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={
            "fromLocationId": location.id,
            "toLocationId": destination.id,
            "fromItemId": source.id,
            "toItemId": target.id,
            "quantity": float(quantity),
            "unitCost": float(unit_cost),
            "verifiedFree": bool(free_batches),
            "sourceQuantityAfter": float(source_after),
            "destinationQuantityAfter": float(target_after),
            "reason": reason,
            "idempotencyKey": idempotency_key,
        },
    )
    body, status = _transfer_response(transfer, 201, False)
    return _commit_json(body, status)


WASTE_REASONS = {
    "spoilage / expired",
    "prep waste",
    "cooking / production mistake",
    "damaged / breakage",
    "staff meal",
    "complimentary / comped",
    "other",
}


def _parse_occurred_at(value: Any) -> datetime:
    if value in (None, ""):
        return _now()
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        raise RequestValidationError("Validation failed.", {"occurredAt": "Enter a valid ISO date/time."}) from None
    return parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed.astimezone(timezone.utc)


def _serialize_waste_event(event: InventoryWasteEvent) -> dict[str, Any]:
    return {
        "id": event.id,
        "organizationId": event.organization_id,
        "locationId": event.location_id,
        "inventoryItemId": event.inventory_item_id,
        "inventoryItemName": event.inventory_item.name if event.inventory_item else "",
        "inventoryMovementId": event.inventory_movement_id,
        "quantity": decimal_to_float(event.quantity) or 0,
        "unit": event.unit,
        "reason": event.reason,
        "occurredAt": isoformat(event.occurred_at),
        "note": event.note,
        "unitCost": decimal_to_float(event.unit_cost),
        "totalCost": decimal_to_float(event.total_cost),
        "createdByUserId": event.created_by_user_id,
        "createdAt": isoformat(event.created_at),
        "updatedAt": isoformat(event.updated_at),
    }


@bp.get("/api/pilot/inventory/waste-events")
@login_required
def list_inventory_waste_events():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "operational.read")
    if permission_error is not None:
        return permission_error
    query = InventoryWasteEvent.query.filter_by(organization_id=organization.id, location_id=location.id)
    if item_id := request.args.get("inventoryItemId"):
        try:
            query = query.filter_by(inventory_item_id=int(item_id))
        except ValueError:
            return json_error("Inventory item id must be valid.", 400)
    if reason := str(request.args.get("reason") or "").strip():
        query = query.filter_by(reason=reason)
    if start := str(request.args.get("startAt") or "").strip():
        query = query.filter(InventoryWasteEvent.occurred_at >= _parse_occurred_at(start))
    if end := str(request.args.get("endAt") or "").strip():
        query = query.filter(InventoryWasteEvent.occurred_at <= _parse_occurred_at(end))
    events = query.order_by(InventoryWasteEvent.occurred_at.desc(), InventoryWasteEvent.id.desc()).all()
    return jsonify({"wasteEvents": [_serialize_waste_event(event) for event in events]}), 200


@bp.post("/api/pilot/inventory/waste-events")
@login_required
def create_inventory_waste_event():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "inventory.manage")
    if permission_error is not None:
        return permission_error
    payload = _json_body()
    item_id = _to_int(payload.get("inventoryItemId"), field="inventoryItemId")
    item = lock_inventory_items(organization.id, location.id, [item_id]).get(item_id)
    if item is None:
        return json_error("Inventory item not found.", 404)
    quantity = _to_quantity(payload.get("quantity"), field="quantity")
    if quantity <= 0:
        raise RequestValidationError("Validation failed.", {"quantity": "Quantity must be greater than zero."})
    unit = str(payload.get("unit") or item.stock_unit or "each").strip()
    if unit != item.stock_unit:
        raise RequestValidationError("Validation failed.", {"unit": "Waste must use the inventory item's stock unit."})
    reason = str(payload.get("reason") or "").strip().lower()
    if reason not in WASTE_REASONS:
        raise RequestValidationError("Validation failed.", {"reason": "Choose a supported waste reason."})
    before = Decimal(str(item.current_on_hand or 0))
    if quantity > before:
        return json_error("Waste would make inventory negative.", 400, errors={"quantity": "Quantity cannot reduce stock below zero."})
    unit_cost = current_inventory_unit_cost(item)
    total_cost = (quantity * unit_cost).quantize(MONEY) if unit_cost is not None else None
    event = InventoryWasteEvent(
        organization_id=organization.id,
        location_id=location.id,
        inventory_item_id=item.id,
        quantity=quantity,
        unit=unit,
        reason=reason,
        occurred_at=_parse_occurred_at(payload.get("occurredAt")),
        note=str(payload.get("note") or "").strip(),
        unit_cost=unit_cost,
        total_cost=total_cost,
        created_by_user_id=current_user.id,
    )
    db.session.add(event)
    db.session.flush()
    after = (before - quantity).quantize(QTY)
    movement = InventoryMovement(
        organization_id=organization.id,
        location_id=location.id,
        inventory_item_id=item.id,
        quantity_delta=-quantity,
        quantity_before=before,
        quantity_after=after,
        unit=unit,
        source_type="inventory waste",
        source_record_id=str(event.id),
        source_line_id="",
        reason=reason,
        actor_user_id=current_user.id,
    )
    db.session.add(movement)
    db.session.flush()
    event.inventory_movement_id = movement.id
    item.current_on_hand = after
    item.updated_by_user_id = current_user.id
    item.updated_at = _now()
    record_audit_event(
        event_type="inventory.waste_recorded",
        entity_type="inventory_waste_event",
        entity_id=event.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"inventoryItemId": item.id, "quantity": float(quantity), "reason": reason, "totalCost": decimal_to_float(total_cost)},
    )
    response_payload = _serialize_waste_event(event)
    return _commit_json(response_payload, 201)


def _build_count_session_for_location(location: RestaurantLocation, organization_id: int):
    items = InventoryItem.query.filter_by(organization_id=organization_id, location_id=location.id, active=True).order_by(InventoryItem.name.asc()).all()
    return items


def _count_session_movement_conflicts(session_record: StockCountSession) -> list[dict[str, Any]]:
    conflicts: list[dict[str, Any]] = []
    if session_record.started_at is None:
        return conflicts
    for line in session_record.lines:
        if line.inventory_item_id is None:
            continue
        movement_count = InventoryMovement.query.filter(
            InventoryMovement.organization_id == session_record.organization_id,
            InventoryMovement.location_id == session_record.location_id,
            InventoryMovement.inventory_item_id == line.inventory_item_id,
            InventoryMovement.created_at > session_record.started_at,
        ).count()
        if movement_count > 0:
            item = line.inventory_item
            conflicts.append(
                {
                    "lineId": line.id,
                    "inventoryItemId": line.inventory_item_id,
                    "itemName": item.name if item else line.item_name_snapshot,
                    "movementCount": movement_count,
                }
            )
    return conflicts


@bp.get("/api/pilot/inventory/count-sessions")
@login_required
def list_count_sessions():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "operational.read")
    if permission_error is not None:
        return permission_error
    sessions = StockCountSession.query.filter_by(organization_id=organization.id, location_id=location.id).order_by(StockCountSession.updated_at.desc()).all()
    return jsonify({"countSessions": [serialize_count_session(entry) for entry in sessions]}), 200


@bp.post("/api/pilot/inventory/count-sessions")
@login_required
def create_count_session():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, _, _, location = context
    permission_error = _require_role(get_current_membership(), "stock_counts.manage")
    if permission_error is not None:
        return permission_error
    payload = _json_body()
    item_ids = payload.get("itemIds")
    if not isinstance(item_ids, list) or not item_ids:
        item_ids = [item.id for item in _build_count_session_for_location(location, organization.id)]
    requested_ids = [int(item_id) for item_id in item_ids]
    candidate_items = (
        InventoryItem.query.filter(
            InventoryItem.id.in_(requested_ids),
            InventoryItem.organization_id == organization.id,
            InventoryItem.location_id == location.id,
            InventoryItem.active.is_(True),
        )
        .order_by(InventoryItem.name.asc())
        .all()
    )
    if not candidate_items:
        return json_error("No inventory items available for this count session.", 400)
    candidate_ids = {item.id for item in candidate_items}
    missing_ids = [item_id for item_id in requested_ids if item_id not in candidate_ids]
    if missing_ids:
        return json_error("Validation failed.", 400, errors={"itemIds": "Some requested inventory items are unavailable or inactive."})
    session_record = StockCountSession(
        organization_id=organization.id,
        location_id=location.id,
        status="Draft",
        started_at=_now(),
        counted_by=str(payload.get("countedBy") or "").strip(),
        notes=str(payload.get("notes") or "").strip(),
        item_count=len(candidate_items),
        created_by_user_id=current_user.id,
        updated_at=_now(),
    )
    db.session.add(session_record)
    db.session.flush()
    lines = []
    for index, item in enumerate(candidate_items):
        lines.append(
            StockCountSessionLine(
                session_id=session_record.id,
                inventory_item_id=item.id,
                line_index=index,
                item_name_snapshot=item.name,
                stock_unit_snapshot=item.stock_unit,
                expected_quantity=item.current_on_hand,
                counted_quantity=None,
                variance=None,
                resulting_quantity=None,
                note="",
                status="pending",
            )
        )
    db.session.add_all(lines)
    record_audit_event(
        event_type="stock_counts.session_created",
        entity_type="stock_count_session",
        entity_id=session_record.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"itemCount": session_record.item_count, "countedBy": session_record.counted_by},
    )
    response_payload = serialize_count_session(session_record)
    return _commit_json(response_payload, 201)


@bp.get("/api/pilot/inventory/count-sessions/<int:session_id>")
@login_required
def get_count_session(session_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "operational.read")
    if permission_error is not None:
        return permission_error
    session_record = StockCountSession.query.filter_by(id=session_id, organization_id=organization.id, location_id=location.id).first()
    if session_record is None:
        return json_error("Stock count session not found.", 404)
    return jsonify(serialize_count_session(session_record)), 200


@bp.patch("/api/pilot/inventory/count-sessions/<int:session_id>")
@login_required
def update_count_session(session_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "stock_counts.manage")
    if permission_error is not None:
        return permission_error
    session_record = StockCountSession.query.filter_by(id=session_id, organization_id=organization.id, location_id=location.id).first()
    if session_record is None:
        return json_error("Stock count session not found.", 404)
    if session_record.status == "Completed":
        return json_error("Completed stock counts are read-only.", 409)
    payload = _json_body()
    if "updatedAt" in payload and payload.get("updatedAt") and session_record.updated_at is not None:
        expected_updated_at = _parse_utc_datetime(payload.get("updatedAt"))
        current_updated_at = session_record.updated_at.astimezone(timezone.utc)
        if expected_updated_at != current_updated_at:
            return json_error("This stock count has changed since it was opened.", 409, errors={"updatedAt": "Reload the count before saving again."})
    if "countedBy" in payload:
        session_record.counted_by = str(payload.get("countedBy") or "").strip()
    if "notes" in payload:
        session_record.notes = str(payload.get("notes") or "").strip()
    if "lines" in payload and isinstance(payload.get("lines"), list):
        line_payloads = payload.get("lines")
        lines_by_id = {line.id: line for line in session_record.lines}
        for index, line_payload in enumerate(line_payloads):
            line = lines_by_id.get(int(line_payload.get("id"))) if line_payload.get("id") else None
            if line is None:
                continue
            if "countedQuantity" in line_payload:
                counted = line_payload.get("countedQuantity")
                line.counted_quantity = _to_quantity(counted, field=f"lines[{index}].countedQuantity", required=False) if counted not in (None, "") else None
                if line.counted_quantity is not None and line.counted_quantity < 0:
                    return json_error("Counted quantity cannot be negative.", 400, errors={f"lines[{index}].countedQuantity": "Enter a quantity of zero or more."})
                line.variance = None if line.counted_quantity is None else (Decimal(line.counted_quantity) - Decimal(line.expected_quantity)).quantize(QTY)
                line.resulting_quantity = line.counted_quantity
                line.status = "confirmed" if line.counted_quantity is not None else "pending"
            if "note" in line_payload:
                line.note = str(line_payload.get("note") or "").strip()
    session_record.updated_at = _now()
    record_audit_event(
        event_type="stock_counts.session_updated",
        entity_type="stock_count_session",
        entity_id=session_record.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"countedBy": session_record.counted_by, "status": session_record.status},
    )
    response_payload = serialize_count_session(session_record)
    return _commit_json(response_payload)


@bp.post("/api/pilot/inventory/count-sessions/<int:session_id>/finalize")
@login_required
def finalize_count_session(session_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "stock_counts.manage")
    if permission_error is not None:
        return permission_error
    session_record = StockCountSession.query.filter_by(id=session_id, organization_id=organization.id, location_id=location.id).first()
    if session_record is None:
        return json_error("Stock count session not found.", 404)
    # Lock every counted item (ascending id) before the status and concurrency checks, so a writer that
    # committed while we waited is reflected in both and a duplicate finalize sees "Completed" (#248).
    lock_inventory_items(organization.id, location.id, [line.inventory_item_id for line in session_record.lines])
    db.session.refresh(session_record)
    if session_record.status == "Completed":
        return json_error("This stock count has already been finalized.", 409)
    incomplete = [line for line in session_record.lines if line.counted_quantity is None]
    if incomplete:
        return json_error("Finalize requires a counted quantity for every line.", 400, errors={"lines": "Fill in every line before finalizing."})
    payload = request.get_json(silent=True) or {}
    confirm_concurrency = bool(payload.get("confirmConcurrency"))
    conflicts = _count_session_movement_conflicts(session_record)
    if conflicts and not confirm_concurrency:
        return (
            jsonify(
                {
                    "error": "Inventory changed after this count began.",
                    "errors": {"concurrency": "Review the later movements before finalizing."},
                    "conflicts": conflicts,
                }
            ),
            409,
        )

    now = _now()
    try:
        for line in session_record.lines:
            item = line.inventory_item
            if item is None or line.counted_quantity is None:
                continue
            after = Decimal(line.counted_quantity).quantize(QTY)
            before = Decimal(item.current_on_hand)
            delta = (after - before).quantize(QTY)
            if after < 0:
                raise RequestValidationError("Stock count would make inventory negative.", {"countedQuantity": f"{line.item_name_snapshot} cannot be negative."})
            movement = InventoryMovement(
                organization_id=organization.id,
                location_id=location.id,
                inventory_item_id=item.id,
                quantity_delta=delta,
                quantity_before=before,
                quantity_after=after,
                unit=item.stock_unit,
                source_type="stock count reconciliation",
                source_record_id=str(session_record.id),
                source_line_id=str(line.id),
                reason=line.note or f"Stock count {session_record.id}",
                actor_user_id=current_user.id,
            )
            item.current_on_hand = after
            item.last_counted_at = now
            item.updated_by_user_id = current_user.id
            item.updated_at = now
            db.session.add(movement)
        session_record.status = "Completed"
        session_record.completed_at = now
        session_record.updated_at = now
        session_record.finalized_by_user_id = current_user.id
        record_audit_event(
            event_type="stock_counts.session_finalized",
            entity_type="stock_count_session",
            entity_id=session_record.id,
            organization_id=organization.id,
            location_id=location.id,
            actor_user_id=current_user.id,
            metadata={"itemCount": session_record.item_count, "status": session_record.status},
        )
        response_payload = serialize_count_session(session_record)
        return _commit_json(response_payload)
    except IntegrityError:
        db.session.rollback()
        refreshed = StockCountSession.query.filter_by(id=session_id, organization_id=organization.id, location_id=location.id).first()
        if refreshed is not None and refreshed.status == "Completed":
            return json_error("This stock count has already been finalized.", 409)
        return json_error("Could not finalize the stock count.", 500)
    except RequestValidationError as exc:
        db.session.rollback()
        return json_error(exc.message, 400, errors=exc.errors)
    except Exception:
        db.session.rollback()
        return json_error("Could not finalize the stock count.", 500)


@bp.post("/api/pilot/reorder-plan/<int:item_id>/ordered")
@login_required
def mark_reorder_item_ordered(item_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "reorder.manage")
    if permission_error is not None:
        return permission_error
    item = InventoryItem.query.filter_by(id=item_id, organization_id=organization.id, location_id=location.id).first()
    if item is None:
        return json_error("Inventory item not found.", 404)
    suggestion = _reorder_suggestion_for_item(item)
    if suggestion is None:
        return json_error("That item does not need ordering.", 400)
    intent = ReorderIntent.query.filter_by(organization_id=organization.id, location_id=location.id, inventory_item_id=item.id).first()
    if intent is None:
        intent = ReorderIntent(
            organization_id=organization.id,
            location_id=location.id,
            inventory_item_id=item.id,
            suggested_quantity=Decimal(str(suggestion["suggestedQuantity"])),
            adjusted_quantity=Decimal(str(suggestion["adjustedQuantity"])),
            estimated_cost=Decimal(str(suggestion["estimatedCost"])) if suggestion["estimatedCost"] is not None else None,
            status="Ordered",
            ordered_at=_now(),
            notes="",
            actor_user_id=current_user.id,
        )
        db.session.add(intent)
    else:
        intent.status = "Ordered"
        intent.ordered_at = _now()
        intent.updated_at = _now()
        intent.actor_user_id = current_user.id
    db.session.flush()
    record_audit_event(
        event_type="reorder.intent_marked_ordered",
        entity_type="reorder_intent",
        entity_id=intent.id if intent.id is not None else item.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"inventoryItemId": item.id, "status": intent.status},
    )
    response_payload = serialize_reorder_intent(intent)
    return _commit_json(response_payload)


@bp.get("/api/pilot/reorder-plan")
@login_required
def reorder_plan():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "reorder.manage")
    if permission_error is not None:
        return permission_error
    items = InventoryItem.query.filter_by(organization_id=organization.id, location_id=location.id, active=True).order_by(InventoryItem.name.asc()).all()
    intents = ReorderIntent.query.filter_by(organization_id=organization.id, location_id=location.id).all()
    intent_by_item = {intent.inventory_item_id: intent for intent in intents}
    suggestions = []
    for item in items:
        suggestion = _reorder_suggestion_for_item(item)
        if suggestion is None:
            continue
        intent = intent_by_item.get(item.id)
        if intent is not None:
            suggestion["status"] = intent.status
            suggestion["adjustedQuantity"] = float(intent.adjusted_quantity)
        suggestions.append(suggestion)
    suggestions.sort(key=lambda entry: (entry["stockStatus"] != "Out of stock", entry["stockStatus"] != "Reorder now", entry["inventoryItemName"]))
    groups = _group_reorder_by_supplier(suggestions)
    return jsonify({"suggestions": suggestions, "groupedBySupplier": groups, "activeInventoryItemCount": len(items), "inventoryItems": [serialize_inventory_item(item) for item in items], "refreshedAt": _now().isoformat()}), 200


def _current_reorder_suggestions_for_location(organization_id: int, location_id: int) -> list[dict[str, Any]]:
    items = InventoryItem.query.filter_by(organization_id=organization_id, location_id=location_id, active=True).order_by(InventoryItem.name.asc()).all()
    intents = ReorderIntent.query.filter_by(organization_id=organization_id, location_id=location_id).all()
    intent_by_item = {intent.inventory_item_id: intent for intent in intents}
    suggestions = []
    for item in items:
        suggestion = _reorder_suggestion_for_item(item)
        if suggestion is None:
            continue
        intent = intent_by_item.get(item.id)
        if intent is not None:
            suggestion["status"] = intent.status
            suggestion["adjustedQuantity"] = float(intent.adjusted_quantity)
        suggestions.append(suggestion)
    suggestions.sort(key=lambda entry: (entry["stockStatus"] != "Out of stock", entry["stockStatus"] != "Reorder now", entry["inventoryItemName"]))
    return suggestions


def _current_reorder_groups_for_location(organization_id: int, location_id: int):
    suggestions = _current_reorder_suggestions_for_location(organization_id, location_id)
    return suggestions, _group_reorder_by_supplier(suggestions)


def _create_reorder_plan_from_current(organization_id: int, location_id: int, *, user_id: int) -> ReorderPlan:
    existing_draft = ReorderPlan.query.filter_by(organization_id=organization_id, location_id=location_id, status="Draft").order_by(ReorderPlan.updated_at.desc()).first()
    if existing_draft is not None:
        return existing_draft

    suggestions = _current_reorder_suggestions_for_location(organization_id, location_id)
    plan = ReorderPlan(
        organization_id=organization_id,
        location_id=location_id,
        name=f"Reorder plan { _now().date().isoformat() }",
        status="Draft",
        notes="",
        created_by_user_id=user_id,
    )
    db.session.add(plan)
    db.session.flush()
    lines = []
    for index, suggestion in enumerate(suggestions):
        item = InventoryItem.query.filter_by(id=suggestion["inventoryItemId"], organization_id=organization_id, location_id=location_id).first()
        if item is None:
            continue
        lines.append(
            ReorderPlanLine(
                plan_id=plan.id,
                inventory_item_id=item.id,
                supplier_id=item.supplier_id,
                line_index=index,
                inventory_item_name_snapshot=item.name,
                supplier_name_snapshot=suggestion["supplier"] or item.preferred_supplier_name or (item.supplier.name if item.supplier else ""),
                category_snapshot=item.category,
                purchase_unit_snapshot=item.last_purchase_unit or item.stock_unit or "each",
                inventory_unit_snapshot=item.stock_unit or "each",
                conversion_factor_snapshot=item.last_purchase_conversion_factor or Decimal("1"),
                current_on_hand_snapshot=item.current_on_hand,
                minimum_quantity_snapshot=item.min_quantity,
                par_level_snapshot=item.par_level,
                suggested_quantity_snapshot=Decimal(str(suggestion["suggestedQuantity"])),
                order_quantity=Decimal(str(
                    suggestion["suggestedPurchaseQuantity"]
                    if suggestion.get("suggestedPurchaseQuantity") is not None
                    else suggestion["suggestedQuantity"]
                )),
                excluded=False,
                estimated_unit_cost_snapshot=Decimal(str(suggestion["latestPurchasePrice"])) if suggestion.get("latestPurchasePrice") is not None else None,
                estimated_line_cost_snapshot=Decimal(str(suggestion["estimatedCost"])) if suggestion.get("estimatedCost") is not None else None,
                notes="",
            )
        )
    db.session.add_all(lines)
    db.session.flush()
    return plan


def _reorder_plan_queryset(organization_id: int, location_id: int):
    return ReorderPlan.query.filter_by(organization_id=organization_id, location_id=location_id).order_by(ReorderPlan.created_at.desc(), ReorderPlan.updated_at.desc())


def _reorder_plan_line_estimated_cost(line: ReorderPlanLine) -> Decimal | None:
    if line.excluded or line.estimated_unit_cost_snapshot is None:
        return None
    quantity = Decimal(line.order_quantity or 0)
    if quantity < 0:
        return None
    # order_quantity is already expressed in purchase units. The snapshot
    # price is the price for one purchase unit; conversion is only used when
    # deriving order_quantity from stock quantity.
    return (quantity * Decimal(line.estimated_unit_cost_snapshot)).quantize(MONEY)


@bp.get("/api/pilot/reorder-plans")
@login_required
def list_reorder_plans():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "reorder.manage")
    if permission_error is not None:
        return permission_error
    plans = _reorder_plan_queryset(organization.id, location.id).all()
    active_draft = next((plan for plan in plans if plan.status == "Draft"), None)
    return jsonify({"plans": [serialize_reorder_plan(plan) for plan in plans], "activeDraftPlanId": active_draft.id if active_draft else None}), 200


@bp.post("/api/pilot/reorder-plans")
@login_required
def create_or_open_reorder_plan():
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "reorder.manage")
    if permission_error is not None:
        return permission_error
    existing_draft = ReorderPlan.query.filter_by(organization_id=organization.id, location_id=location.id, status="Draft").order_by(ReorderPlan.updated_at.desc()).first()
    plan = _create_reorder_plan_from_current(organization.id, location.id, user_id=current_user.id)
    try:
        record_audit_event(
            event_type="reorder.plan_created",
            entity_type="reorder_plan",
            entity_id=plan.id,
            organization_id=organization.id,
            location_id=location.id,
            actor_user_id=current_user.id,
            metadata={"status": plan.status, "name": plan.name},
        )
        response_payload = serialize_reorder_plan(plan)
        return _commit_json(response_payload, 200 if existing_draft is not None else 201)
    except IntegrityError:
        db.session.rollback()
        existing = ReorderPlan.query.filter_by(organization_id=organization.id, location_id=location.id, status="Draft").order_by(ReorderPlan.updated_at.desc()).first()
        if existing is None:
            return json_error("Could not start the reorder plan.", 500)
        plan = existing
        response_payload = serialize_reorder_plan(plan)
        return jsonify(response_payload), 200 if existing_draft is not None else 201


@bp.get("/api/pilot/reorder-plans/<int:plan_id>")
@login_required
def get_reorder_plan(plan_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "reorder.manage")
    if permission_error is not None:
        return permission_error
    plan = ReorderPlan.query.filter_by(id=plan_id, organization_id=organization.id, location_id=location.id).first()
    if plan is None:
        return json_error("Reorder plan not found.", 404)
    return jsonify(serialize_reorder_plan(plan)), 200


@bp.patch("/api/pilot/reorder-plans/<int:plan_id>")
@login_required
def update_reorder_plan(plan_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "reorder.manage")
    if permission_error is not None:
        return permission_error
    plan = ReorderPlan.query.filter_by(id=plan_id, organization_id=organization.id, location_id=location.id).first()
    if plan is None:
        return json_error("Reorder plan not found.", 404)
    if plan.status == "Completed":
        return json_error("Completed reorder plans are read-only.", 409)
    if plan.status == "Prepared":
        return json_error("Prepared reorder plans are frozen for review.", 409)
    payload = _json_body()
    if "name" in payload:
        plan.name = str(payload.get("name") or "").strip() or plan.name
    if "notes" in payload:
        plan.notes = str(payload.get("notes") or "").strip()
    if "lines" in payload and isinstance(payload.get("lines"), list):
        lines_by_id = {line.id: line for line in plan.lines}
        for index, line_payload in enumerate(payload.get("lines")):
            line = lines_by_id.get(int(line_payload.get("id"))) if line_payload.get("id") else None
            if line is None and line_payload.get("inventoryItemId") and plan.status == "Draft":
                item = InventoryItem.query.filter_by(id=int(line_payload["inventoryItemId"]), organization_id=organization.id, location_id=location.id, active=True).first()
                if item is None or any(existing.inventory_item_id == item.id for existing in plan.lines):
                    continue
                suggestion = _reorder_suggestion_for_item(item)
                conversion_factor = Decimal(item.last_purchase_conversion_factor or 1)
                purchase_unit = item.last_purchase_unit or item.stock_unit or "each"
                latest_cost = Decimal(item.latest_purchase_price or 0)
                suggested_quantity = Decimal(str(suggestion["suggestedQuantity"])) if suggestion else Decimal("0")
                default_order_quantity = _purchase_quantity_for_stock(suggested_quantity, conversion_factor, purchase_unit)
                if default_order_quantity is None:
                    default_order_quantity = Decimal("0")
                raw_order_quantity = line_payload["orderQuantity"] if "orderQuantity" in line_payload else default_order_quantity
                order_quantity = _to_quantity(raw_order_quantity, field=f"lines[{index}].orderQuantity", required=False)
                if order_quantity < 0:
                    raise RequestValidationError("Validation failed.", {f"lines[{index}].orderQuantity": "Order quantity cannot be negative."})
                estimated_line_cost = None
                if latest_cost > 0:
                    estimated_line_cost = (order_quantity * latest_cost).quantize(MONEY)
                line = ReorderPlanLine(
                    plan_id=plan.id,
                    inventory_item_id=item.id,
                    supplier_id=item.supplier_id,
                    line_index=len(plan.lines),
                    inventory_item_name_snapshot=item.name,
                    supplier_name_snapshot=item.preferred_supplier_name or (item.supplier.name if item.supplier else ""),
                    category_snapshot=item.category,
                    purchase_unit_snapshot=purchase_unit,
                    inventory_unit_snapshot=item.stock_unit or "each",
                    conversion_factor_snapshot=conversion_factor,
                    current_on_hand_snapshot=item.current_on_hand,
                    minimum_quantity_snapshot=item.min_quantity,
                    par_level_snapshot=item.par_level,
                    suggested_quantity_snapshot=suggested_quantity,
                    order_quantity=order_quantity,
                    excluded=bool(line_payload.get("excluded", False)),
                    estimated_unit_cost_snapshot=latest_cost if latest_cost > 0 else None,
                    estimated_line_cost_snapshot=estimated_line_cost,
                    notes=str(line_payload.get("notes") or "").strip(),
                )
                db.session.add(line)
                plan.lines.append(line)
                lines_by_id[line.id] = line
            if line is None:
                continue
            if "orderQuantity" in line_payload:
                line.order_quantity = _to_quantity(line_payload.get("orderQuantity"), field=f"lines[{index}].orderQuantity", required=False)
                if line.order_quantity < 0:
                    raise RequestValidationError("Validation failed.", {f"lines[{index}].orderQuantity": "Order quantity cannot be negative."})
            if "excluded" in line_payload:
                line.excluded = bool(line_payload.get("excluded"))
            if "notes" in line_payload:
                line.notes = str(line_payload.get("notes") or "").strip()
            if "supplierNameSnapshot" in line_payload and line_payload.get("supplierNameSnapshot") is not None:
                line.supplier_name_snapshot = str(line_payload.get("supplierNameSnapshot") or "").strip()
            line.estimated_line_cost_snapshot = _reorder_plan_line_estimated_cost(line)
    plan.updated_at = _now()
    record_audit_event(
        event_type="reorder.plan_updated",
        entity_type="reorder_plan",
        entity_id=plan.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"status": plan.status, "name": plan.name},
    )
    # New lines need database ids in the response so the next edit can target
    # them; serialize only after the pending inserts have been flushed.
    db.session.flush()
    response_payload = serialize_reorder_plan(plan)
    return _commit_json(response_payload)


@bp.post("/api/pilot/reorder-plans/<int:plan_id>/prepare")
@login_required
def prepare_reorder_plan(plan_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "reorder.manage")
    if permission_error is not None:
        return permission_error
    plan = ReorderPlan.query.filter_by(id=plan_id, organization_id=organization.id, location_id=location.id).first()
    if plan is None:
        return json_error("Reorder plan not found.", 404)
    if plan.status == "Completed":
        return json_error("Completed reorder plans are read-only.", 409)
    plan.status = "Prepared"
    plan.prepared_at = _now()
    plan.prepared_by_user_id = current_user.id
    plan.updated_at = _now()
    record_audit_event(
        event_type="reorder.plan_prepared",
        entity_type="reorder_plan",
        entity_id=plan.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"status": plan.status},
    )
    response_payload = serialize_reorder_plan(plan)
    return _commit_json(response_payload)


@bp.post("/api/pilot/reorder-plans/<int:plan_id>/complete")
@login_required
def complete_reorder_plan(plan_id: int):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "reorder.manage")
    if permission_error is not None:
        return permission_error
    plan = ReorderPlan.query.filter_by(id=plan_id, organization_id=organization.id, location_id=location.id).first()
    if plan is None:
        return json_error("Reorder plan not found.", 404)
    if plan.status == "Completed":
        return json_error("This reorder plan has already been completed.", 409)
    if not any(not line.excluded for line in plan.lines):
        return json_error("Add at least one item to the order before completing this plan.", 400)
    if plan.status != "Prepared":
        return json_error("Prepare the reorder plan before completing it.", 409)
    plan.status = "Completed"
    plan.completed_at = _now()
    plan.completed_by_user_id = current_user.id
    plan.updated_at = _now()
    record_audit_event(
        event_type="reorder.plan_completed",
        entity_type="reorder_plan",
        entity_id=plan.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"status": plan.status},
    )
    response_payload = serialize_reorder_plan(plan)
    return _commit_json(response_payload)


def _menu_costing_context():
    context = _require_context()
    if context is None:
        return None
    organization, membership, _, location = context
    permission_error = _require_role(membership, "menu_costing.manage")
    if permission_error is not None:
        return permission_error
    return organization, location


def _menu_costing_recipe_response(organization_id: int, location_id: int):
    recipes = (
        Recipe.query.filter_by(organization_id=organization_id, location_id=location_id)
        .options(selectinload(Recipe.ingredients).joinedload(RecipeIngredient.inventory_item))
        .order_by(Recipe.active.desc(), Recipe.name.asc(), Recipe.id.asc())
        .all()
    )
    return [serialize_recipe(recipe) for recipe in recipes]


def _menu_costing_menu_item_response(organization_id: int, location_id: int):
    menu_items = (
        MenuItem.query.filter_by(organization_id=organization_id, location_id=location_id)
        .options(joinedload(MenuItem.recipe).selectinload(Recipe.ingredients).joinedload(RecipeIngredient.inventory_item))
        .order_by(MenuItem.active.desc(), MenuItem.category.asc(), MenuItem.name.asc(), MenuItem.id.asc())
        .all()
    )
    return [serialize_menu_item(menu_item) for menu_item in menu_items]


def _require_menu_costing_recipe(recipe_id: int, organization_id: int, location_id: int) -> Recipe | None:
    return Recipe.query.filter_by(id=recipe_id, organization_id=organization_id, location_id=location_id).first()


def _require_menu_costing_menu_item(menu_item_id: int, organization_id: int, location_id: int) -> MenuItem | None:
    return MenuItem.query.filter_by(id=menu_item_id, organization_id=organization_id, location_id=location_id).first()


def _menu_costing_recipe_payload(payload: dict[str, Any], recipe: Recipe | None = None) -> dict[str, Any]:
    name = str(payload.get("name", recipe.name if recipe else "")).strip()
    if not name:
        raise RequestValidationError("Validation failed.", {"name": "This field is required."})

    yield_quantity_raw = payload.get("yieldQuantity", recipe.yield_quantity if recipe else 1)
    try:
        yield_quantity = _to_quantity(yield_quantity_raw, field="yieldQuantity")
    except RequestValidationError:
        raise

    if yield_quantity <= 0:
        raise RequestValidationError("Validation failed.", {"yieldQuantity": "Yield quantity must be greater than zero."})

    yield_unit = str(payload.get("yieldUnit", recipe.yield_unit if recipe else "servings")).strip() or "servings"
    return {
        "name": name,
        "normalized_name": _normalize_name(name),
        "description": str(payload.get("description", recipe.description if recipe else "")).strip(),
        "yield_quantity": yield_quantity,
        "yield_unit": yield_unit,
        "active": bool(payload.get("active", recipe.active if recipe else True)),
        "notes": str(payload.get("notes", recipe.notes if recipe else "")).strip(),
    }


def _recipe_editor_replay_matches(recipe: Recipe, recipe_data: dict[str, Any], rows: list[dict[str, Any]]) -> bool:
    """Recognize a retry whose first replacement transaction committed before its response was lost."""
    if any(getattr(recipe, field) != value for field, value in {
        "name": recipe_data["name"],
        "normalized_name": recipe_data["normalized_name"],
        "description": recipe_data["description"],
        "yield_quantity": recipe_data["yield_quantity"],
        "yield_unit": recipe_data["yield_unit"],
        "active": recipe_data["active"],
        "notes": recipe_data["notes"],
    }.items()):
        return False
    current_rows = sorted(recipe.ingredients, key=lambda ingredient: (ingredient.sort_order, ingredient.id))
    desired_rows = sorted(rows, key=lambda row: (row["sort_order"], row["inventory_item"].id))
    if len(current_rows) != len(desired_rows):
        return False
    return all(
        current.inventory_item_id == desired["inventory_item"].id
        and current.quantity_required == desired["quantity"]
        and current.unit == desired["unit"]
        and current.notes == desired["notes"]
        and current.sort_order == desired["sort_order"]
        for current, desired in zip(current_rows, desired_rows)
    )


def _menu_costing_menu_item_payload(payload: dict[str, Any], menu_item: MenuItem | None = None) -> dict[str, Any]:
    name = str(payload.get("name", menu_item.name if menu_item else "")).strip()
    if not name:
        raise RequestValidationError("Validation failed.", {"name": "This field is required."})

    selling_price_raw = payload.get("sellingPrice", menu_item.selling_price if menu_item else 0)
    selling_price = _to_decimal(selling_price_raw, field="sellingPrice", required=False)
    if selling_price < 0:
        raise RequestValidationError("Validation failed.", {"sellingPrice": "Selling price cannot be negative."})

    recipe_id = payload.get("recipeId", menu_item.recipe_id if menu_item else None)
    if recipe_id in (None, ""):
        recipe_id_int = None
    else:
        try:
            recipe_id_int = int(recipe_id)
        except (TypeError, ValueError):
            raise RequestValidationError("Validation failed.", {"recipeId": "Enter a valid whole number."}) from None

    category = str(payload.get("category", menu_item.category if menu_item else "Other")).strip() or "Other"
    return {
        "name": name,
        "normalized_name": _normalize_name(name),
        "category": category,
        "selling_price": selling_price,
        "recipe_id": recipe_id_int,
        "active": bool(payload.get("active", menu_item.active if menu_item else True)),
        "notes": str(payload.get("notes", menu_item.notes if menu_item else "")).strip(),
    }


@bp.get("/api/pilot/menu-costing")
@login_required
def menu_costing():
    context = _menu_costing_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, location = context
    requested_location_id = request.args.get("locationId", type=int)
    if requested_location_id is not None and requested_location_id != location.id:
        requested_location = RestaurantLocation.query.filter_by(id=requested_location_id, organization_id=organization.id).first()
        if requested_location is None:
            return json_error("Location not found.", 404)
        location = requested_location
    return (
        jsonify(
            {
                "organizationId": organization.id,
                "locationId": location.id,
                "recipes": _menu_costing_recipe_response(organization.id, location.id),
                "menuItems": _menu_costing_menu_item_response(organization.id, location.id),
            }
        ),
        200,
    )


@bp.post("/api/pilot/menu-costing/recipes")
@login_required
def create_menu_costing_recipe():
    context = _menu_costing_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, location = context
    payload = _json_body()
    recipe_data = _menu_costing_recipe_payload(payload)

    existing = Recipe.query.filter_by(
        organization_id=organization.id,
        location_id=location.id,
        normalized_name=recipe_data["normalized_name"],
    ).first()
    if existing is not None:
        return json_error("A recipe with that name already exists in this location.", 409)

    recipe = Recipe(organization_id=organization.id, location_id=location.id, created_by_user_id=current_user.id, updated_by_user_id=current_user.id, **recipe_data)
    db.session.add(recipe)
    db.session.flush()
    record_audit_event(
        event_type="menu_costing.recipe_created",
        entity_type="recipe",
        entity_id=recipe.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"name": recipe.name},
    )
    response_payload = serialize_recipe(recipe)
    return _commit_json(response_payload, 201)


@bp.patch("/api/pilot/menu-costing/recipes/<int:recipe_id>")
@login_required
def update_menu_costing_recipe(recipe_id: int):
    context = _menu_costing_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, location = context
    recipe = _require_menu_costing_recipe(recipe_id, organization.id, location.id)
    if recipe is None:
        return json_error("Recipe not found.", 404)

    payload = _json_body()
    recipe_data = _menu_costing_recipe_payload(payload, recipe)

    if recipe_data["normalized_name"] != recipe.normalized_name:
        existing = Recipe.query.filter(
            Recipe.organization_id == organization.id,
            Recipe.location_id == location.id,
            Recipe.normalized_name == recipe_data["normalized_name"],
            Recipe.id != recipe.id,
        ).first()
        if existing is not None:
            return json_error("A recipe with that name already exists in this location.", 409)

    for field, value in recipe_data.items():
        setattr(recipe, field, value)
    recipe.updated_by_user_id = current_user.id
    record_audit_event(
        event_type="menu_costing.recipe_updated",
        entity_type="recipe",
        entity_id=recipe.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"name": recipe.name},
    )
    response_payload = serialize_recipe(recipe)
    return _commit_json(response_payload)


@bp.delete("/api/pilot/menu-costing/recipes/<int:recipe_id>")
@login_required
def delete_menu_costing_recipe(recipe_id: int):
    context = _menu_costing_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, location = context
    recipe = _require_menu_costing_recipe(recipe_id, organization.id, location.id)
    if recipe is None:
        return json_error("Recipe not found.", 404)
    db.session.delete(recipe)
    record_audit_event(
        event_type="menu_costing.recipe_deleted",
        entity_type="recipe",
        entity_id=recipe.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"name": recipe.name},
    )
    try:
        db.session.commit()
    except IntegrityError:
        db.session.rollback()
        return json_error("Remove any menu items linked to this recipe before deleting it.", 409)
    return jsonify({"ok": True}), 200


def _legacy_menu_costing_recipe_editor_not_registered(recipe_id: int):
    """Persist recipe metadata and its complete ingredient draft atomically."""
    context = _menu_costing_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, location = context
    recipe = (
        Recipe.query.filter_by(id=recipe_id, organization_id=organization.id, location_id=location.id)
        .options(selectinload(Recipe.ingredients))
        .first()
    )
    if recipe is None:
        return json_error("Recipe not found.", 404)

    payload = _json_body()
    recipe_data = _menu_costing_recipe_payload(payload, recipe)
    ingredients_payload = payload.get("ingredients")
    if not isinstance(ingredients_payload, list):
        raise RequestValidationError("Validation failed.", {"ingredients": "Send the complete ingredient list."})

    rows: list[dict[str, Any]] = []
    seen_inventory_ids: set[int] = set()
    existing_by_id = {ingredient.id: ingredient for ingredient in recipe.ingredients}
    invalid_row_id_field: str | None = None
    for index, raw in enumerate(ingredients_payload):
        if not isinstance(raw, dict):
            raise RequestValidationError("Validation failed.", {f"ingredients[{index}]": "Ingredient must be an object."})
        try:
            inventory_item_id = int(raw.get("inventoryItemId"))
        except (TypeError, ValueError):
            raise RequestValidationError("Validation failed.", {f"ingredients[{index}].inventoryItemId": "Choose an inventory item."}) from None
        if inventory_item_id in seen_inventory_ids:
            raise RequestValidationError("Validation failed.", {f"ingredients[{index}].inventoryItemId": "An inventory item can appear only once."})
        seen_inventory_ids.add(inventory_item_id)
        inventory_item = InventoryItem.query.filter_by(id=inventory_item_id, organization_id=organization.id, location_id=location.id).first()
        if inventory_item is None:
            return json_error("Inventory item not found.", 404)
        quantity = _to_quantity(raw.get("quantityRequired"), field=f"ingredients[{index}].quantityRequired")
        if quantity <= 0:
            raise RequestValidationError("Validation failed.", {f"ingredients[{index}].quantityRequired": "Quantity must be greater than zero."})
        row_id = raw.get("id")
        if row_id not in (None, ""):
            try:
                row_id_int = int(row_id)
            except (TypeError, ValueError):
                raise RequestValidationError("Validation failed.", {f"ingredients[{index}].id": "Enter a valid ingredient id."}) from None
            ingredient = existing_by_id.get(row_id_int)
        else:
            ingredient = None
        if row_id not in (None, "") and ingredient is None and invalid_row_id_field is None:
            invalid_row_id_field = f"ingredients[{index}].id"
        rows.append({"ingredient": ingredient, "inventory_item": inventory_item, "quantity": quantity, "unit": str(raw.get("unit", inventory_item.stock_unit or "each")).strip() or (inventory_item.stock_unit or "each"), "notes": str(raw.get("notes", "")).strip(), "sort_order": _to_int(raw.get("sortOrder", index), field=f"ingredients[{index}].sortOrder", required=False)})

    if invalid_row_id_field is not None:
        if _recipe_editor_replay_matches(recipe, recipe_data, rows):
            return _commit_json(serialize_recipe(recipe))
        raise RequestValidationError("Validation failed.", {invalid_row_id_field: "Ingredient does not belong to this recipe."})

    if recipe_data["normalized_name"] != recipe.normalized_name:
        duplicate = Recipe.query.filter_by(organization_id=organization.id, location_id=location.id, normalized_name=recipe_data["normalized_name"]).filter(Recipe.id != recipe.id).first()
        if duplicate is not None:
            return json_error("A recipe with that name already exists in this location.", 409)

    try:
        for field, value in recipe_data.items():
            setattr(recipe, field, value)
        recipe.updated_by_user_id = current_user.id
        retained = {row["ingredient"] for row in rows if row["ingredient"] is not None}
        replaced = {
            row["ingredient"]
            for row in rows
            if row["ingredient"] is not None and row["ingredient"].inventory_item_id != row["inventory_item"].id
        }
        for ingredient in recipe.ingredients:
            if ingredient not in retained or ingredient in replaced:
                db.session.delete(ingredient)
        db.session.flush()
        for row in rows:
            ingredient = row["ingredient"]
            if ingredient is None or ingredient in replaced:
                ingredient = RecipeIngredient(organization_id=organization.id, recipe_id=recipe.id, created_by_user_id=current_user.id)
                db.session.add(ingredient)
            ingredient.inventory_item_id = row["inventory_item"].id
            ingredient.quantity_required = row["quantity"]
            ingredient.unit = row["unit"]
            ingredient.notes = row["notes"]
            ingredient.sort_order = row["sort_order"]
            ingredient.updated_by_user_id = current_user.id
        db.session.flush()
        record_audit_event(event_type="menu_costing.recipe_editor_saved", entity_type="recipe", entity_id=recipe.id, organization_id=organization.id, location_id=location.id, actor_user_id=current_user.id, metadata={"ingredientCount": len(rows)})
        db.session.expire(recipe, ["ingredients"])
        response_payload = serialize_recipe(recipe)
        return _commit_json(response_payload)
    except IntegrityError:
        db.session.rollback()
        return json_error("The recipe could not be saved because an ingredient is duplicated or no longer available.", 409)


@bp.post("/api/pilot/menu-costing/recipes/<int:recipe_id>/ingredients")
@login_required
def create_menu_costing_recipe_ingredient(recipe_id: int):
    context = _menu_costing_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, location = context
    recipe = _require_menu_costing_recipe(recipe_id, organization.id, location.id)
    if recipe is None:
        return json_error("Recipe not found.", 404)

    payload = _json_body()
    inventory_item_id = payload.get("inventoryItemId")
    if inventory_item_id in (None, ""):
        raise RequestValidationError("Validation failed.", {"inventoryItemId": "This field is required."})
    try:
        inventory_item_id_int = int(inventory_item_id)
    except (TypeError, ValueError):
        raise RequestValidationError("Validation failed.", {"inventoryItemId": "Enter a valid whole number."}) from None

    inventory_item = InventoryItem.query.filter_by(id=inventory_item_id_int, organization_id=organization.id, location_id=location.id).first()
    if inventory_item is None:
        return json_error("Inventory item not found.", 404)

    existing = RecipeIngredient.query.filter_by(recipe_id=recipe.id, inventory_item_id=inventory_item.id).first()
    if existing is not None:
        return json_error("That ingredient is already linked to this recipe.", 409)

    quantity_required = _to_quantity(payload.get("quantityRequired", 0), field="quantityRequired")
    if quantity_required <= 0:
        raise RequestValidationError("Validation failed.", {"quantityRequired": "Ingredient quantity must be greater than zero."})

    ingredient = RecipeIngredient(
        organization_id=organization.id,
        recipe_id=recipe.id,
        inventory_item_id=inventory_item.id,
        quantity_required=quantity_required,
        unit=str(payload.get("unit", inventory_item.stock_unit or "each")).strip() or (inventory_item.stock_unit or "each"),
        notes=str(payload.get("notes", "")).strip(),
        sort_order=_to_int(payload.get("sortOrder", 0), field="sortOrder", required=False),
        created_by_user_id=current_user.id,
        updated_by_user_id=current_user.id,
    )
    db.session.add(ingredient)
    db.session.flush()
    record_audit_event(
        event_type="menu_costing.recipe_ingredient_created",
        entity_type="recipe_ingredient",
        entity_id=ingredient.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"recipeId": recipe.id, "inventoryItemId": inventory_item.id},
    )
    response_payload = serialize_recipe(recipe)
    return _commit_json(response_payload, 201)


@bp.patch("/api/pilot/menu-costing/recipes/<int:recipe_id>/ingredients/<int:ingredient_id>")
@login_required
def update_menu_costing_recipe_ingredient(recipe_id: int, ingredient_id: int):
    context = _menu_costing_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, location = context
    recipe = _require_menu_costing_recipe(recipe_id, organization.id, location.id)
    if recipe is None:
        return json_error("Recipe not found.", 404)
    ingredient = RecipeIngredient.query.filter_by(id=ingredient_id, recipe_id=recipe.id, organization_id=organization.id).first()
    if ingredient is None:
        return json_error("Ingredient not found.", 404)

    payload = _json_body()
    if "inventoryItemId" in payload:
        try:
            inventory_item_id = int(payload["inventoryItemId"])
        except (TypeError, ValueError):
            raise RequestValidationError("Validation failed.", {"inventoryItemId": "Enter a valid whole number."}) from None
        inventory_item = InventoryItem.query.filter_by(
            id=inventory_item_id,
            organization_id=organization.id,
            location_id=location.id,
        ).first()
        if inventory_item is None:
            return json_error("Inventory item not found.", 404)
        ingredient.inventory_item_id = inventory_item.id
        ingredient.unit = str(payload.get("unit", inventory_item.stock_unit or ingredient.unit)).strip() or (inventory_item.stock_unit or ingredient.unit)

    if "quantityRequired" in payload:
        quantity_required = _to_quantity(payload.get("quantityRequired"), field="quantityRequired")
        if quantity_required <= 0:
            raise RequestValidationError("Validation failed.", {"quantityRequired": "Ingredient quantity must be greater than zero."})
        ingredient.quantity_required = quantity_required

    if "unit" in payload:
        ingredient.unit = str(payload.get("unit", ingredient.unit)).strip() or ingredient.unit
    if "notes" in payload:
        ingredient.notes = str(payload.get("notes", ingredient.notes)).strip()
    if "sortOrder" in payload:
        ingredient.sort_order = _to_int(payload.get("sortOrder"), field="sortOrder", required=False)

    ingredient.updated_by_user_id = current_user.id
    record_audit_event(
        event_type="menu_costing.recipe_ingredient_updated",
        entity_type="recipe_ingredient",
        entity_id=ingredient.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"recipeId": recipe.id, "inventoryItemId": ingredient.inventory_item_id},
    )
    response_payload = serialize_recipe(recipe)
    return _commit_json(response_payload)


@bp.delete("/api/pilot/menu-costing/recipes/<int:recipe_id>/ingredients/<int:ingredient_id>")
@login_required
def delete_menu_costing_recipe_ingredient(recipe_id: int, ingredient_id: int):
    context = _menu_costing_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, location = context
    recipe = _require_menu_costing_recipe(recipe_id, organization.id, location.id)
    if recipe is None:
        return json_error("Recipe not found.", 404)
    ingredient = RecipeIngredient.query.filter_by(id=ingredient_id, recipe_id=recipe.id, organization_id=organization.id).first()
    if ingredient is None:
        return json_error("Ingredient not found.", 404)
    db.session.delete(ingredient)
    record_audit_event(
        event_type="menu_costing.recipe_ingredient_deleted",
        entity_type="recipe_ingredient",
        entity_id=ingredient.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"recipeId": recipe.id, "inventoryItemId": ingredient.inventory_item_id},
    )
    response_payload = serialize_recipe(recipe)
    return _commit_json(response_payload)


def _save_menu_costing_recipe_composition(recipe_id: int | None):
    """Atomic recipe save: metadata plus the complete ordered ingredient list in one transaction.

    `ingredients` is the full desired list (array order becomes sortOrder). Entries carrying an
    `id` of an existing ingredient of this recipe are updated in place; entries without an id are
    created; existing ingredients missing from the list are deleted. Any validation or constraint
    failure rolls back everything and returns the same error shape as the granular endpoints.
    """
    context = _menu_costing_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, location = context
    creating = recipe_id is None
    recipe = None
    if not creating:
        # Row lock serializes concurrent composition saves on PostgreSQL (no-op on SQLite).
        recipe = Recipe.query.filter_by(id=recipe_id, organization_id=organization.id, location_id=location.id).with_for_update().first()
        if recipe is None:
            return json_error("Recipe not found.", 404)
    payload = _json_body()
    recipe_data = _menu_costing_recipe_payload(payload, recipe)
    raw_ingredients = payload.get("ingredients")
    if raw_ingredients is not None and not isinstance(raw_ingredients, list):
        raise RequestValidationError("Validation failed.", {"ingredients": "Ingredients must be a list."})

    duplicate = Recipe.query.filter(
        Recipe.organization_id == organization.id,
        Recipe.location_id == location.id,
        Recipe.normalized_name == recipe_data["normalized_name"],
    )
    if recipe is not None:
        duplicate = duplicate.filter(Recipe.id != recipe.id)
    if duplicate.first() is not None:
        return json_error("A recipe with that name already exists in this location.", 409)

    # Validate every ingredient before mutating anything.
    parsed: list[dict[str, Any]] = []
    seen_items: set[int] = set()
    seen_ids: set[int] = set()
    for index, raw in enumerate(raw_ingredients or []):
        if not isinstance(raw, dict):
            raise RequestValidationError("Validation failed.", {"ingredients": f"Ingredient {index + 1} is invalid."})
        try:
            item_id = int(raw.get("inventoryItemId"))
        except (TypeError, ValueError):
            raise RequestValidationError("Validation failed.", {"ingredients": f"Ingredient {index + 1}: choose an inventory item."}) from None
        if item_id in seen_items:
            return json_error("That ingredient is already linked to this recipe.", 409)
        seen_items.add(item_id)
        quantity_required = _to_quantity(raw.get("quantityRequired", 0), field="quantityRequired")
        if quantity_required <= 0:
            raise RequestValidationError("Validation failed.", {"ingredients": f"Ingredient {index + 1}: quantity must be greater than zero."})
        existing_id = raw.get("id")
        if existing_id in (None, ""):
            existing_id = None
        else:
            try:
                existing_id = int(existing_id)
            except (TypeError, ValueError):
                raise RequestValidationError("Validation failed.", {"ingredients": f"Ingredient {index + 1}: invalid id."}) from None
        if existing_id is not None:
            if existing_id in seen_ids:
                raise RequestValidationError("Validation failed.", {"ingredients": f"Ingredient {index + 1}: id repeated."})
            seen_ids.add(existing_id)
        parsed.append({"id": existing_id, "inventory_item_id": item_id, "quantity": quantity_required, "unit": raw.get("unit"), "notes": raw.get("notes"), "sort_order": index})

    inventory_items = {
        item.id: item
        for item in InventoryItem.query.filter(
            InventoryItem.organization_id == organization.id,
            InventoryItem.location_id == location.id,
            InventoryItem.id.in_(seen_items or {-1}),
        ).all()
    }
    if len(inventory_items) != len(seen_items):
        return json_error("Inventory item not found.", 404)

    existing_by_id: dict[int, RecipeIngredient] = {}
    if recipe is not None:
        existing_by_id = {row.id: row for row in RecipeIngredient.query.filter_by(recipe_id=recipe.id, organization_id=organization.id).all()}
    requested_ids = {entry["id"] for entry in parsed if entry["id"] is not None}
    if not requested_ids <= set(existing_by_id):
        return json_error("Ingredient not found.", 404)

    try:
        if creating:
            recipe = Recipe(organization_id=organization.id, location_id=location.id, created_by_user_id=current_user.id, updated_by_user_id=current_user.id, **recipe_data)
            db.session.add(recipe)
        else:
            for field, value in recipe_data.items():
                setattr(recipe, field, value)
            recipe.updated_by_user_id = current_user.id

        # Rows omitted from the request are deleted first. Rows re-pointed at a different inventory item are
        # updated in place (stable ids, so a lost-response retry of the same payload still matches). Only rows
        # whose target item is still held by another surviving row (a swap/cycle) cannot be re-pointed without
        # tripping the (recipe, inventory item) unique constraint; those are deleted and recreated.
        entries_by_id = {e["id"]: e for e in parsed if e["id"] is not None}
        keep: dict[int, RecipeIngredient] = {}
        for row_id, row in existing_by_id.items():
            if row_id in entries_by_id:
                keep[row_id] = row
            else:
                db.session.delete(row)
        db.session.flush()
        creators: dict[int, int | None] = {}
        prior_notes: dict[int, str] = {}
        original_item_ids = {row_id: row.inventory_item_id for row_id, row in keep.items()}
        held = {row.inventory_item_id: row_id for row_id, row in keep.items()}
        pending = [rid for rid, row in keep.items() if entries_by_id[rid]["inventory_item_id"] != row.inventory_item_id]
        progressed = True
        while pending and progressed:
            progressed = False
            for rid in list(pending):
                row = keep[rid]
                target = entries_by_id[rid]["inventory_item_id"]
                if target not in held:
                    held.pop(row.inventory_item_id, None)
                    row.inventory_item_id = target
                    held[target] = rid
                    db.session.flush()
                    pending.remove(rid)
                    progressed = True
        # Swap/cycle rows are recreated with their ORIGINAL ids so a lost-response retry of the same payload
        # still resolves every id.
        creators = {rid: keep[rid].created_by_user_id for rid in pending}
        prior_notes = {rid: keep[rid].notes for rid in pending}
        for rid in pending:
            db.session.delete(keep.pop(rid))
        db.session.flush()

        # Explicit-id rows (incl. recreated swap/cycle rows) go first and are flushed before any auto-id insert,
        # so a freed id can never be handed to a new row.
        ordered = [e for e in parsed if e["id"] is not None] + [e for e in parsed if e["id"] is None]
        flushed_explicit = False
        for entry in ordered:
            if entry["id"] is None and not flushed_explicit:
                db.session.flush()
                flushed_explicit = True
            item = inventory_items[entry["inventory_item_id"]]
            unit = str(entry["unit"] if entry["unit"] is not None else (item.stock_unit or "each")).strip() or (item.stock_unit or "each")
            notes = str(entry["notes"]).strip() if entry["notes"] is not None else None
            row = keep.get(entry["id"]) if entry["id"] is not None else None
            if row is None:
                db.session.add(
                    RecipeIngredient(
                        id=entry["id"],
                        organization_id=organization.id,
                        recipe_id=recipe.id,
                        inventory_item_id=item.id,
                        quantity_required=entry["quantity"],
                        unit=unit,
                        notes=(notes if notes is not None else prior_notes.get(entry["id"], "")) or "",
                        sort_order=entry["sort_order"],
                        created_by_user_id=creators.get(entry["id"], current_user.id),
                        updated_by_user_id=current_user.id,
                    )
                )
            else:
                row.quantity_required = entry["quantity"]
                # An unchanged item keeps its unit when omitted; a re-pointed item defaults to its own stock unit.
                if entry["unit"] is not None or original_item_ids.get(entry["id"]) != item.id:
                    row.unit = unit
                if notes is not None:
                    row.notes = notes
                row.sort_order = entry["sort_order"]
                row.updated_by_user_id = current_user.id
        db.session.flush()
        record_audit_event(
            event_type="menu_costing.recipe_created" if creating else "menu_costing.recipe_saved",
            entity_type="recipe",
            entity_id=recipe.id,
            organization_id=organization.id,
            location_id=location.id,
            actor_user_id=current_user.id,
            metadata={"name": recipe.name, "ingredientCount": len(parsed)},
        )
        db.session.refresh(recipe)
        response_payload = serialize_recipe(recipe)
        db.session.commit()
    except IntegrityError:
        db.session.rollback()
        return json_error("This recipe changed elsewhere (duplicate name or ingredient). Reload and try again.", 409)
    return jsonify(response_payload), 201 if creating else 200


@bp.post("/api/pilot/menu-costing/recipes/save")
@login_required
def save_new_menu_costing_recipe():
    return _save_menu_costing_recipe_composition(None)


@bp.post("/api/pilot/menu-costing/recipes/<int:recipe_id>/save")
@login_required
def save_menu_costing_recipe(recipe_id: int):
    return _save_menu_costing_recipe_composition(recipe_id)


@bp.post("/api/pilot/menu-costing/menu-items")
@login_required
def create_menu_costing_menu_item():
    context = _menu_costing_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, location = context
    payload = _json_body()
    item_data = _menu_costing_menu_item_payload(payload)

    recipe = _require_menu_costing_recipe(item_data["recipe_id"], organization.id, location.id) if item_data["recipe_id"] is not None else None
    if item_data["recipe_id"] is not None and recipe is None:
        return json_error("Recipe not found.", 404)

    existing = MenuItem.query.filter_by(
        organization_id=organization.id,
        location_id=location.id,
        normalized_name=item_data["normalized_name"],
    ).first()
    if existing is not None:
        return json_error("A menu item with that name already exists in this location.", 409)

    menu_item = MenuItem(
        organization_id=organization.id,
        location_id=location.id,
        created_by_user_id=current_user.id,
        updated_by_user_id=current_user.id,
        **item_data,
    )
    db.session.add(menu_item)
    db.session.flush()
    record_audit_event(
        event_type="menu_costing.menu_item_created",
        entity_type="menu_item",
        entity_id=menu_item.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"name": menu_item.name, "recipeId": menu_item.recipe_id},
    )
    response_payload = serialize_menu_item(menu_item)
    return _commit_json(response_payload, 201)


@bp.patch("/api/pilot/menu-costing/menu-items/<int:menu_item_id>")
@login_required
def update_menu_costing_menu_item(menu_item_id: int):
    context = _menu_costing_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, location = context
    menu_item = _require_menu_costing_menu_item(menu_item_id, organization.id, location.id)
    if menu_item is None:
        return json_error("Menu item not found.", 404)

    payload = _json_body()
    item_data = _menu_costing_menu_item_payload(payload, menu_item)
    recipe = _require_menu_costing_recipe(item_data["recipe_id"], organization.id, location.id) if item_data["recipe_id"] is not None else None
    if item_data["recipe_id"] is not None and recipe is None:
        return json_error("Recipe not found.", 404)

    if item_data["normalized_name"] != menu_item.normalized_name:
        existing = MenuItem.query.filter(
            MenuItem.organization_id == organization.id,
            MenuItem.location_id == location.id,
            MenuItem.normalized_name == item_data["normalized_name"],
            MenuItem.id != menu_item.id,
        ).first()
        if existing is not None:
            return json_error("A menu item with that name already exists in this location.", 409)

    for field, value in item_data.items():
        setattr(menu_item, field, value)
    menu_item.recipe_id = recipe.id if recipe is not None else None
    menu_item.updated_by_user_id = current_user.id
    record_audit_event(
        event_type="menu_costing.menu_item_updated",
        entity_type="menu_item",
        entity_id=menu_item.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"name": menu_item.name, "recipeId": menu_item.recipe_id},
    )
    response_payload = serialize_menu_item(menu_item)
    return _commit_json(response_payload)


@bp.delete("/api/pilot/menu-costing/menu-items/<int:menu_item_id>")
@login_required
def delete_menu_costing_menu_item(menu_item_id: int):
    context = _menu_costing_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    organization, location = context
    menu_item = _require_menu_costing_menu_item(menu_item_id, organization.id, location.id)
    if menu_item is None:
        return json_error("Menu item not found.", 404)
    db.session.delete(menu_item)
    record_audit_event(
        event_type="menu_costing.menu_item_deleted",
        entity_type="menu_item",
        entity_id=menu_item.id,
        organization_id=organization.id,
        location_id=location.id,
        actor_user_id=current_user.id,
        metadata={"name": menu_item.name, "recipeId": menu_item.recipe_id},
    )
    db.session.commit()
    return jsonify({"ok": True}), 200


@bp.get("/api/pilot/audit-events")
@login_required
def list_audit_events():
    context = _require_context()
    if context is None:
        return json_error("No pilot organization is available for the current account.", 404)
    organization, membership, _, _ = context
    permission_error = _require_role(membership, "audit.view")
    if permission_error is not None:
        return permission_error
    events = (
        AuditEvent.query.filter_by(organization_id=organization.id)
        .order_by(AuditEvent.created_at.desc(), AuditEvent.id.desc())
        .limit(100)
        .all()
    )
    return jsonify({"events": [serialize_audit_event(event) for event in events]}), 200



def _csv_response(text: str, filename: str, row_count: int, **headers: str):
    response = Response(text, mimetype="text/csv")
    response.headers["Content-Disposition"] = f'attachment; filename="{filename}"'
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Export-Row-Count"] = str(row_count)
    for key, value in headers.items():
        response.headers[key] = value
    return response


def _purchases_export(history: bool):
    context = _require_context()
    if context is None:
        return json_error("No pilot location is available for the current account.", 404)
    _, membership, _, location = context
    permission_error = _require_role(membership, "operational.read")
    if permission_error is not None:
        return permission_error
    try:
        start, end = exports_service.parse_date_range(request.args.get("from"), request.args.get("to"))
    except exports_service.ExportRequestError as exc:
        return json_error(str(exc), 400)
    text, count = exports_service.build_purchases_csv(location.id, start, end, history=history)
    kind = "purchase-history" if history else "purchases-bookkeeping"
    return _csv_response(text, f"{kind}-{start.isoformat()}-{end.isoformat()}.csv", count)


@bp.get("/api/pilot/exports/purchases-bookkeeping")
@login_required
def export_purchases_bookkeeping():
    """Received (financially valid) invoices only; voided originals and drafts are excluded (owner decision 2026-11-27)."""
    return _purchases_export(history=False)


@bp.get("/api/pilot/exports/purchase-history")
@login_required
def export_purchase_history():
    """Every invoice status with the void/correction trail."""
    return _purchases_export(history=True)


@bp.get("/api/pilot/audit-events/export")
@login_required
def export_audit_events():
    """Complete, paginated audit export for an explicit date range (``format=json`` default, or ``csv``)."""
    context = _require_context()
    if context is None:
        return json_error("No pilot organization is available for the current account.", 404)
    organization, membership, _, location = context
    permission_error = _require_role(membership, "audit.view")
    if permission_error is not None:
        return permission_error
    try:
        start, end = exports_service.parse_date_range(request.args.get("from"), request.args.get("to"))
        limit = int(request.args.get("limit", exports_service.AUDIT_DEFAULT_PAGE))
        cursor_raw = request.args.get("cursor")
        cursor = int(cursor_raw) if cursor_raw not in (None, "") else None
    except exports_service.ExportRequestError as exc:
        return json_error(str(exc), 400)
    except ValueError:
        return json_error("'limit' and 'cursor' must be integers.", 400)
    if not 1 <= limit <= exports_service.AUDIT_MAX_PAGE:
        return json_error(f"'limit' must be between 1 and {exports_service.AUDIT_MAX_PAGE}.", 400)
    export_format = request.args.get("format", "json")
    if export_format not in {"json", "csv"}:
        return json_error("'format' must be json or csv.", 400)
    page = exports_service.audit_page(organization.id, location.timezone, start, end, cursor=cursor, limit=limit)
    if export_format == "csv":
        return _csv_response(
            exports_service.audit_csv(page["events"]), f"audit-events-{start.isoformat()}-{end.isoformat()}.csv", page["count"],
            **{"X-Export-Complete": "true" if page["complete"] else "false", "X-Next-Cursor": "" if page["nextCursor"] is None else str(page["nextCursor"])},
        )
    return jsonify(page), 200
