from __future__ import annotations

import json
import hashlib
import secrets
import re
import os
import logging
import threading
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from typing import Any
from urllib.parse import urlencode
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from flask import Blueprint, current_app, jsonify, redirect, request, session
from flask_login import current_user, login_required
from sqlalchemy import text
from sqlalchemy.orm import joinedload, selectinload

from .access import support_access_is_active_for_current_user
from .audit import record_audit_event
from .extensions import csrf, db
from .models import (
    InventoryItem,
    InventoryMovement,
    Organization,
    OrganizationMembership,
    MenuItem,
    Recipe,
    RecipeIngredient,
    RestaurantLocation,
    SquareCatalogMapping,
    SquareCatalogObject,
    SquareConnection,
    SquareDailySalesSummary,
    SquareLocation,
    SquareLocationMapping,
    SquareOrder,
    SquareOrderLine,
    SquareOrderLineInventoryConsumption,
    SquareSyncCursor,
    SquareSyncJob,
    SquareWebhookEvent,
    StockCountSession,
)
from .pos import POS_SALE_SOURCE_TYPES, PosProvider, eligible_sale_quantity, ensure_inventory_source, recipe_ingredient_quantity
from .pos_provider import lock_location_for_provider_change, other_active_provider, provider_conflict_message
from .access import organization_has_enabled_module
from .square import decrypt_square_secret, encrypt_square_secret, square_enabled, square_environment, verify_square_webhook_signature
from .tenant_context import apply_org_tenant_context, apply_request_tenant_context
from .utils import decimal_to_float, get_platform_role, isoformat, json_error, serialize_location, serialize_organization

bp = Blueprint("square_integration", __name__)

SQUARE_API_VERSION = "2026-07-15"
SQUARE_OAUTH_STATE_KEY = "square_oauth_context"
SQUARE_OAUTH_STATE_TTL_SECONDS = 600
SQUARE_SCOPES = ["MERCHANT_PROFILE_READ", "ITEMS_READ", "ORDERS_READ", "CASH_DRAWER_READ", "PAYMENTS_READ"]
SQUARE_ORDER_FRESHNESS_SECONDS = 300
QTY = Decimal("0.0001")
logger = logging.getLogger(__name__)
_order_refresh_locks: dict[int, threading.Lock] = {}
_order_refresh_locks_guard = threading.Lock()


class SquareRequestError(RuntimeError):
    """Safe, structured Square failure without provider payloads or secrets."""

    def __init__(self, message: str, *, status_code: int | None = None, error_types: tuple[str, ...] = (), request_id: str | None = None):
        super().__init__(message)
        self.status_code = status_code
        self.error_types = error_types
        self.request_id = request_id


def _square_error_metadata(body: str, *, status_code: int | None, headers: Any = None) -> tuple[tuple[str, ...], str | None]:
    error_types: list[str] = []
    request_id = None
    try:
        payload = json.loads(body or "{}")
        if isinstance(payload, dict):
            # Square's OAuth endpoint returns a different envelope from the
            # regular API: {"type": "service.not_authorized", ...}. Keep
            # provider messages out of logs, but normalize the stable type so
            # the existing safe classification and redirect code can handle it.
            oauth_type = str(payload.get("type") or "").strip()
            if oauth_type:
                normalized_type = oauth_type.upper().replace(".", "_")
                if normalized_type not in error_types:
                    error_types.append(normalized_type[:80])
            candidate = str(payload.get("request_id") or "").strip()
            if candidate:
                request_id = candidate[:120]
        for error in payload.get("errors", []) if isinstance(payload, dict) else []:
            if not isinstance(error, dict):
                continue
            for key in ("category", "code"):
                value = str(error.get(key) or "").strip()
                if value and value not in error_types:
                    error_types.append(value[:80])
            candidate = str(error.get("request_id") or "").strip()
            if candidate:
                request_id = candidate[:120]
    except (TypeError, ValueError, json.JSONDecodeError):
        pass
    if headers is not None:
        request_id = request_id or headers.get("x-request-id") or headers.get("Square-Request-Id")
    return tuple(error_types), (str(request_id)[:120] if request_id else None)


def _square_app_fingerprint() -> str:
    app_id = str(current_app.config.get("SQUARE_APPLICATION_ID") or "")
    return hashlib.sha256(app_id.encode("utf-8")).hexdigest()[:12] if app_id else "missing"


def _log_square_event(*, stage: str, organization_id: int | None = None, connection_id: int | None = None, status_code: int | None = None, error_types: tuple[str, ...] = (), request_id: str | None = None) -> None:
    logger.info(
        "square.oauth stage=%s environment=%s host=%s app_fingerprint=%s app_suffix=%s redirect_uri=%s scopes=%s http_status=%s error_types=%s request_id=%s organization_id=%s connection_id=%s",
        stage,
        square_environment(),
        _square_base_url().split("//", 1)[-1],
        _square_app_fingerprint(),
        str(current_app.config.get("SQUARE_APPLICATION_ID") or "")[-4:] or "missing",
        str(current_app.config.get("SQUARE_REDIRECT_URI") or ""),
        ",".join(SQUARE_SCOPES),
        status_code,
        ",".join(error_types),
        request_id,
        organization_id,
        connection_id,
    )


def _safe_square_error_code(exc: Exception, fallback: str) -> str:
    if isinstance(exc, SquareRequestError):
        if "SERVICE_NOT_AUTHORIZED" in exc.error_types:
            return "square_service_not_authorized"
        if exc.status_code == 401:
            return "square_unauthorized"
        if exc.status_code and exc.status_code >= 500:
            return "square_unavailable"
    return fallback


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _square_base_url() -> str:
    return "https://connect.squareupsandbox.com" if square_environment() == "sandbox" else "https://connect.squareup.com"


def _square_api_base() -> str:
    return _square_base_url()


def _frontend_origin() -> str:
    return str(current_app.config.get("FLOWTALLY_FRONTEND_ORIGIN") or "").strip().rstrip("/")


def _oauth_failure_redirect(organization_id: int | None, error_code: str) -> Any:
    """Return a frontend redirect carrying only a stable, non-secret error code."""
    query = {"error": error_code}
    if organization_id:
        query["organizationId"] = str(organization_id)
    return redirect(f"{_frontend_origin()}/app/square?{urlencode(query)}", code=302)


def _platform_role() -> str | None:
    role = get_platform_role(current_user.id) if current_user.is_authenticated else None
    return role.role if role else None


def _can_manage_org(organization: Organization) -> bool:
    if not current_user.is_authenticated:
        return False
    if _platform_role() == "setup_admin":
        return True
    if organization.lifecycle_status != "ACTIVE" or organization.setup_status != "COMPLETE" or organization.subscription_status != "ACTIVE":
        return False
    return OrganizationMembership.query.filter_by(user_id=current_user.id, organization_id=organization.id, role="owner").first() is not None


def _require_org_access(organization: Organization | None):
    if organization is None:
        return json_error("Organization not found.", 404)
    if not _can_manage_org(organization):
        return json_error("Square access is restricted to the organization owner or platform setup staff.", 403)
    apply_org_tenant_context(organization, access_scope="setup" if _platform_role() == "setup_admin" else None)
    return None


def _organization_from_request() -> Organization | None:
    payload = request.get_json(silent=True) or {}
    raw_org_id = request.args.get("organizationId") or payload.get("organizationId")
    if raw_org_id in {None, ""}:
        return None
    try:
        return Organization.query.filter_by(id=int(raw_org_id)).first()
    except (TypeError, ValueError):
        return None


def _serialize_location_mapping(mapping: SquareLocationMapping) -> dict[str, Any]:
    return {
        "id": mapping.id,
        "squareLocationId": mapping.square_location_id,
        "restaurantLocationId": mapping.restaurant_location_id,
        "restaurantLocation": serialize_location(mapping.restaurant_location) if mapping.restaurant_location else None,
        "mappedByUserId": mapping.mapped_by_user_id,
        "mappedAt": isoformat(mapping.mapped_at),
        "createdAt": isoformat(mapping.created_at),
        "updatedAt": isoformat(mapping.updated_at),
    }


def _serialize_catalog_mapping(mapping: SquareCatalogMapping) -> dict[str, Any]:
    return {
        "id": mapping.id,
        "squareCatalogObjectId": mapping.square_catalog_object_id,
        "mappingType": mapping.mapping_type,
        "flowtallyEntityType": mapping.flowtally_entity_type,
        "flowtallyEntityId": mapping.flowtally_entity_id,
        "status": mapping.status,
        "mappedByUserId": mapping.mapped_by_user_id,
        "createdAt": isoformat(mapping.created_at),
        "updatedAt": isoformat(mapping.updated_at),
    }


def _serialize_catalog_object(obj: SquareCatalogObject, mappings: list[SquareCatalogMapping] | None = None) -> dict[str, Any]:
    if mappings is None:
        mappings = SquareCatalogMapping.query.filter_by(square_catalog_object_id=obj.id).order_by(SquareCatalogMapping.id.asc()).all()
    return {
        "id": obj.id,
        "squareConnectionId": obj.square_connection_id,
        "squareObjectId": obj.square_object_id,
        "objectType": obj.object_type,
        "version": obj.version,
        "isDeleted": bool(obj.is_deleted),
        "rawPayload": dict(obj.raw_payload_json or {}),
        "mappings": [_serialize_catalog_mapping(mapping) for mapping in mappings],
        "createdAt": isoformat(obj.created_at),
        "updatedAt": isoformat(obj.updated_at),
    }


def _normalize_key(value: str | None) -> str:
    return " ".join(str(value or "").strip().lower().split())


def _menu_normalized_name(value: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9]+", " ", value.strip().lower())).strip()


def _catalog_object_name(obj: SquareCatalogObject, parents: dict[str, SquareCatalogObject] | None = None) -> str:
    payload = obj.raw_payload_json or {}
    if not isinstance(payload, dict):
        payload = {}
    variation_data = payload.get("item_variation_data") or payload.get("itemVariationData") or {}
    item_data = payload.get("item_data") or payload.get("itemData") or {}
    variation_name = str(variation_data.get("name") or "").strip()
    parent_name = _catalog_object_parent_name(obj, parents)
    if obj.object_type.upper() == "ITEM_VARIATION" and parent_name:
        return f"{parent_name} · {variation_name}" if variation_name else parent_name
    for candidate in (variation_name, item_data.get("name"), payload.get("name"), payload.get("display_name")):
        if candidate:
            return str(candidate)
    if obj.object_type.upper() == "ITEM_VARIATION":
        item_id = str(variation_data.get("item_id") or variation_data.get("itemId") or "").strip()
        if item_id:
            return f"{obj.square_object_id} · {item_id}"
    return obj.square_object_id


def _catalog_object_parent_name(obj: SquareCatalogObject, parents: dict[str, SquareCatalogObject] | None = None) -> str:
    payload = obj.raw_payload_json or {}
    if not isinstance(payload, dict):
        payload = {}
    variation_data = payload.get("item_variation_data") or payload.get("itemVariationData") or {}
    item_data = payload.get("item_data") or payload.get("itemData") or {}
    if obj.object_type.upper() == "ITEM_VARIATION":
        parent_id = str(variation_data.get("item_id") or variation_data.get("itemId") or "").strip()
        if parent_id:
            parent = parents.get(parent_id) if parents is not None else SquareCatalogObject.query.filter_by(
                square_connection_id=obj.square_connection_id,
                square_object_id=parent_id,
                object_type="ITEM",
            ).first()
            parent_payload = (parent.raw_payload_json or {}) if parent else {}
            parent_data = parent_payload.get("item_data") or parent_payload.get("itemData") or {}
            if parent_data.get("name"):
                return str(parent_data["name"])
    for candidate in (
        item_data.get("name"),
        variation_data.get("item_name"),
        variation_data.get("itemName"),
    ):
        if candidate:
            return str(candidate)
    return ""


def _serialize_menu_item_summary(menu_item: MenuItem) -> dict[str, Any]:
    return {
        "id": menu_item.id,
        "organizationId": menu_item.organization_id,
        "locationId": menu_item.location_id,
        "recipeId": menu_item.recipe_id,
        "name": menu_item.name,
        "normalizedName": menu_item.normalized_name,
        "category": menu_item.category,
        "sellingPrice": float(menu_item.selling_price or 0),
        "active": bool(menu_item.active),
        "notes": menu_item.notes,
        "createdAt": isoformat(menu_item.created_at),
        "updatedAt": isoformat(menu_item.updated_at),
    }


def _serialize_catalog_mapping_detail(mapping: SquareCatalogMapping, parents: dict[str, SquareCatalogObject] | None = None) -> dict[str, Any]:
    catalog_object = mapping.square_catalog_object
    return {
        "id": mapping.id,
        "squareCatalogObjectId": mapping.square_catalog_object_id,
        "squareObjectId": catalog_object.square_object_id if catalog_object else "",
        "squareObjectType": catalog_object.object_type if catalog_object else "",
        "squareObjectName": _catalog_object_name(catalog_object, parents) if catalog_object else "",
        "squareItemName": _catalog_object_parent_name(catalog_object, parents) if catalog_object else "",
        "mappingType": mapping.mapping_type,
        "flowtallyEntityType": mapping.flowtally_entity_type,
        "flowtallyEntityId": mapping.flowtally_entity_id,
        "status": mapping.status,
        "mappedByUserId": mapping.mapped_by_user_id,
        "createdAt": isoformat(mapping.created_at),
        "updatedAt": isoformat(mapping.updated_at),
    }


def _suggest_menu_item_id(menu_items: list[MenuItem], object_name: str, parent_name: str = "") -> int | None:
    normalized_candidates = {
        menu_item.id: {_normalize_key(menu_item.name), _normalize_key(menu_item.category)}
        for menu_item in menu_items
    }
    normalized_object_name = _normalize_key(object_name)
    normalized_parent_name = _normalize_key(parent_name)
    for menu_item in menu_items:
        names = normalized_candidates[menu_item.id]
        if normalized_object_name and normalized_object_name in names:
            return menu_item.id
        if normalized_parent_name and normalized_parent_name in names:
            return menu_item.id
    for menu_item in menu_items:
        normalized_menu_name = _normalize_key(menu_item.name)
        if normalized_object_name and (normalized_object_name in normalized_menu_name or normalized_menu_name in normalized_object_name):
            return menu_item.id
        if normalized_parent_name and (normalized_parent_name in normalized_menu_name or normalized_menu_name in normalized_parent_name):
            return menu_item.id
    return None


def _latest_count_snapshot(organization_id: int, location_id: int, inventory_item_id: int, boundary: datetime, *, sessions: dict[datetime, StockCountSession | None] | None = None) -> dict[str, Any] | None:
    session_record = sessions.get(boundary) if sessions is not None else (
        StockCountSession.query.filter(
            StockCountSession.organization_id == organization_id,
            StockCountSession.location_id == location_id,
            StockCountSession.status == "Completed",
            StockCountSession.completed_at.is_not(None),
            StockCountSession.completed_at <= boundary,
        )
        .order_by(StockCountSession.completed_at.desc(), StockCountSession.id.desc())
        .first()
    )
    if session_record is None:
        return None
    line = next((entry for entry in session_record.lines if entry.inventory_item_id == inventory_item_id), None)
    if line is None:
        return None
    quantity = line.resulting_quantity if line.resulting_quantity is not None else line.counted_quantity
    if quantity is None:
        return None
    return {
        "sessionId": session_record.id,
        "completedAt": isoformat(session_record.completed_at),
        "quantity": float(quantity),
    }


def _inventory_usage_basis(organization_id: int, location_id: int, inventory_item_id: int, start_at: datetime, end_at: datetime, *, sessions: dict[datetime, StockCountSession | None] | None = None, movement_totals: dict[int, Decimal] | None = None) -> dict[str, Any]:
    opening = _latest_count_snapshot(organization_id, location_id, inventory_item_id, start_at, sessions=sessions)
    closing = _latest_count_snapshot(organization_id, location_id, inventory_item_id, end_at, sessions=sessions)
    warnings: list[str] = []
    if opening is None:
        warnings.append("No completed stock count exists before the start of the period.")
    if closing is None:
        warnings.append("A later completed stock count is required to calculate physical usage.")
    if opening is not None and closing is not None:
        opening_completed_at = datetime.fromisoformat(opening["completedAt"].replace("Z", "+00:00"))
        closing_completed_at = datetime.fromisoformat(closing["completedAt"].replace("Z", "+00:00"))
        if opening["sessionId"] == closing["sessionId"] or closing_completed_at <= opening_completed_at:
            closing = None
            warnings.append("A later completed stock count is required to calculate physical usage.")
    if closing is None:
        warnings = list(dict.fromkeys(warnings))
    if opening is None or closing is None:
        return {
            "available": False,
            "warnings": warnings,
            "openingQuantity": None,
            "openingCountSessionId": None,
            "openingCountCompletedAt": None,
            "closingQuantity": None,
            "closingCountSessionId": None,
            "closingCountCompletedAt": None,
            "movementNet": None,
            "actualUsage": None,
        }

    movement_query = InventoryMovement.query.filter(
        InventoryMovement.organization_id == organization_id,
        InventoryMovement.location_id == location_id,
        InventoryMovement.inventory_item_id == inventory_item_id,
        InventoryMovement.created_at > datetime.fromisoformat(opening["completedAt"].replace("Z", "+00:00")),
        InventoryMovement.created_at <= datetime.fromisoformat(closing["completedAt"].replace("Z", "+00:00")),
    ).filter(InventoryMovement.source_type.notin_({"stock count reconciliation"} | POS_SALE_SOURCE_TYPES))
    movement_net = (Decimal(str(movement_totals.get(inventory_item_id) or 0)) if movement_totals is not None else sum((Decimal(str(movement.quantity_delta or 0)) for movement in movement_query.all()), start=Decimal("0"))).quantize(QTY)
    opening_quantity = Decimal(str(opening["quantity"])).quantize(QTY)
    closing_quantity = Decimal(str(closing["quantity"])).quantize(QTY)
    actual_usage = (opening_quantity + movement_net - closing_quantity).quantize(QTY)
    return {
        "available": True,
        "warnings": warnings,
        "openingQuantity": float(opening_quantity),
        "openingCountSessionId": opening["sessionId"],
        "openingCountCompletedAt": opening["completedAt"],
        "closingQuantity": float(closing_quantity),
        "closingCountSessionId": closing["sessionId"],
        "closingCountCompletedAt": closing["completedAt"],
        "movementNet": float(movement_net),
        "actualUsage": float(actual_usage),
    }


def _menu_items_for_usage(organization_id: int, location_id: int | None) -> list[MenuItem]:
    query = MenuItem.query.filter_by(organization_id=organization_id)
    if location_id is not None:
        query = query.filter(MenuItem.location_id == location_id)
    return query.order_by(MenuItem.name.asc(), MenuItem.id.asc()).all()


def _usage_basis_inputs(organization_id: int, location_id: int, start_at: datetime, end_at: datetime):
    # Preserve the original latest-session semantics, including missing lines:
    # never fall back to an older session just because an ingredient was absent.
    sessions = {}
    for boundary in {start_at, end_at}:
        sessions[boundary] = StockCountSession.query.options(selectinload(StockCountSession.lines)).filter(
            StockCountSession.organization_id == organization_id,
            StockCountSession.location_id == location_id,
            StockCountSession.status == "Completed",
            StockCountSession.completed_at.is_not(None),
            StockCountSession.completed_at <= boundary,
        ).order_by(StockCountSession.completed_at.desc(), StockCountSession.id.desc()).first()
    opening, closing = sessions[start_at], sessions[end_at]
    movements = {}
    if opening is not None and closing is not None:
        movements = dict(db.session.query(InventoryMovement.inventory_item_id, db.func.sum(InventoryMovement.quantity_delta)).filter(
            InventoryMovement.organization_id == organization_id,
            InventoryMovement.location_id == location_id,
            InventoryMovement.created_at > opening.completed_at,
            InventoryMovement.created_at <= closing.completed_at,
            InventoryMovement.source_type.notin_({"stock count reconciliation"} | POS_SALE_SOURCE_TYPES),
        ).group_by(InventoryMovement.inventory_item_id).all())
    return sessions, movements


def _catalog_parents(connection_id: int, objects) -> dict[str, SquareCatalogObject]:
    parent_ids = set()
    for obj in objects:
        payload = obj.raw_payload_json if isinstance(obj.raw_payload_json, dict) else {}
        variation = payload.get("item_variation_data") or payload.get("itemVariationData") or {}
        parent_id = str(variation.get("item_id") or variation.get("itemId") or "").strip()
        if parent_id:
            parent_ids.add(parent_id)
    if not parent_ids:
        return {}
    return {obj.square_object_id: obj for obj in SquareCatalogObject.query.filter(
        SquareCatalogObject.square_connection_id == connection_id,
        SquareCatalogObject.object_type == "ITEM",
        SquareCatalogObject.square_object_id.in_(parent_ids),
    ).all()}


def _square_mapping_summary(organization: Organization, connection: SquareConnection, *, location_id: int | None = None) -> dict[str, Any]:
    catalog_objects = (
        SquareCatalogObject.query.filter_by(square_connection_id=connection.id, object_type="ITEM_VARIATION", is_deleted=False)
        .order_by(SquareCatalogObject.updated_at.desc(), SquareCatalogObject.id.desc())
        .all()
    )
    menu_items = _menu_items_for_usage(organization.id, location_id)
    parents = _catalog_parents(connection.id, catalog_objects)
    latest_mappings: dict[int, SquareCatalogMapping] = {}
    for mapping in SquareCatalogMapping.query.join(SquareCatalogObject).filter(
        SquareCatalogObject.square_connection_id == connection.id,
        SquareCatalogObject.object_type == "ITEM_VARIATION",
        SquareCatalogObject.is_deleted.is_(False),
        SquareCatalogMapping.mapping_type == "menu_item",
    ).order_by(SquareCatalogMapping.updated_at.desc(), SquareCatalogMapping.id.desc()).all():
        latest_mappings.setdefault(mapping.square_catalog_object_id, mapping)
    sold_by_variation = dict(db.session.query(
        SquareOrderLine.square_item_variation_id, db.func.sum(SquareOrderLine.quantity),
    ).join(SquareOrder, SquareOrderLine.square_order_id == SquareOrder.id).filter(
        SquareOrder.square_connection_id == connection.id,
    ).group_by(SquareOrderLine.square_item_variation_id).all())
    mappings: list[dict[str, Any]] = []
    unmapped_variations: list[dict[str, Any]] = []
    active_mapping_count = 0
    for catalog_object in catalog_objects:
        mapping = latest_mappings.get(catalog_object.id)
        mapping_detail = _serialize_catalog_mapping_detail(mapping, parents) if mapping else None
        object_name = _catalog_object_name(catalog_object, parents)
        parent_name = _catalog_object_parent_name(catalog_object, parents)
        sold_units = sold_by_variation.get(catalog_object.square_object_id) or 0
        suggested_menu_item_id = _suggest_menu_item_id(menu_items, object_name, parent_name)
        row = {
            "id": catalog_object.id,
            "squareCatalogObjectId": catalog_object.id,
            "squareObjectId": catalog_object.square_object_id,
            "squareObjectType": catalog_object.object_type,
            "squareObjectName": object_name,
            "squareItemName": parent_name,
            "isDeleted": bool(catalog_object.is_deleted),
            "soldUnits": float(sold_units or 0),
            "suggestedMenuItemId": suggested_menu_item_id,
            "suggestedMenuItemName": next((menu_item.name for menu_item in menu_items if menu_item.id == suggested_menu_item_id), ""),
            "mapping": mapping_detail,
        }
        mappings.append(row)
        if mapping is None or mapping.status == "unmapped" or not mapping.flowtally_entity_id:
            unmapped_variations.append(row)
        else:
            active_mapping_count += 1

    return {
        "menuItems": [_serialize_menu_item_summary(menu_item) for menu_item in menu_items],
        "mappings": mappings,
        "unmappedVariations": unmapped_variations,
        "mappingCoverage": {
            "mappedVariationCount": active_mapping_count,
            "totalVariationCount": len(catalog_objects),
            "mappedPercent": round((active_mapping_count / len(catalog_objects) * 100) if catalog_objects else 0, 1),
        },
    }


def _catalog_variation_price(obj: SquareCatalogObject) -> Decimal:
    payload = obj.raw_payload_json if isinstance(obj.raw_payload_json, dict) else {}
    variation = payload.get("item_variation_data") or payload.get("itemVariationData") or {}
    money = variation.get("price_money") or variation.get("priceMoney") or {}
    try:
        return (Decimal(str(money.get("amount") or 0)) / Decimal("100")).quantize(Decimal("0.01"))
    except (InvalidOperation, TypeError, ValueError):
        return Decimal("0")


def _catalog_variation_category(obj: SquareCatalogObject) -> str:
    payload = obj.raw_payload_json if isinstance(obj.raw_payload_json, dict) else {}
    variation = payload.get("item_variation_data") or payload.get("itemVariationData") or {}
    parent_id = str(variation.get("item_id") or variation.get("itemId") or "").strip()
    parent = SquareCatalogObject.query.filter_by(square_connection_id=obj.square_connection_id, square_object_id=parent_id, object_type="ITEM").first() if parent_id else None
    parent_payload = parent.raw_payload_json if parent and isinstance(parent.raw_payload_json, dict) else {}
    item_data = parent_payload.get("item_data") or parent_payload.get("itemData") or {}
    category_id = str(item_data.get("category_id") or item_data.get("categoryId") or "").strip()
    category = SquareCatalogObject.query.filter_by(square_connection_id=obj.square_connection_id, square_object_id=category_id, object_type="CATEGORY").first() if category_id else None
    category_payload = category.raw_payload_json if category and isinstance(category.raw_payload_json, dict) else {}
    category_data = category_payload.get("category_data") or category_payload.get("categoryData") or {}
    return str(category_data.get("name") or "Other").strip() or "Other"


def _square_menu_import_rows(organization: Organization, connection: SquareConnection, location: RestaurantLocation) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    variations = SquareCatalogObject.query.filter_by(square_connection_id=connection.id, object_type="ITEM_VARIATION").order_by(SquareCatalogObject.id.asc()).all()
    for catalog_object in variations:
        mapping = SquareCatalogMapping.query.filter_by(square_catalog_object_id=catalog_object.id, mapping_type="menu_item").first()
        menu_item = None
        if mapping and mapping.flowtally_entity_id:
            try:
                menu_item = MenuItem.query.filter_by(id=int(mapping.flowtally_entity_id), organization_id=organization.id, location_id=location.id).first()
            except (TypeError, ValueError):
                menu_item = None
        name = _catalog_object_name(catalog_object)
        if catalog_object.is_deleted:
            state = "inactive"
        elif menu_item is not None:
            state = "mapped" if menu_item.recipe_id else "recipe_needed"
        elif mapping and mapping.flowtally_entity_id:
            state = "conflict"
        elif MenuItem.query.filter_by(organization_id=organization.id, location_id=location.id, normalized_name=_menu_normalized_name(name)).first() is not None:
            state = "conflict"
        else:
            state = "new"
        rows.append({
            "squareCatalogObjectId": catalog_object.id,
            "squareObjectId": catalog_object.square_object_id,
            "name": name,
            "parentName": _catalog_object_parent_name(catalog_object),
            "category": _catalog_variation_category(catalog_object),
            "sellingPrice": decimal_to_float(_catalog_variation_price(catalog_object)) or 0,
            "state": state,
            "menuItemId": menu_item.id if menu_item else None,
            "isDeleted": bool(catalog_object.is_deleted),
        })
    return rows


def _square_menu_import_summary(rows: list[dict[str, Any]]) -> dict[str, int]:
    return {key: sum(1 for row in rows if row["state"] == key) for key in ("new", "mapped", "recipe_needed", "inactive", "conflict")}


def _refresh_imported_menu_item(mapping: SquareCatalogMapping, catalog_object: SquareCatalogObject) -> None:
    """Refresh only auto-imported display metadata; never overwrite user mappings or recipes."""
    if mapping.status != "imported_recipe_needed" or not mapping.flowtally_entity_id:
        return
    try:
        menu_item = MenuItem.query.filter_by(id=int(mapping.flowtally_entity_id)).first()
    except (TypeError, ValueError):
        return
    if menu_item is None:
        mapping.status = "conflict"
        return
    menu_item.name = _catalog_object_name(catalog_object)
    menu_item.normalized_name = _menu_normalized_name(menu_item.name)
    menu_item.category = _catalog_variation_category(catalog_object)
    menu_item.selling_price = _catalog_variation_price(catalog_object)
    menu_item.active = not bool(catalog_object.is_deleted)


def _build_square_usage_report(
    organization: Organization,
    connection: SquareConnection,
    *,
    location: RestaurantLocation | None,
    start_at: datetime,
    end_at: datetime,
    exclusive_end: bool = False,
    diagnostics: dict[str, Any] | None = None,
) -> dict[str, Any]:
    current_location_ids = set(_current_square_location_ids(connection))
    square_location_ids = [
        square_location.square_location_id
        for square_location, _location_mapping in db.session.query(SquareLocation, SquareLocationMapping)
        .join(SquareLocationMapping, SquareLocationMapping.square_location_id == SquareLocation.id)
        .filter(
            SquareLocation.square_connection_id == connection.id,
            SquareLocationMapping.restaurant_location_id == location.id,
        )
        .all()
        if square_location.square_location_id in current_location_ids
    ] if location is not None else []
    if location is None:
        square_location_ids = list(current_location_ids)
    if not square_location_ids:
        square_location_ids = [""]

    relevant_orders = (
        SquareOrder.query.filter(
            SquareOrder.square_connection_id == connection.id,
            SquareOrder.ordered_at.is_not(None),
            SquareOrder.ordered_at >= start_at,
            (SquareOrder.ordered_at < end_at) if exclusive_end else (SquareOrder.ordered_at <= end_at),
        )
        .filter(SquareOrder.square_location_id.in_(square_location_ids))
        .options(selectinload(SquareOrder.lines))
        .order_by(SquareOrder.ordered_at.asc(), SquareOrder.id.asc())
        .all()
    )

    catalog_objects = {
        obj.square_object_id: obj
        for obj in SquareCatalogObject.query.filter_by(square_connection_id=connection.id, object_type="ITEM_VARIATION", is_deleted=False).all()
    }
    active_mappings = {
        mapping.square_catalog_object_id: mapping
        for mapping in SquareCatalogMapping.query.join(SquareCatalogObject, SquareCatalogMapping.square_catalog_object_id == SquareCatalogObject.id).filter(
            SquareCatalogObject.square_connection_id == connection.id,
            SquareCatalogObject.is_deleted.is_(False),
            SquareCatalogMapping.mapping_type == "menu_item",
            SquareCatalogMapping.status != "unmapped",
        ).all()
    }

    menu_ids = set()
    for mapping in active_mappings.values():
        try:
            menu_ids.add(int(mapping.flowtally_entity_id))
        except (TypeError, ValueError):
            pass  # The canonical resolver still returns the original warning.
    menu_items = {item.id: item for item in MenuItem.query.filter(
        MenuItem.organization_id == organization.id, MenuItem.id.in_(menu_ids),
    ).options(joinedload(MenuItem.recipe).selectinload(Recipe.ingredients).joinedload(RecipeIngredient.inventory_item)).all()} if menu_ids else {}
    parents = _catalog_parents(connection.id, catalog_objects.values())

    total_sold_units = Decimal("0")
    mapped_sold_units = Decimal("0")
    calculable_sold_units = Decimal("0")
    excluded_unmapped_units = Decimal("0")
    excluded_incomplete_units = Decimal("0")
    excluded_cancelled_units = Decimal("0")
    incomplete_recipe_units = Decimal("0")
    unmapped_variations: dict[str, dict[str, Any]] = {}
    menu_item_contributions: dict[int, dict[str, Any]] = {}
    ingredient_aggregates: dict[int, dict[str, Any]] = {}
    ingredient_warnings: dict[int, list[str]] = defaultdict(list)
    menu_item_warnings: dict[int, set[str]] = defaultdict(set)
    usage_warnings: list[str] = []

    for order in relevant_orders:
        if order.order_state in {"CANCELED", "CANCELLED", "VOIDED", "REFUNDED"}:
            excluded_cancelled_units += Decimal(str(order.item_quantity or 0))
            continue
        for line in order.lines:
            resolution = _square_line_consumption(
                organization,
                connection,
                order,
                line,
                current_location_ids=current_location_ids,
                catalog_objects=catalog_objects,
                active_mappings=active_mappings,
                menu_items=menu_items,
            )
            line_quantity = resolution["lineQuantity"]
            if line_quantity <= 0:
                continue
            total_sold_units += line_quantity
            if resolution["status"] == "unmapped":
                excluded_unmapped_units += line_quantity
                catalog_object = catalog_objects.get(line.square_item_variation_id)
                variation_key = line.square_item_variation_id or line.name or "unknown"
                unmapped_entry = unmapped_variations.setdefault(
                    variation_key,
                    {
                        "squareItemVariationId": line.square_item_variation_id,
                        "squareObjectName": _catalog_object_name(catalog_object, parents) if catalog_object else line.name,
                        "squareItemName": _catalog_object_parent_name(catalog_object, parents) if catalog_object else "",
                        "soldUnits": Decimal("0"),
                        "recentOrders": [],
                    },
                )
                unmapped_entry["soldUnits"] = Decimal(str(unmapped_entry["soldUnits"])) + line_quantity
                if len(unmapped_entry["recentOrders"]) < 5:
                    unmapped_entry["recentOrders"].append({"squareOrderId": order.square_order_id, "orderedAt": isoformat(order.ordered_at), "quantity": float(line_quantity)})
                continue
            if resolution["status"] != "mapped":
                excluded_incomplete_units += line_quantity
                usage_warnings.extend(resolution["warnings"])
                if resolution.get("menuItem") is not None:
                    menu_item_warnings[resolution["menuItem"].id].update(resolution["warnings"])
                continue

            mapped_sold_units += line_quantity
            calculable_sold_units += line_quantity
            if resolution["warnings"] or not resolution["ingredients"]:
                incomplete_recipe_units += line_quantity
            menu_item = resolution["menuItem"]
            recipe = resolution["recipe"]
            menu_item_entry = menu_item_contributions.setdefault(
                menu_item.id,
                {"menuItemId": menu_item.id, "menuItemName": menu_item.name, "soldUnits": Decimal("0"), "recipeYield": float(recipe.yield_quantity or 0), "recipeYieldUnit": recipe.yield_unit, "warnings": []},
            )
            menu_item_entry["soldUnits"] = Decimal(str(menu_item_entry["soldUnits"])) + line_quantity
            if resolution["warnings"]:
                menu_item_warnings[menu_item.id].update(resolution["warnings"])
            for ingredient in resolution["ingredients"]:
                inventory_item = ingredient["inventoryItem"]
                contribution = ingredient["quantity"]
                aggregate = ingredient_aggregates.setdefault(
                    inventory_item.id,
                    {"inventoryItemId": inventory_item.id, "inventoryItemName": inventory_item.name, "unit": inventory_item.stock_unit, "theoreticalUsage": Decimal("0"), "soldMenuUnits": Decimal("0"), "contributingMenuItems": {}, "warnings": set()},
                )
                aggregate["theoreticalUsage"] = Decimal(str(aggregate["theoreticalUsage"])) + contribution
                aggregate["soldMenuUnits"] = Decimal(str(aggregate["soldMenuUnits"])) + line_quantity
                contribution_bucket = aggregate["contributingMenuItems"].setdefault(
                    menu_item.id,
                    {"menuItemId": menu_item.id, "menuItemName": menu_item.name, "soldUnits": Decimal("0"), "theoreticalUsage": Decimal("0"), "recipeId": recipe.id, "recipeYield": float(recipe.yield_quantity or 0)},
                )
                contribution_bucket["soldUnits"] = Decimal(str(contribution_bucket["soldUnits"])) + line_quantity
                contribution_bucket["theoreticalUsage"] = Decimal(str(contribution_bucket["theoreticalUsage"])) + contribution

    ingredient_rows: list[dict[str, Any]] = []
    inventory_items = {item.id: item for item in InventoryItem.query.filter(
        InventoryItem.organization_id == organization.id, InventoryItem.id.in_(ingredient_aggregates),
    ).all()} if ingredient_aggregates else {}
    sessions, movement_totals = _usage_basis_inputs(organization.id, location.id, start_at, end_at) if location is not None and ingredient_aggregates else (None, None)

    for inventory_item_id in sorted(ingredient_aggregates.keys()):
        aggregate = ingredient_aggregates[inventory_item_id]
        inventory_item = inventory_items.get(inventory_item_id)
        if inventory_item is None:
            continue
        basis = _inventory_usage_basis(organization.id, location.id, inventory_item.id, start_at, end_at, sessions=sessions, movement_totals=movement_totals) if location is not None else {
            "available": False,
            "warnings": ["Choose a location to see actual usage basis."],
            "openingQuantity": None,
            "openingCountSessionId": None,
            "openingCountCompletedAt": None,
            "closingQuantity": None,
            "closingCountSessionId": None,
            "closingCountCompletedAt": None,
            "movementNet": None,
            "actualUsage": None,
        }
        theoretical_usage = Decimal(str(aggregate["theoreticalUsage"])).quantize(QTY)
        actual_usage_value = basis.get("actualUsage")
        # Keep the report boundary invariant defensive: a physical usage value
        # is meaningful only when two distinct completed count sessions form a
        # strictly ordered interval.
        basis_opening_id = basis.get("openingCountSessionId")
        basis_closing_id = basis.get("closingCountSessionId")
        basis_opening_at = _parse_iso_datetime(basis.get("openingCountCompletedAt"))
        basis_closing_at = _parse_iso_datetime(basis.get("closingCountCompletedAt"))
        if (
            not basis.get("available")
            or basis_opening_id is None
            or basis_closing_id is None
            or basis_opening_id == basis_closing_id
            or basis_opening_at is None
            or basis_closing_at is None
            or basis_closing_at <= basis_opening_at
        ):
            actual_usage_value = None
            basis["available"] = False
            basis["actualUsage"] = None
            warning = "A later completed stock count is required to calculate physical usage."
            basis["warnings"] = list(dict.fromkeys([*(basis.get("warnings") or []), warning]))
        discrepancy = None
        discrepancy_percent = None
        if actual_usage_value is not None:
            discrepancy = (Decimal(str(actual_usage_value)) - theoretical_usage).quantize(QTY)
            if theoretical_usage > 0:
                discrepancy_percent = ((discrepancy / theoretical_usage) * Decimal("100")).quantize(Decimal("0.1"))
        contributing_menu_items = []
        for contribution in aggregate["contributingMenuItems"].values():
            contributing_menu_items.append(
                {
                    "menuItemId": contribution["menuItemId"],
                    "menuItemName": contribution["menuItemName"],
                    "soldUnits": float(Decimal(str(contribution["soldUnits"]))),
                    "theoreticalUsage": float(Decimal(str(contribution["theoreticalUsage"]))),
                    "recipeId": contribution["recipeId"],
                    "recipeYield": contribution["recipeYield"],
                }
            )
        row_warnings = set(ingredient_warnings.get(inventory_item_id, []))
        row_warnings.update(basis.get("warnings") or [])
        row_warnings.update(aggregate.get("warnings") or set())
        ingredient_rows.append(
            {
                "inventoryItemId": inventory_item.id,
                "inventoryItemName": inventory_item.name,
                "unit": inventory_item.stock_unit,
                "currentOnHand": float(inventory_item.current_on_hand or 0),
                "theoreticalUsage": float(theoretical_usage),
                "soldMenuUnits": float(Decimal(str(aggregate["soldMenuUnits"]))),
                "contributingMenuItems": contributing_menu_items,
                "mappingStatus": "complete" if actual_usage_value is not None else ("partial" if contributing_menu_items else "missing"),
                "actualUsage": float(actual_usage_value) if actual_usage_value is not None else None,
                "actualUsageBasis": basis,
                "discrepancy": float(discrepancy) if discrepancy is not None else None,
                "discrepancyPercent": float(discrepancy_percent) if discrepancy_percent is not None else None,
                "warnings": sorted(row_warnings),
            }
        )

    for menu_item_id, contribution in menu_item_contributions.items():
        if menu_item_id in menu_item_warnings:
            contribution["warnings"].extend(sorted(menu_item_warnings[menu_item_id]))
        contribution["soldUnits"] = float(Decimal(str(contribution["soldUnits"])))
        contribution["warnings"] = sorted(set(contribution["warnings"]))

    total_theoretical_usage = sum((Decimal(str(row["theoreticalUsage"])) for row in ingredient_rows if row["theoreticalUsage"] is not None), start=Decimal("0")).quantize(QTY) if ingredient_rows else Decimal("0")
    total_actual_usage = sum((Decimal(str(row["actualUsage"])) for row in ingredient_rows if row["actualUsage"] is not None), start=Decimal("0")).quantize(QTY) if ingredient_rows and any(row["actualUsage"] is not None for row in ingredient_rows) else None
    total_discrepancy = None
    total_discrepancy_percent = None
    if total_actual_usage is not None:
        total_discrepancy = (total_actual_usage - total_theoretical_usage).quantize(QTY)
        if total_theoretical_usage > 0:
            total_discrepancy_percent = ((total_discrepancy / total_theoretical_usage) * Decimal("100")).quantize(Decimal("0.1"))

    if diagnostics is not None:
        diagnostics["incompleteRecipeUnits"] = incomplete_recipe_units
    return {
        "organizationId": organization.id,
        "locationId": location.id if location else None,
        "period": {
            "startAt": isoformat(start_at),
            "endAt": isoformat(end_at),
        },
        "coverage": {
            "totalSoldUnits": float(total_sold_units),
            "mappedSoldUnits": float(mapped_sold_units),
            "calculableSoldUnits": float(calculable_sold_units),
            "excludedUnmappedUnits": float(excluded_unmapped_units),
            "excludedIncompleteUnits": float(excluded_incomplete_units),
            "excludedCancelledUnits": float(excluded_cancelled_units),
            "mappedSalesCoveragePercent": float(((mapped_sold_units / total_sold_units) * Decimal("100")).quantize(Decimal("0.1"))) if total_sold_units > 0 else 0,
            "calculableSalesCoveragePercent": float(((calculable_sold_units / total_sold_units) * Decimal("100")).quantize(Decimal("0.1"))) if total_sold_units > 0 else 0,
            "mappedVariationCount": len({line.square_item_variation_id for order in relevant_orders for line in order.lines if line.square_item_variation_id and line.square_item_variation_id not in unmapped_variations}),
            "unmappedVariationCount": len(unmapped_variations),
        },
        "ingredientUsage": ingredient_rows,
        "totals": {
            "theoreticalUsage": float(total_theoretical_usage),
            "actualUsage": float(total_actual_usage) if total_actual_usage is not None else None,
            "discrepancy": float(total_discrepancy) if total_discrepancy is not None else None,
            "discrepancyPercent": float(total_discrepancy_percent) if total_discrepancy_percent is not None else None,
        },
        "contributingMenuItems": [
            {
                "menuItemId": contribution["menuItemId"],
                "menuItemName": contribution["menuItemName"],
                "soldUnits": contribution["soldUnits"],
                "recipeYield": contribution["recipeYield"],
                "recipeYieldUnit": contribution["recipeYieldUnit"],
                "warnings": contribution["warnings"],
            }
            for contribution in sorted(menu_item_contributions.values(), key=lambda row: row["menuItemName"])
        ],
        "unmappedVariations": [
            {
                "squareItemVariationId": row["squareItemVariationId"],
                "squareObjectName": row["squareObjectName"],
                "squareItemName": row["squareItemName"],
                "soldUnits": float(Decimal(str(row["soldUnits"]))),
                "recentOrders": row["recentOrders"],
            }
            for row in sorted(unmapped_variations.values(), key=lambda row: (row["squareObjectName"], row["squareItemVariationId"]))
        ],
        "warnings": sorted(set(usage_warnings)),
    }


def _serialize_order_line(line: SquareOrderLine) -> dict[str, Any]:
    return {
        "id": line.id,
        "lineUid": line.line_uid,
        "lineIndex": line.line_index,
        "squareItemVariationId": line.square_item_variation_id,
        "name": line.name,
        "quantity": float(line.quantity or 0),
        "grossAmount": float(line.gross_amount or 0),
        "discountAmount": float(line.discount_amount or 0),
        "taxAmount": float(line.tax_amount or 0),
        "tipAmount": float(line.tip_amount or 0),
        "netAmount": float(line.net_amount or 0),
        "rawPayload": dict(line.raw_payload_json or {}),
        "createdAt": isoformat(line.created_at),
        "updatedAt": isoformat(line.updated_at),
    }


def _serialize_order(order: SquareOrder) -> dict[str, Any]:
    return {
        "id": order.id,
        "squareConnectionId": order.square_connection_id,
        "squareOrderId": order.square_order_id,
        "squareLocationId": order.square_location_id,
        "restaurantLocationId": order.restaurant_location_id,
        "orderState": order.order_state,
        "currency": order.currency,
        "grossAmount": float(order.gross_amount or 0),
        "discountAmount": float(order.discount_amount or 0),
        "taxAmount": float(order.tax_amount or 0),
        "tipAmount": float(order.tip_amount or 0),
        "refundAmount": float(order.refund_amount or 0),
        "netAmount": float(order.net_amount or 0),
        "itemQuantity": float(order.item_quantity or 0),
        "lineCount": order.line_count,
        "orderedAt": isoformat(order.ordered_at),
        "closedAt": isoformat(order.closed_at),
        "cancelledAt": isoformat(order.cancelled_at),
        "refundedAt": isoformat(order.refunded_at),
        "isDeleted": bool(order.is_deleted),
        "rawPayload": dict(order.raw_payload_json or {}),
        "lines": [_serialize_order_line(line) for line in order.lines],
        "createdAt": isoformat(order.created_at),
        "updatedAt": isoformat(order.updated_at),
    }


def _serialize_daily_summary(summary: SquareDailySalesSummary) -> dict[str, Any]:
    return {
        "id": summary.id,
        "squareConnectionId": summary.square_connection_id,
        "squareLocationId": summary.square_location_id,
        "restaurantLocationId": summary.restaurant_location_id,
        "saleDate": summary.sale_date.isoformat(),
        "currency": summary.currency,
        "grossAmount": float(summary.gross_amount or 0),
        "discountAmount": float(summary.discount_amount or 0),
        "taxAmount": float(summary.tax_amount or 0),
        "tipAmount": float(summary.tip_amount or 0),
        "refundAmount": float(summary.refund_amount or 0),
        "netAmount": float(summary.net_amount or 0),
        "orderCount": summary.order_count,
        "cancelledOrderCount": summary.cancelled_order_count,
        "rawPayload": dict(summary.raw_payload_json or {}),
        "createdAt": isoformat(summary.created_at),
        "updatedAt": isoformat(summary.updated_at),
    }


def _serialize_webhook_event(event: SquareWebhookEvent) -> dict[str, Any]:
    return {
        "id": event.id,
        "squareConnectionId": event.square_connection_id,
        "eventId": event.event_id,
        "eventType": event.event_type,
        "status": event.status,
        "processedAt": isoformat(event.processed_at),
        "errorMessage": event.error_message,
        "rawPayload": dict(event.raw_payload_json or {}),
        "createdAt": isoformat(event.created_at),
        "updatedAt": isoformat(event.updated_at),
    }


def _serialize_connection(connection: SquareConnection) -> dict[str, Any]:
    current_location_ids = set(_current_square_location_ids(connection))
    locations = [
        location
        for location in SquareLocation.query.filter_by(square_connection_id=connection.id).all()
        if location.square_location_id in current_location_ids
    ]
    location_mappings: dict[int, list[SquareLocationMapping]] = defaultdict(list)
    if locations:
        for mapping in SquareLocationMapping.query.options(joinedload(SquareLocationMapping.restaurant_location)).filter(
            SquareLocationMapping.square_location_id.in_([location.id for location in locations]),
        ).order_by(SquareLocationMapping.id.asc()).all():
            location_mappings[mapping.square_location_id].append(mapping)
    catalog_objects = SquareCatalogObject.query.filter_by(square_connection_id=connection.id, is_deleted=False).order_by(
        SquareCatalogObject.updated_at.desc(), SquareCatalogObject.id.desc(),
    ).limit(100).all()
    catalog_mappings: dict[int, list[SquareCatalogMapping]] = defaultdict(list)
    if catalog_objects:
        for mapping in SquareCatalogMapping.query.filter(
            SquareCatalogMapping.square_catalog_object_id.in_([obj.id for obj in catalog_objects]),
        ).order_by(SquareCatalogMapping.id.asc()).all():
            catalog_mappings[mapping.square_catalog_object_id].append(mapping)
    return {
        "id": connection.id,
        "organizationId": connection.organization_id,
        "organization": serialize_organization(connection.organization) if connection.organization else None,
        "environment": connection.environment,
        "squareMerchantId": connection.square_merchant_id,
        "status": connection.status,
        "tokenExpiresAt": isoformat(connection.token_expires_at),
        "revokedAt": isoformat(connection.revoked_at),
        "lastSyncAt": isoformat(connection.last_sync_at),
        "lastOrderActivityAt": isoformat(_last_square_order_activity_at(connection)),
        "syncStatus": connection.sync_status,
        "syncError": connection.sync_error,
        "catalogCount": SquareCatalogObject.query.filter_by(square_connection_id=connection.id, is_deleted=False).count(),
        "orderCount": SquareOrder.query.filter_by(square_connection_id=connection.id).count(),
        "locationCount": len(locations),
        "dailySalesCount": SquareDailySalesSummary.query.filter_by(square_connection_id=connection.id).count(),
        "locations": [
            {
                "id": location.id,
                "squareLocationId": location.square_location_id,
                "name": location.name,
                "status": location.status,
                "rawPayload": dict(location.raw_payload_json or {}),
                "mappings": [_serialize_location_mapping(mapping) for mapping in location_mappings[location.id]],
                "createdAt": isoformat(location.created_at),
                "updatedAt": isoformat(location.updated_at),
            }
            for location in sorted(locations, key=lambda entry: (entry.name, entry.id))
        ],
        "catalogObjects": [_serialize_catalog_object(obj, catalog_mappings[obj.id]) for obj in catalog_objects],
        "orders": [_serialize_order(order) for order in SquareOrder.query.options(selectinload(SquareOrder.lines)).filter_by(square_connection_id=connection.id).order_by(SquareOrder.updated_at.desc(), SquareOrder.id.desc()).limit(50).all()],
        "dailySales": [_serialize_daily_summary(summary) for summary in SquareDailySalesSummary.query.filter_by(square_connection_id=connection.id).order_by(SquareDailySalesSummary.sale_date.desc(), SquareDailySalesSummary.id.desc()).limit(60).all()],
        "syncJobs": [
            {
                "id": job.id,
                "jobType": job.job_type,
                "status": job.status,
                "requestedAt": isoformat(job.requested_at),
                "startedAt": isoformat(job.started_at),
                "completedAt": isoformat(job.completed_at),
                "errorMessage": job.error_message,
                "cursorJson": dict(job.cursor_json or {}),
            }
            for job in SquareSyncJob.query.filter_by(square_connection_id=connection.id).order_by(SquareSyncJob.created_at.desc(), SquareSyncJob.id.desc()).limit(12).all()
        ],
        "webhookEvents": [_serialize_webhook_event(event) for event in SquareWebhookEvent.query.filter_by(square_connection_id=connection.id).order_by(SquareWebhookEvent.created_at.desc(), SquareWebhookEvent.id.desc()).limit(12).all()],
    }


def _load_oauth_context() -> dict[str, Any]:
    context = session.get(SQUARE_OAUTH_STATE_KEY) or {}
    return context if isinstance(context, dict) else {}


def _save_oauth_context(**payload: Any) -> None:
    session[SQUARE_OAUTH_STATE_KEY] = payload


def _clear_oauth_context() -> None:
    session.pop(SQUARE_OAUTH_STATE_KEY, None)


def _square_authorize_url(*, state: str, organization_id: int) -> str:
    query = urlencode(
        {
            "client_id": current_app.config.get("SQUARE_APPLICATION_ID", ""),
            "scope": " ".join(SQUARE_SCOPES),
            "session": "false",
            "state": state,
            "redirect_uri": current_app.config.get("SQUARE_REDIRECT_URI", ""),
            "organization_id": str(organization_id),
        }
    )
    return f"{_square_base_url()}/oauth2/authorize?{query}"


def _square_request(method: str, path: str, *, token: str | None = None, payload: dict[str, Any] | None = None, stage: str = "square_api") -> dict[str, Any]:
    url = f"{_square_api_base()}{path}"
    headers = {"Content-Type": "application/json", "Square-Version": SQUARE_API_VERSION}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = json.dumps(payload or {}).encode("utf-8") if payload is not None else None
    request_obj = Request(url, data=data, headers=headers, method=method.upper())
    try:
        with urlopen(request_obj, timeout=30) as response:
            body = response.read().decode("utf-8")
    except HTTPError as exc:
        try:
            body = exc.read().decode("utf-8")
        except Exception:
            body = ""
        error_types, request_id = _square_error_metadata(body, status_code=exc.code, headers=exc.headers)
        _log_square_event(stage=stage, status_code=exc.code, error_types=error_types, request_id=request_id)
        raise SquareRequestError("Square request failed.", status_code=exc.code, error_types=error_types, request_id=request_id) from exc
    except URLError as exc:
        _log_square_event(stage=stage, error_types=("transport_error",))
        raise SquareRequestError("Square request failed due to a transport error.", error_types=("transport_error",)) from exc
    try:
        parsed = json.loads(body or "{}")
    except json.JSONDecodeError as exc:
        _log_square_event(stage=stage, error_types=("invalid_json",))
        raise SquareRequestError("Square response was not valid JSON.", error_types=("invalid_json",)) from exc
    if not isinstance(parsed, dict):
        _log_square_event(stage=stage, error_types=("invalid_response",))
        raise SquareRequestError("Square response was not a JSON object.", error_types=("invalid_response",))
    return parsed


def _exchange_token(code: str) -> dict[str, Any]:
    return _square_request(
        "POST",
        "/oauth2/token",
        payload={
            "client_id": current_app.config.get("SQUARE_APPLICATION_ID", ""),
            "client_secret": current_app.config.get("SQUARE_APPLICATION_SECRET", ""),
            "code": code,
            "grant_type": "authorization_code",
            "redirect_uri": current_app.config.get("SQUARE_REDIRECT_URI", ""),
        },
        stage="oauth_token_exchange",
    )


def _refresh_token(connection: SquareConnection) -> dict[str, Any]:
    refresh_token = decrypt_square_secret(connection.refresh_token_ciphertext)
    if not refresh_token:
        raise RuntimeError("Square refresh token is not available.")
    return _square_request(
        "POST",
        "/oauth2/token",
        payload={
            "client_id": current_app.config.get("SQUARE_APPLICATION_ID", ""),
            "client_secret": current_app.config.get("SQUARE_APPLICATION_SECRET", ""),
            "refresh_token": refresh_token,
            "grant_type": "refresh_token",
        },
        stage="oauth_token_refresh",
    )


def classify_square_credential_probe(error: SquareRequestError | None) -> str:
    """Classify a probe using a deliberately invalid grant without exposing secrets.

    A probe must never be run automatically: callers should invoke it only from an
    explicitly authorized maintenance command. A normal invalid-grant response
    proves that Square accepted the application pair far enough to validate the
    grant; service.not_authorized indicates the pair/application is rejected.
    """
    if error is None:
        return "accepted"
    if "SERVICE_NOT_AUTHORIZED" in error.error_types:
        return "rejected"
    if error.status_code in {400, 401} and any(code in error.error_types for code in ("INVALID_REQUEST_ERROR", "INVALID_GRANT", "INVALID_REFRESH_TOKEN")):
        return "accepted"
    if error.status_code and error.status_code >= 500:
        return "unavailable"
    return "inconclusive"


def credential_probe_payload() -> dict[str, str]:
    """Return a non-sensitive invalid-grant payload for an authorized diagnostic."""
    return {
        "client_id": str(current_app.config.get("SQUARE_APPLICATION_ID") or ""),
        "client_secret": str(current_app.config.get("SQUARE_APPLICATION_SECRET") or ""),
        "refresh_token": "flowtally-diagnostic-invalid-grant",
        "grant_type": "refresh_token",
    }


def diagnose_square_credentials() -> dict[str, Any]:
    """Run an explicitly invoked, read-only credential-pair diagnostic.

    The deliberately invalid refresh grant lets Square validate the application
    pair without connecting a merchant or changing any Square/Flowtally data.
    This helper returns only classification and safe metadata; it is never called
    during normal requests.
    """
    metadata = {
        "environment": square_environment(),
        "host": _square_base_url().split("//", 1)[-1],
        "applicationFingerprint": _square_app_fingerprint(),
        "applicationSuffix": str(current_app.config.get("SQUARE_APPLICATION_ID") or "")[-4:] or "missing",
        "redirectUri": str(current_app.config.get("SQUARE_REDIRECT_URI") or ""),
        "scopes": list(SQUARE_SCOPES),
        "statusCode": None,
        "errorTypes": [],
        "requestId": None,
    }
    try:
        _square_request("POST", "/oauth2/token", payload=credential_probe_payload(), stage="credential_diagnostic")
    except SquareRequestError as exc:
        classification = classify_square_credential_probe(exc)
        return {"classification": classification, **metadata, "statusCode": exc.status_code, "errorTypes": list(exc.error_types), "requestId": exc.request_id}
    except Exception:
        return {"classification": "inconclusive", **metadata}
    return {"classification": "accepted", **metadata}


def _reset_square_merchant_data(connection: SquareConnection) -> None:
    """Remove operational data when an organization switches Square merchants."""
    location_ids = [row.id for row in SquareLocation.query.filter_by(square_connection_id=connection.id).all()]
    catalog_object_ids = [row.id for row in SquareCatalogObject.query.filter_by(square_connection_id=connection.id).all()]
    order_ids = [row.id for row in SquareOrder.query.filter_by(square_connection_id=connection.id).all()]

    if location_ids:
        SquareLocationMapping.query.filter(SquareLocationMapping.square_location_id.in_(location_ids)).delete(synchronize_session=False)
    if catalog_object_ids:
        SquareCatalogMapping.query.filter(SquareCatalogMapping.square_catalog_object_id.in_(catalog_object_ids)).delete(synchronize_session=False)
    if order_ids:
        SquareOrderLine.query.filter(SquareOrderLine.square_order_id.in_(order_ids)).delete(synchronize_session=False)

    SquareLocation.query.filter_by(square_connection_id=connection.id).delete(synchronize_session=False)
    SquareCatalogObject.query.filter_by(square_connection_id=connection.id).delete(synchronize_session=False)
    SquareOrder.query.filter_by(square_connection_id=connection.id).delete(synchronize_session=False)
    SquareDailySalesSummary.query.filter_by(square_connection_id=connection.id).delete(synchronize_session=False)
    SquareSyncCursor.query.filter_by(square_connection_id=connection.id).delete(synchronize_session=False)
    # Keep sync jobs as connection-level audit history, but discard old merchant webhook data.
    SquareWebhookEvent.query.filter_by(square_connection_id=connection.id).delete(synchronize_session=False)


def _upsert_connection_tokens(connection: SquareConnection, token_payload: dict[str, Any]) -> None:
    connection.environment = square_environment()
    merchant_id = str(token_payload.get("merchant_id") or "").strip()
    if connection.square_merchant_id and merchant_id and connection.square_merchant_id != merchant_id:
        _reset_square_merchant_data(connection)
        connection.inventory_depletion_activated_at = _now()
    elif connection.inventory_depletion_activated_at is None:
        connection.inventory_depletion_activated_at = _now()
    connection.square_merchant_id = merchant_id or connection.square_merchant_id or ""
    connection.status = "connected"
    connection.access_token_ciphertext = encrypt_square_secret(str(token_payload.get("access_token") or ""))
    # Square may omit refresh_token on a refresh grant. Preserve the existing
    # encrypted token so a successful refresh never makes the connection
    # unrecoverable on the next expiry.
    if "refresh_token" in token_payload and str(token_payload.get("refresh_token") or "").strip():
        connection.refresh_token_ciphertext = encrypt_square_secret(str(token_payload["refresh_token"]))
    expires_at = token_payload.get("expires_at")
    if expires_at:
        connection.token_expires_at = datetime.fromisoformat(str(expires_at).replace("Z", "+00:00")).astimezone(timezone.utc)
    elif connection.token_expires_at is None:
        connection.token_expires_at = _now() + timedelta(hours=1)
    connection.revoked_at = None
    connection.sync_error = ""
    connection.sync_status = "idle"


def _ensure_connection(organization: Organization) -> SquareConnection:
    connection = SquareConnection.query.filter_by(organization_id=organization.id).first()
    if connection is None:
        connection = SquareConnection(
            organization_id=organization.id,
            environment=square_environment(),
            status="disconnected",
            inventory_depletion_activated_at=_now(),
        )
        db.session.add(connection)
        db.session.flush()
    return connection


def reset_square_connection_data(connection: SquareConnection) -> dict[str, int]:
    """Remove all Square-owned records for one connection and clear credentials.

    This deliberately keeps the connection row so organization-level uniqueness and
    audit history remain intact. Callers own the transaction and must commit it.
    """
    location_ids = [row.id for row in SquareLocation.query.filter_by(square_connection_id=connection.id).all()]
    catalog_ids = [row.id for row in SquareCatalogObject.query.filter_by(square_connection_id=connection.id).all()]
    order_ids = [row.id for row in SquareOrder.query.filter_by(square_connection_id=connection.id).all()]

    deleted = {
        "squareOrderLines": SquareOrderLine.query.filter(SquareOrderLine.square_order_id.in_(order_ids)).delete(synchronize_session=False) if order_ids else 0,
        "squareCatalogMappings": SquareCatalogMapping.query.filter(SquareCatalogMapping.square_catalog_object_id.in_(catalog_ids)).delete(synchronize_session=False) if catalog_ids else 0,
        "squareLocationMappings": SquareLocationMapping.query.filter(SquareLocationMapping.square_location_id.in_(location_ids)).delete(synchronize_session=False) if location_ids else 0,
        "squareWebhookEvents": SquareWebhookEvent.query.filter_by(square_connection_id=connection.id).delete(synchronize_session=False),
        "squareSyncCursors": SquareSyncCursor.query.filter_by(square_connection_id=connection.id).delete(synchronize_session=False),
        "squareSyncJobs": SquareSyncJob.query.filter_by(square_connection_id=connection.id).delete(synchronize_session=False),
        "squareDailySalesSummaries": SquareDailySalesSummary.query.filter_by(square_connection_id=connection.id).delete(synchronize_session=False),
        "squareOrders": SquareOrder.query.filter_by(square_connection_id=connection.id).delete(synchronize_session=False),
        "squareCatalogObjects": SquareCatalogObject.query.filter_by(square_connection_id=connection.id).delete(synchronize_session=False),
        "squareLocations": SquareLocation.query.filter_by(square_connection_id=connection.id).delete(synchronize_session=False),
    }
    connection.environment = square_environment()
    connection.square_merchant_id = ""
    connection.status = "disconnected"
    connection.access_token_ciphertext = ""
    connection.refresh_token_ciphertext = ""
    connection.token_expires_at = None
    connection.revoked_at = None
    connection.last_sync_at = None
    connection.sync_status = "idle"
    connection.sync_error = ""
    return deleted


def _connection_token(connection: SquareConnection) -> str:
    token = decrypt_square_secret(connection.access_token_ciphertext)
    if not token:
        raise RuntimeError("Square is not connected.")
    expires_at = _parse_iso_datetime(connection.token_expires_at)
    if expires_at and expires_at <= _now() and connection.refresh_token_ciphertext:
        token_payload = _refresh_token(connection)
        _upsert_connection_tokens(connection, token_payload)
        db.session.flush()
        token = decrypt_square_secret(connection.access_token_ciphertext)
    return token


def _money_to_decimal(money: dict[str, Any] | None) -> Decimal:
    if not isinstance(money, dict):
        return Decimal("0")
    amount = money.get("amount")
    try:
        return Decimal(str(amount or 0)) / Decimal("100")
    except (InvalidOperation, TypeError, ValueError):
        return Decimal("0")


def _parse_iso_datetime(value: Any) -> datetime | None:
    if value in {None, ""}:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError, OverflowError):
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _infer_restaurant_location_id(connection: SquareConnection, square_location_id: str) -> int | None:
    square_location = SquareLocation.query.filter_by(square_connection_id=connection.id, square_location_id=square_location_id).first()
    if square_location is None:
        return None
    mapping = SquareLocationMapping.query.filter_by(square_location_id=square_location.id).first()
    return mapping.restaurant_location_id if mapping else None


def _upsert_square_location(connection: SquareConnection, entry: dict[str, Any]) -> SquareLocation | None:
    location_id = str(entry.get("id") or "").strip()
    if not location_id:
        return None
    square_location = SquareLocation.query.filter_by(square_connection_id=connection.id, square_location_id=location_id).first()
    if square_location is None:
        square_location = SquareLocation(square_connection_id=connection.id, square_location_id=location_id, name=str(entry.get("name") or ""), raw_payload_json=dict(entry))
        db.session.add(square_location)
    square_location.name = str(entry.get("name") or "")
    square_location.status = str(entry.get("status") or "active").lower()
    square_location.raw_payload_json = dict(entry)
    return square_location


def _current_square_location_ids(connection: SquareConnection) -> list[str]:
    location_cursor = SquareSyncCursor.query.filter_by(square_connection_id=connection.id, cursor_key="locations").first()
    if location_cursor is not None:
        try:
            current_ids = json.loads(location_cursor.cursor_value or "[]")
        except (TypeError, ValueError):
            current_ids = []
        if isinstance(current_ids, list):
            return [str(location_id) for location_id in current_ids if str(location_id).strip()]
    return [
        location.square_location_id
        for location in SquareLocation.query.filter_by(square_connection_id=connection.id).all()
        if location.status.lower() not in {"inactive", "deleted"}
    ]


def _square_line_sale_quantity(order: SquareOrder, line: SquareOrderLine) -> Decimal:
    """Return the completed, non-refunded quantity eligible for system depletion."""
    raw_payload = line.raw_payload_json if isinstance(line.raw_payload_json, dict) else {}
    refunded = raw_payload.get("refunded_quantity") or raw_payload.get("refundedQuantity") or 0
    return eligible_sale_quantity(
        state=order.order_state,
        is_deleted=order.is_deleted,
        quantity=Decimal(str(line.quantity or 0)),
        refunded_quantity=refunded,
        quantum=QTY,
    )


def _square_line_consumption(
    organization: Organization,
    connection: SquareConnection,
    order: SquareOrder,
    line: SquareOrderLine,
    *,
    current_location_ids: set[str] | None = None,
    catalog_objects: dict[str, SquareCatalogObject] | None = None,
    active_mappings: dict[int, SquareCatalogMapping] | None = None,
    menu_items: dict[int, MenuItem] | None = None,
) -> dict[str, Any]:
    """Resolve one Square line through the canonical menu recipe path."""
    line_quantity = _square_line_sale_quantity(order, line)
    if line_quantity <= 0:
        return {"status": "excluded", "lineQuantity": line_quantity, "ingredients": [], "warnings": [], "menuItem": None, "recipe": None}
    current_location_ids = current_location_ids if current_location_ids is not None else set(_current_square_location_ids(connection))
    if order.square_location_id not in current_location_ids or order.restaurant_location_id is None:
        return {"status": "excluded", "lineQuantity": line_quantity, "ingredients": [], "warnings": ["Square order location is not current or mapped."], "menuItem": None, "recipe": None}
    if catalog_objects is None:
        catalog_objects = {
            obj.square_object_id: obj
            for obj in SquareCatalogObject.query.filter_by(square_connection_id=connection.id, object_type="ITEM_VARIATION", is_deleted=False).all()
        }
    catalog_object = catalog_objects.get(line.square_item_variation_id)
    if catalog_object is None:
        return {"status": "unmapped", "lineQuantity": line_quantity, "ingredients": [], "warnings": [f"Square variation {line.square_item_variation_id} is unmapped."], "menuItem": None, "recipe": None}
    if active_mappings is None:
        active_mappings = {
            mapping.square_catalog_object_id: mapping
            for mapping in SquareCatalogMapping.query.join(SquareCatalogObject, SquareCatalogMapping.square_catalog_object_id == SquareCatalogObject.id).filter(
                SquareCatalogObject.square_connection_id == connection.id,
                SquareCatalogObject.is_deleted.is_(False),
                SquareCatalogMapping.mapping_type == "menu_item",
                SquareCatalogMapping.status != "unmapped",
            ).all()
        }
    mapping = active_mappings.get(catalog_object.id)
    if mapping is None or not mapping.flowtally_entity_id:
        return {"status": "unmapped", "lineQuantity": line_quantity, "ingredients": [], "warnings": [f"Square variation {line.square_item_variation_id} is unmapped."], "menuItem": None, "recipe": None}
    try:
        menu_item_id = int(mapping.flowtally_entity_id)
    except (TypeError, ValueError):
        return {"status": "incomplete", "lineQuantity": line_quantity, "ingredients": [], "warnings": ["Square mapping points to an invalid menu item."], "menuItem": None, "recipe": None}
    menu_item = menu_items.get(menu_item_id) if menu_items is not None else MenuItem.query.filter_by(id=menu_item_id, organization_id=organization.id).first()
    if menu_item is None or (menu_item.location_id is not None and menu_item.location_id != order.restaurant_location_id):
        return {"status": "incomplete", "lineQuantity": line_quantity, "ingredients": [], "warnings": ["Square mapping points to an unavailable menu item."], "menuItem": None, "recipe": None}
    recipe = menu_item.recipe
    if recipe is None or recipe.organization_id != organization.id:
        return {"status": "incomplete", "lineQuantity": line_quantity, "ingredients": [], "warnings": [f"Menu item {menu_item.name} has no valid recipe."], "menuItem": menu_item, "recipe": recipe}
    yield_quantity = Decimal(str(recipe.yield_quantity or 0))
    if yield_quantity <= 0:
        return {"status": "incomplete", "lineQuantity": line_quantity, "ingredients": [], "warnings": [f"Menu item {menu_item.name} has an invalid recipe yield."], "menuItem": menu_item, "recipe": recipe}
    ingredients: list[dict[str, Any]] = []
    warnings: list[str] = []
    for ingredient in recipe.ingredients:
        inventory_item = ingredient.inventory_item
        if inventory_item is None or inventory_item.organization_id != organization.id:
            warnings.append(f"{menu_item.name} has a missing inventory ingredient.")
            continue
        if ingredient.unit and inventory_item.stock_unit and ingredient.unit != inventory_item.stock_unit:
            warnings.append(f"{menu_item.name} uses {ingredient.unit} but {inventory_item.name} is tracked in {inventory_item.stock_unit}.")
            continue
        required = Decimal(str(ingredient.quantity_required or 0))
        if required <= 0:
            warnings.append(f"{menu_item.name} has an ingredient with no quantity.")
            continue
        ingredients.append(
            {
                "inventoryItem": inventory_item,
                "quantity": recipe_ingredient_quantity(
                    sale_quantity=line_quantity,
                    ingredient_quantity=required,
                    yield_quantity=yield_quantity,
                    quantum=QTY,
                ),
                "menuItem": menu_item,
                "recipe": recipe,
            }
        )
    return {"status": "mapped", "lineQuantity": line_quantity, "ingredients": ingredients, "warnings": warnings, "menuItem": menu_item, "recipe": recipe}


def _lock_square_items(organization_id: int, item_ids) -> dict[int, InventoryItem]:
    """``SELECT ... ORDER BY id FOR UPDATE`` with populate_existing; the Square counterpart of pilot_api.lock_inventory_items."""
    ids = sorted({int(item_id) for item_id in item_ids})
    if not ids:
        return {}
    rows = (
        InventoryItem.query.execution_options(populate_existing=True)
        .filter(InventoryItem.id.in_(ids), InventoryItem.organization_id == organization_id)
        .order_by(InventoryItem.id.asc())
        .with_for_update()
        .all()
    )
    return {row.id: row for row in rows}


def _apply_square_order_inventory_consumption(
    organization: Organization,
    connection: SquareConnection,
    order: SquareOrder,
) -> list[str]:
    """Apply or reverse one order's mapped recipe usage without replaying history."""
    # Keep the provider explicit at the shared inventory boundary.  This is a
    # no-op for today's Square-only persistence, but prevents a future adapter
    # from implicitly sharing Square's depletion source.
    ensure_inventory_source(PosProvider.SQUARE, configured_provider=PosProvider.SQUARE)
    activation = _parse_iso_datetime(connection.inventory_depletion_activated_at or connection.created_at)
    order_event_at = _parse_iso_datetime(order.closed_at or order.ordered_at)
    existing_line_ids = {line.id for line in order.lines if line.id is not None}
    existing_consumptions = (
        SquareOrderLineInventoryConsumption.query.filter(
            SquareOrderLineInventoryConsumption.organization_id == organization.id,
            SquareOrderLineInventoryConsumption.square_order_line_id.in_(existing_line_ids or [-1]),
        ).all()
    )
    if activation is not None and order_event_at is not None and order_event_at < activation and not existing_consumptions:
        return []

    current_location_ids = set(_current_square_location_ids(connection))
    catalog_objects = {
        obj.square_object_id: obj
        for obj in SquareCatalogObject.query.filter_by(square_connection_id=connection.id, object_type="ITEM_VARIATION", is_deleted=False).all()
    }
    active_mappings = {
        mapping.square_catalog_object_id: mapping
        for mapping in SquareCatalogMapping.query.join(SquareCatalogObject, SquareCatalogMapping.square_catalog_object_id == SquareCatalogObject.id).filter(
            SquareCatalogObject.square_connection_id == connection.id,
            SquareCatalogObject.is_deleted.is_(False),
            SquareCatalogMapping.mapping_type == "menu_item",
            SquareCatalogMapping.status != "unmapped",
        ).all()
    }
    desired: dict[tuple[int, int], dict[str, Any]] = {}
    warnings: list[str] = []
    for line in order.lines:
        resolution = _square_line_consumption(
            organization,
            connection,
            order,
            line,
            current_location_ids=current_location_ids,
            catalog_objects=catalog_objects,
            active_mappings=active_mappings,
        )
        warnings.extend(resolution["warnings"])
        for ingredient in resolution["ingredients"]:
            item = ingredient["inventoryItem"]
            key = (line.id, item.id)
            if key in desired:
                desired[key]["quantity"] -= ingredient["quantity"]
            else:
                desired[key] = {"quantity": -ingredient["quantity"], "item": item, "line": line}

    by_key = {(row.square_order_line_id, row.inventory_item_id): row for row in existing_consumptions}
    for key, row in by_key.items():
        desired.setdefault(key, {"quantity": Decimal("0"), "item": row.inventory_item, "line": row.square_order_line})

    # Lock every affected inventory row, in ascending item-id order, BEFORE reading or changing any of
    # them (#248). Locking one ingredient at a time in recipe order let two orders whose recipes list the
    # same ingredients in opposite order deadlock, and also let a receipt/count that locks in id order
    # interleave. populate_existing makes the locked values authoritative over any copy loaded earlier.
    locked_items = _lock_square_items(organization.id, {item_id for _, item_id in desired})
    # Re-read the consumption ledger under the lock: a concurrent duplicate or retry of the same order
    # that committed while this call waited is now visible, so its quantities are not applied twice.
    existing_consumptions = (
        SquareOrderLineInventoryConsumption.query.execution_options(populate_existing=True)
        .filter(
            SquareOrderLineInventoryConsumption.organization_id == organization.id,
            SquareOrderLineInventoryConsumption.square_order_line_id.in_(existing_line_ids or [-1]),
        )
        .all()
    )
    by_key = {(row.square_order_line_id, row.inventory_item_id): row for row in existing_consumptions}
    late_ids = set()
    for key, row in by_key.items():
        if key not in desired:
            desired[key] = {"quantity": Decimal("0"), "item": row.inventory_item, "line": row.square_order_line}
            if key[1] not in locked_items:
                late_ids.add(key[1])
    if late_ids:  # only if a concurrent edit added a ledger row for an item we did not know about
        locked_items = _lock_square_items(organization.id, {item_id for _, item_id in desired})
    for key in sorted(desired, key=lambda value: (value[1], value[0])):
        target = desired[key]
        line_id, item_id = key
        consumption = by_key.get(key)
        if consumption is None:
            consumption = SquareOrderLineInventoryConsumption(
                organization_id=organization.id,
                location_id=target["item"].location_id,
                square_order_line_id=line_id,
                inventory_item_id=item_id,
                applied_quantity=Decimal("0"),
            )
            db.session.add(consumption)
            db.session.flush()
        applied = Decimal(str(consumption.applied_quantity or 0))
        wanted = Decimal(str(target["quantity"])).quantize(QTY)
        correction = (wanted - applied).quantize(QTY)
        if correction == 0:
            continue
        item = locked_items.get(item_id)
        if item is not None and item.location_id != consumption.location_id:
            item = None
        if item is None:
            warnings.append(f"Inventory item {item_id} is no longer available for Square consumption.")
            continue
        before = Decimal(str(item.current_on_hand or 0))
        after = (before + correction).quantize(QTY)
        movement_key = hashlib.sha1(f"{target['line'].line_uid}:{item_id}".encode("utf-8")).hexdigest()[:20]
        prior_count = InventoryMovement.query.filter(
            InventoryMovement.organization_id == organization.id,
            InventoryMovement.location_id == consumption.location_id,
            InventoryMovement.source_record_id == order.square_order_id,
            InventoryMovement.source_line_id.like(f"pos:{movement_key}:%"),
        ).count()
        movement = InventoryMovement(
            organization_id=organization.id,
            location_id=consumption.location_id,
            inventory_item_id=item.id,
            quantity_delta=correction,
            quantity_before=before,
            quantity_after=after,
            unit=item.stock_unit,
            source_type="square sale consumption" if correction < 0 else "square sale reversal",
            source_record_id=order.square_order_id,
            source_line_id=f"pos:{movement_key}:{prior_count + 1}",
            reason=f"Square order {order.square_order_id} recipe consumption",
            actor_user_id=None,
        )
        item.current_on_hand = after
        item.updated_at = _now()
        db.session.add(movement)
        consumption.applied_quantity = wanted
    return sorted(set(warnings))


def _sync_locations(connection: SquareConnection, token: str) -> dict[str, Any]:
    payload = _square_request("GET", "/v2/locations", token=token)
    locations = payload.get("locations") or []
    current_location_ids = [str(entry.get("id") or "").strip() for entry in locations if str(entry.get("id") or "").strip()]
    SquareLocation.query.filter_by(square_connection_id=connection.id).update({"status": "inactive"}, synchronize_session=False)
    persisted = 0
    for entry in locations:
        if _upsert_square_location(connection, entry) is not None:
            persisted += 1
    location_cursor = SquareSyncCursor.query.filter_by(square_connection_id=connection.id, cursor_key="locations").first()
    if location_cursor is None:
        location_cursor = SquareSyncCursor(square_connection_id=connection.id, cursor_key="locations", cursor_value="[]")
        db.session.add(location_cursor)
    location_cursor.cursor_value = json.dumps(current_location_ids)
    return {"locations": persisted, "squareLocationIds": current_location_ids}


def _default_catalog_mapping_status(object_type: str) -> str:
    normalized = object_type.upper()
    if normalized in {"ITEM", "ITEM_VARIATION"}:
        return "review_required"
    if normalized in {"CATEGORY", "MODIFIER", "MODIFIER_LIST", "TAX"}:
        return "preview_only"
    return "unmapped"


def _sync_catalog(connection: SquareConnection, token: str) -> dict[str, Any]:
    cursor = ""
    total = 0
    page_count = 0
    object_ids: list[str] = []
    while True:
        query = {"types": "ITEM,ITEM_VARIATION,CATEGORY,MODIFIER,MODIFIER_LIST,TAX", "include_deleted_objects": "true"}
        if cursor:
            query["cursor"] = cursor
        payload = _square_request("GET", "/v2/catalog/list?" + urlencode(query), token=token)
        objects = payload.get("objects") or []
        for entry in objects:
            object_id = str(entry.get("id") or "").strip()
            if not object_id:
                continue
            object_ids.append(object_id)
            catalog_object = SquareCatalogObject.query.filter_by(square_connection_id=connection.id, square_object_id=object_id).first()
            if catalog_object is None:
                catalog_object = SquareCatalogObject(square_connection_id=connection.id, square_object_id=object_id, object_type=str(entry.get("type") or ""), raw_payload_json=dict(entry))
                db.session.add(catalog_object)
            catalog_object.object_type = str(entry.get("type") or "")
            catalog_object.version = int(entry.get("version") or 0)
            catalog_object.is_deleted = bool(entry.get("is_deleted") or False)
            catalog_object.raw_payload_json = dict(entry)

            mapping = SquareCatalogMapping.query.filter_by(square_catalog_object_id=catalog_object.id, mapping_type="menu_item").first()
            if mapping is None:
                mapping = SquareCatalogMapping(
                    square_catalog_object=catalog_object,
                    mapping_type="menu_item",
                    flowtally_entity_type="",
                    flowtally_entity_id="",
                    status=_default_catalog_mapping_status(catalog_object.object_type),
                    mapped_by_user_id=None,
                )
                db.session.add(mapping)
            elif not mapping.flowtally_entity_id:
                mapping.status = _default_catalog_mapping_status(catalog_object.object_type)
            if catalog_object.object_type == "ITEM_VARIATION":
                _refresh_imported_menu_item(mapping, catalog_object)
            total += 1
        cursor = str(payload.get("cursor") or "")
        page_count += 1
        if not cursor:
            break
    if object_ids:
        SquareCatalogObject.query.filter(
            SquareCatalogObject.square_connection_id == connection.id,
            SquareCatalogObject.square_object_id.notin_(object_ids),
        ).update({"is_deleted": True}, synchronize_session=False)
    else:
        SquareCatalogObject.query.filter_by(square_connection_id=connection.id).update({"is_deleted": True}, synchronize_session=False)
    SquareSyncCursor.query.filter_by(square_connection_id=connection.id, cursor_key="catalog").delete()
    db.session.add(SquareSyncCursor(square_connection_id=connection.id, cursor_key="catalog", cursor_value=cursor))
    return {"objectCount": total, "pages": page_count, "squareObjectIds": object_ids}


def _order_summary_key(order_date: date, square_location_id: str) -> tuple[date, str]:
    return order_date, square_location_id


def _upsert_order(connection: SquareConnection, entry: dict[str, Any]) -> SquareOrder | None:
    order_id = str(entry.get("id") or "").strip()
    if not order_id:
        return None
    square_location_id = str(entry.get("location_id") or entry.get("locationId") or "").strip()
    currency = str((entry.get("total_money") or entry.get("totalMoney") or {}).get("currency") or "CAD")
    order = SquareOrder.query.filter_by(square_connection_id=connection.id, square_order_id=order_id).first()
    if order is None:
        order = SquareOrder(square_connection_id=connection.id, square_order_id=order_id)
        db.session.add(order)
    order.square_location_id = square_location_id
    order.restaurant_location_id = _infer_restaurant_location_id(connection, square_location_id)
    order.order_state = str(entry.get("state") or "").upper()
    order.currency = currency
    order_gross_money = entry.get("gross_sales_money") or entry.get("grossSalesMoney")
    order.gross_amount = _money_to_decimal(order_gross_money) if order_gross_money is not None else Decimal("0")
    order.discount_amount = _money_to_decimal(
        entry.get("total_discount_money")
        or entry.get("totalDiscountMoney")
        or entry.get("discount_money")
        or entry.get("discountMoney")
    )
    order.tax_amount = _money_to_decimal(
        entry.get("total_tax_money")
        or entry.get("totalTaxMoney")
        or entry.get("tax_money")
        or entry.get("taxMoney")
    )
    order.tip_amount = _money_to_decimal(
        entry.get("total_tip_money")
        or entry.get("totalTipMoney")
        or entry.get("tip_money")
        or entry.get("tipMoney")
    )
    order.refund_amount = _money_to_decimal(entry.get("refunded_money") or entry.get("refundedMoney"))
    order.net_amount = _money_to_decimal(entry.get("net_amount") or entry.get("netAmount") or entry.get("total_money") or entry.get("totalMoney"))
    order.ordered_at = _parse_iso_datetime(entry.get("created_at") or entry.get("createdAt"))
    order.closed_at = _parse_iso_datetime(entry.get("closed_at") or entry.get("closedAt"))
    explicit_cancelled_at = (
        entry.get("canceled_at")
        or entry.get("cancelled_at")
        or entry.get("canceledAt")
        or entry.get("cancelledAt")
    )
    order.cancelled_at = _parse_iso_datetime(explicit_cancelled_at)
    if order.cancelled_at is None and order.order_state in {"CANCELED", "CANCELLED"}:
        order.cancelled_at = _parse_iso_datetime(entry.get("updated_at") or entry.get("updatedAt"))
    order.refunded_at = _parse_iso_datetime(entry.get("refunded_at") or entry.get("refundedAt"))
    order.raw_payload_json = dict(entry)
    order.last_synced_at = _now()
    order.is_deleted = bool(entry.get("is_deleted") or False)

    existing_lines = {line.line_uid: line for line in order.lines}
    incoming_line_uids: set[str] = set()
    quantity_total = Decimal("0")
    line_count = 0
    for index, line_entry in enumerate(entry.get("line_items") or entry.get("lineItems") or []):
        line_uid = str(line_entry.get("uid") or line_entry.get("id") or f"{order_id}:{index}").strip()
        incoming_line_uids.add(line_uid)
        line = existing_lines.get(line_uid)
        if line is None:
            line = SquareOrderLine(order=order, line_uid=line_uid)
            db.session.add(line)
        line.line_index = index
        line.square_item_variation_id = str((line_entry.get("catalog_object_id") or line_entry.get("catalogObjectId") or line_entry.get("variation_id") or "")).strip()
        line.name = str(line_entry.get("name") or line_entry.get("display_name") or "")
        line.quantity = Decimal(str(line_entry.get("quantity") or 0))
        gross_money = line_entry.get("gross_sales_money") or line_entry.get("grossSalesMoney")
        if gross_money is None:
            base_money = line_entry.get("base_price_money") or line_entry.get("basePriceMoney")
            base_amount = _money_to_decimal(base_money)
            line.gross_amount = base_amount * Decimal(str(line.quantity or 0)) if base_money is not None else Decimal("0")
        else:
            line.gross_amount = _money_to_decimal(gross_money)
        line.discount_amount = _money_to_decimal(
            line_entry.get("total_discount_money")
            or line_entry.get("totalDiscountMoney")
            or line_entry.get("discount_money")
            or line_entry.get("discountMoney")
        )
        line.tax_amount = _money_to_decimal(
            line_entry.get("total_tax_money")
            or line_entry.get("totalTaxMoney")
            or line_entry.get("tax_money")
            or line_entry.get("taxMoney")
        )
        line.tip_amount = _money_to_decimal(line_entry.get("tip_money") or line_entry.get("tipMoney"))
        line.net_amount = _money_to_decimal(line_entry.get("total_money") or line_entry.get("totalMoney"))
        line.raw_payload_json = dict(line_entry)
        quantity_total += Decimal(str(line.quantity or 0))
        line_count += 1
    for line_uid, line in existing_lines.items():
        if line_uid not in incoming_line_uids:
            db.session.delete(line)
    order.item_quantity = quantity_total
    order.line_count = line_count
    if order_gross_money is None:
        order.gross_amount = sum((Decimal(str(line.gross_amount or 0)) for line in order.lines), Decimal("0"))
    return order


_FINALIZED_ORDER_STATE = "COMPLETED"
_CANCELLED_ORDER_STATES = {"CANCELED", "CANCELLED", "VOIDED", "REFUNDED"}


def _rebuild_daily_summaries(connection: SquareConnection, orders: list[SquareOrder]) -> None:
    """Recompute finalized sales metrics from the complete persisted order set."""
    aggregates: dict[tuple[date, str], dict[str, Any]] = defaultdict(
        lambda: {"gross": Decimal("0"), "discount": Decimal("0"), "tax": Decimal("0"), "tip": Decimal("0"), "refund": Decimal("0"), "net": Decimal("0"), "count": 0, "cancelled": 0, "currency": "CAD", "restaurant_location_id": None},
    )
    for order in orders:
        state = str(order.order_state or "").upper()
        if state not in {_FINALIZED_ORDER_STATE, *_CANCELLED_ORDER_STATES}:
            continue
        sale_source = order.closed_at or order.ordered_at or _now()
        sale_date = sale_source.date()
        aggregate = aggregates[_order_summary_key(sale_date, order.square_location_id)]
        aggregate["refund"] += Decimal(str(order.refund_amount or 0))
        aggregate["currency"] = order.currency or aggregate["currency"]
        aggregate["restaurant_location_id"] = order.restaurant_location_id
        if state in _CANCELLED_ORDER_STATES:
            aggregate["cancelled"] += 1
            continue
        aggregate["gross"] += Decimal(str(order.gross_amount or 0))
        aggregate["discount"] += Decimal(str(order.discount_amount or 0))
        aggregate["tax"] += Decimal(str(order.tax_amount or 0))
        aggregate["tip"] += Decimal(str(order.tip_amount or 0))
        aggregate["net"] += Decimal(str(order.net_amount or 0))
        aggregate["count"] += 1

    # Summaries are derived data: replace this connection's rows so state
    # transitions and date-limited syncs cannot leave stale totals behind.
    SquareDailySalesSummary.query.filter_by(square_connection_id=connection.id).delete(synchronize_session=False)
    for (sale_date, square_location_id), aggregate in aggregates.items():
        db.session.add(SquareDailySalesSummary(
            square_connection_id=connection.id,
            sale_date=sale_date,
            square_location_id=square_location_id,
            restaurant_location_id=aggregate["restaurant_location_id"],
            currency=aggregate["currency"],
            gross_amount=aggregate["gross"],
            discount_amount=aggregate["discount"],
            tax_amount=aggregate["tax"],
            tip_amount=aggregate["tip"],
            refund_amount=aggregate["refund"],
            net_amount=aggregate["net"],
            order_count=aggregate["count"],
            cancelled_order_count=aggregate["cancelled"],
            raw_payload_json={"saleDate": sale_date.isoformat(), "squareLocationId": square_location_id, "source": "square-orders-sync"},
        ))

def _sync_orders(organization: Organization, connection: SquareConnection, token: str, *, start_at: str, end_at: str, location_ids: list[str]) -> dict[str, Any]:
    cursor = ""
    order_count = 0
    pages = 0
    synced_orders: list[SquareOrder] = []
    sync_warnings: list[str] = []
    while True:
        payload = _square_request(
            "POST",
            "/v2/orders/search",
            token=token,
            payload={
                "location_ids": location_ids,
                "query": {
                    "filter": {
                        "date_time_filter": {
                            "created_at": {
                                "start_at": start_at,
                                "end_at": end_at,
                            }
                        }
                    },
                    "sort": {"sort_field": "CREATED_AT", "sort_order": "ASC"},
                },
                **({"cursor": cursor} if cursor else {}),
            },
        )
        orders = payload.get("orders") or []
        for entry in orders:
            order = _upsert_order(connection, entry)
            if order is not None:
                db.session.flush()
                consumption_warnings = _apply_square_order_inventory_consumption(organization, connection, order)
                if consumption_warnings:
                    sync_warnings.extend(consumption_warnings)
                synced_orders.append(order)
                order_count += 1
        cursor = str(payload.get("cursor") or "")
        pages += 1
        if not cursor:
            break
    SquareSyncCursor.query.filter_by(square_connection_id=connection.id, cursor_key="orders").delete()
    db.session.add(SquareSyncCursor(square_connection_id=connection.id, cursor_key="orders", cursor_value=cursor))
    _rebuild_daily_summaries(connection, SquareOrder.query.filter_by(square_connection_id=connection.id).all())
    return {"orderCount": order_count, "pages": pages, "cursor": cursor, "locationIds": location_ids, "inventoryWarnings": sorted(set(sync_warnings))}


def sync_square_orders_for_range(
    organization: Organization,
    connection: SquareConnection,
    *,
    start_at: datetime,
    end_at: datetime,
    location_ids: list[str] | None = None,
) -> dict[str, Any]:
    connection_id = connection.id
    organization_id = organization.id
    token = _connection_token(connection)
    current_location_ids = set(_current_square_location_ids(connection))
    requested_location_ids = [str(item) for item in (location_ids or []) if str(item).strip() and str(item) in current_location_ids]
    if not requested_location_ids:
        requested_location_ids = list(current_location_ids)
    if not requested_location_ids:
        raise RuntimeError("Sync Square locations before importing orders.")

    job = SquareSyncJob(square_connection_id=connection.id, job_type="orders", status="running", started_at=_now(), requested_at=_now())
    db.session.add(job)
    try:
        result = _sync_orders(
            organization,
            connection,
            token,
            start_at=start_at.isoformat().replace("+00:00", "Z"),
            end_at=end_at.isoformat().replace("+00:00", "Z"),
            location_ids=requested_location_ids,
        )
        _mark_square_sync_success(connection)
        job.status = "completed"
        job.completed_at = _now()
        # Record the exact imported window so consumers can prove a business date was covered (additive keys).
        result = {**result, "startAt": start_at.isoformat().replace("+00:00", "Z"), "endAt": end_at.isoformat().replace("+00:00", "Z")}
        job.cursor_json = result
        response_payload = {"connection": _serialize_connection(connection), "job": {"id": job.id, "status": job.status, "cursorJson": result}}
        actor_user_id = current_user.id
        db.session.commit()
        record_audit_event(
            event_type="square.orders_synced",
            entity_type="square_connection",
            entity_id=connection_id,
            organization_id=organization_id,
            actor_user_id=actor_user_id,
            metadata=result,
        )
        db.session.commit()
        return response_payload
    except Exception as exc:
        _persist_square_sync_failure(organization_id, connection_id, str(exc), job_type="orders")
        raise RuntimeError(f"Square order sync failed: {exc}") from exc


def _mapped_square_location_ids(connection: SquareConnection, restaurant_location_id: int | None) -> list[str]:
    """Return only the Square locations mapped to the requested restaurant."""
    query = (
        SquareLocation.query.join(SquareLocationMapping, SquareLocationMapping.square_location_id == SquareLocation.id)
        .filter(SquareLocation.square_connection_id == connection.id)
    )
    if restaurant_location_id is not None:
        query = query.filter(SquareLocationMapping.restaurant_location_id == restaurant_location_id)
    return [
        str(row.square_location_id)
        for row in query.all()
        if str(row.square_location_id or "").strip() and str(row.status or "").lower() not in {"inactive", "deleted"}
    ]


def _utc_datetime(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


def _last_square_order_activity_at(connection: SquareConnection, square_location_ids: set[str] | None = None) -> datetime | None:
    """Return the latest successful order-specific activity for this connection.

    Connection ``last_sync_at`` also changes for catalog/location work and is
    therefore deliberately excluded from sales freshness decisions.
    """
    latest: datetime | None = None
    order_jobs = (
        SquareSyncJob.query.filter_by(square_connection_id=connection.id, job_type="orders", status="completed")
        .filter(SquareSyncJob.completed_at.isnot(None))
        .order_by(SquareSyncJob.completed_at.desc(), SquareSyncJob.id.desc())
        .limit(50)
        .all()
    )
    for order_job in order_jobs:
        job_locations = {str(value) for value in (order_job.cursor_json or {}).get("locationIds", [])}
        if square_location_ids is not None and job_locations and not job_locations.intersection(square_location_ids):
            continue
        latest = _utc_datetime(order_job.completed_at)
        break
    order_events = (
        SquareWebhookEvent.query.filter_by(square_connection_id=connection.id, status="processed")
        .filter(SquareWebhookEvent.processed_at.isnot(None), SquareWebhookEvent.event_type.ilike("%order%"))
        .order_by(SquareWebhookEvent.processed_at.desc(), SquareWebhookEvent.id.desc())
        .limit(50)
        .all()
    )
    for order_event in order_events:
        if square_location_ids is not None:
            payload = order_event.raw_payload_json or {}
            data = payload.get("data") if isinstance(payload, dict) else {}
            obj = data.get("object") if isinstance(data, dict) else {}
            event_location_id = (obj.get("location_id") or obj.get("locationId")) if isinstance(obj, dict) else None
            if not event_location_id:
                order_id = (obj.get("id") if isinstance(obj, dict) else None) or (data.get("id") if isinstance(data, dict) else None)
                if order_id:
                    persisted_order = SquareOrder.query.filter_by(
                        square_connection_id=connection.id,
                        square_order_id=str(order_id),
                    ).first()
                    event_location_id = persisted_order.square_location_id if persisted_order is not None else None
            # A partial webhook without a resolvable persisted order cannot
            # prove freshness for any particular mapped location.
            if not event_location_id or str(event_location_id) not in square_location_ids:
                continue
        event_time = _utc_datetime(order_event.processed_at)
        if event_time is not None and (latest is None or event_time > latest):
            latest = event_time
        break
    return latest


def _order_refresh_lock(connection_id: int) -> threading.Lock:
    with _order_refresh_locks_guard:
        return _order_refresh_locks.setdefault(connection_id, threading.Lock())


def ensure_square_orders_fresh(
    organization: Organization,
    connection: SquareConnection | None,
    *,
    start_at: datetime,
    end_at: datetime,
    restaurant_location_id: int | None,
) -> dict[str, Any]:
    """Keep trusted local sales current without making users run a sync job."""
    if connection is None or connection.status != "connected":
        return {"state": "disconnected", "refreshed": False}
    if not connection.access_token_ciphertext:
        return {"state": "stale", "refreshed": False, "reason": "No active Square token."}
    location_ids = _mapped_square_location_ids(connection, restaurant_location_id)
    if not location_ids:
        return {"state": "attention", "refreshed": False, "reason": "No mapped Square location."}
    now = _now()
    mapped_square_location_ids = set(location_ids)
    last_order_activity = _last_square_order_activity_at(connection, mapped_square_location_ids)
    if last_order_activity is not None and last_order_activity >= now - timedelta(seconds=SQUARE_ORDER_FRESHNESS_SECONDS):
        return {"state": "current", "refreshed": False, "lastUpdatedAt": last_order_activity.isoformat()}
    lock = _order_refresh_lock(connection.id)
    if not lock.acquire(blocking=False):
        return {"state": "refreshing", "refreshed": False}
    try:
        # Re-check after taking the lock so a request arriving just after a
        # successful refresh does not issue a second provider call.
        now = _now()
        last_order_activity = _last_square_order_activity_at(connection, mapped_square_location_ids)
        if last_order_activity is not None and last_order_activity >= now - timedelta(seconds=SQUARE_ORDER_FRESHNESS_SECONDS):
            return {"state": "current", "refreshed": False, "lastUpdatedAt": last_order_activity.isoformat()}
        running_job = (
            SquareSyncJob.query.filter_by(square_connection_id=connection.id, job_type="orders", status="running")
            .filter(SquareSyncJob.requested_at.isnot(None), SquareSyncJob.requested_at >= now - timedelta(seconds=SQUARE_ORDER_FRESHNESS_SECONDS))
            .order_by(SquareSyncJob.requested_at.desc(), SquareSyncJob.id.desc())
            .first()
        )
        if running_job is not None:
            return {"state": "refreshing", "refreshed": False}
        result = sync_square_orders_for_range(organization, connection, start_at=start_at, end_at=end_at, location_ids=location_ids)
        return {"state": "current", "refreshed": True, "lastUpdatedAt": _now().isoformat(), "result": result}
    except RuntimeError:
        return {"state": "temporarily_unavailable", "refreshed": False}
    finally:
        lock.release()


def _ensure_connection_and_access(organization_id: int) -> tuple[Organization | None, SquareConnection | None, tuple[dict[str, Any], int] | None]:
    organization = Organization.query.filter_by(id=organization_id).first()
    if organization is None:
        return None, None, json_error("Organization not found.", 404)
    permission_error = _require_org_access(organization)
    if permission_error is not None:
        return organization, None, permission_error
    return organization, _ensure_connection(organization), None


def _mark_square_sync_success(connection: SquareConnection) -> None:
    """Persist the active connection state for the latest successful sync."""
    connection.last_sync_at = _now()
    connection.sync_status = "idle"
    connection.sync_error = ""


def _persist_square_sync_failure(organization_id: int, connection_id: int, error_message: str, *, job_type: str | None = None) -> None:
    """Record sync failure state in a fresh tenant-scoped transaction."""
    db.session.rollback()
    safe_error = error_message if len(error_message) <= 240 and "Square request failed." not in error_message else "Square synchronization failed."
    try:
        apply_request_tenant_context(organization_id=organization_id)
        connection = SquareConnection.query.filter_by(id=connection_id, organization_id=organization_id).first()
        if connection is None:
            db.session.rollback()
            return
        connection.sync_status = "error"
        connection.sync_error = safe_error
        if job_type:
            db.session.add(
                SquareSyncJob(
                    square_connection_id=connection_id,
                    job_type=job_type,
                    status="failed",
                    requested_at=_now(),
                    started_at=_now(),
                    completed_at=_now(),
                    error_message=safe_error,
                )
            )
        db.session.commit()
    except Exception:
        db.session.rollback()


def _synthetic_demo_read_allowed(connection: SquareConnection) -> bool:
    """Allow database-backed Square reads for the isolated synthetic demo only."""
    if square_enabled() or not current_app.config.get("FLOWTALLY_DEMO_READ_ONLY") or not current_app.config.get("FLOWTALLY_DEMO_ISOLATED"):
        return False
    expected = str(current_app.config.get("FLOWTALLY_DEMO_DATABASE_NAME") or "").strip().lower()
    if not expected:
        return False
    try:
        current_database = str(db.session.execute(text("SELECT current_database()")).scalar() or "").strip().lower()
    except Exception:
        current_database = os.path.basename(str(db.engine.url.database or "").strip()).lower()
    return (
        current_database == expected
        and str(connection.environment or "").strip().lower() == "demo"
        and not connection.access_token_ciphertext
        and not connection.refresh_token_ciphertext
    )


def _square_read_allowed(connection: SquareConnection) -> bool:
    return square_enabled() or _synthetic_demo_read_allowed(connection)


def _square_feature_error(organization: Organization, module_key: str, message: str) -> tuple[dict[str, Any], int] | None:
    if organization_has_enabled_module(organization.id, module_key):
        return None
    return json_error(message, 403, errors={"module": module_key})


def _require_usage_modules(organization: Organization) -> tuple[dict[str, Any], int] | None:
    square_error = _square_feature_error(
        organization,
        "SQUARE_INTEGRATION",
        "Square integration is not enabled for this organization yet.",
    )
    if square_error is not None:
        return square_error
    menu_costing_error = _square_feature_error(
        organization,
        "MENU_COSTING",
        "Menu costing is required before usage variance can be calculated.",
    )
    if menu_costing_error is not None:
        return menu_costing_error
    return None


def _parse_location_id_from_request() -> int | None:
    raw_location_id = request.args.get("locationId")
    if raw_location_id in {None, ""}:
        return None
    try:
        return int(raw_location_id)
    except (TypeError, ValueError):
        return None


def _parse_org_id_from_payload() -> int | None:
    payload = request.get_json(silent=True) or {}
    raw_org_id = request.args.get("organizationId") or payload.get("organizationId")
    if raw_org_id in {None, ""}:
        return None
    try:
        return int(raw_org_id)
    except (TypeError, ValueError):
        return None


@bp.get("/api/integrations/square/start")
@login_required
def start_square_oauth():
    if not square_enabled():
        return json_error("Square is not enabled.", 404)
    organization = _organization_from_request()
    if organization is None:
        return json_error("Organization not found.", 404)
    permission_error = _require_org_access(organization)
    if permission_error is not None:
        return permission_error
    state = secrets.token_urlsafe(24)
    _save_oauth_context(
        state=state,
        organization_id=organization.id,
        user_id=current_user.id,
        expires_at=(_now() + timedelta(seconds=SQUARE_OAUTH_STATE_TTL_SECONDS)).isoformat(),
    )
    return redirect(_square_authorize_url(state=state, organization_id=organization.id), code=302)


@bp.get("/api/integrations/square/callback")
@login_required
def square_callback():
    if not square_enabled():
        return json_error("Square is not enabled.", 404)
    query_state = str(request.args.get("state") or "").strip()
    code = str(request.args.get("code") or "").strip()
    error = str(request.args.get("error") or "").strip()
    if error:
        context = _load_oauth_context()
        _clear_oauth_context()
        organization_id = int(context.get("organization_id") or 0) or None
        _log_square_event(stage="oauth_provider_denied", organization_id=organization_id, error_types=("authorization_denied",))
        return _oauth_failure_redirect(organization_id, "square_authorization_denied")
    context = _load_oauth_context()
    if not query_state or not code or context.get("state") != query_state:
        _clear_oauth_context()
        return json_error("Square state validation failed.", 400)
    expires_at = context.get("expires_at")
    if not expires_at or _parse_iso_datetime(expires_at) is None or _parse_iso_datetime(expires_at) < _now():
        _clear_oauth_context()
        return json_error("Square authorization session expired.", 400)
    if context.get("user_id") != current_user.id:
        _clear_oauth_context()
        return json_error("Square authorization was started by a different user.", 403)
    organization = Organization.query.filter_by(id=int(context.get("organization_id") or 0)).first()
    if organization is None:
        _clear_oauth_context()
        return json_error("Organization not found.", 404)
    permission_error = _require_org_access(organization)
    if permission_error is not None:
        return permission_error
    try:
        token_payload = _exchange_token(code)
    except Exception as exc:
        _clear_oauth_context()
        _log_square_event(
            stage="oauth_callback",
            organization_id=organization.id,
            status_code=getattr(exc, "status_code", None),
            error_types=getattr(exc, "error_types", ("token_exchange_failed",)),
            request_id=getattr(exc, "request_id", None),
        )
        return _oauth_failure_redirect(organization.id, _safe_square_error_code(exc, "square_token_exchange_failed"))

    connection = _ensure_connection(organization)
    _upsert_connection_tokens(connection, token_payload)
    db.session.flush()
    organization_id = organization.id
    connection_id = connection.id
    actor_user_id = current_user.id
    merchant_id = str(connection.square_merchant_id or "")
    try:
        token = decrypt_square_secret(connection.access_token_ciphertext)
        location_summary = _sync_locations(connection, token)
        catalog_summary = _sync_catalog(connection, token)
        _mark_square_sync_success(connection)
        record_audit_event(
            event_type="square.oauth.connected",
            entity_type="square_connection",
            entity_id=connection_id,
            organization_id=organization_id,
            actor_user_id=actor_user_id,
            metadata={"merchantId": merchant_id, "locationSummary": location_summary, "catalogSummary": catalog_summary},
        )
        db.session.commit()
    except Exception as exc:
        _persist_square_sync_failure(organization_id, connection_id, str(exc), job_type="catalog")
        _log_square_event(
            stage="oauth_initial_sync",
            organization_id=organization_id,
            connection_id=connection_id,
            status_code=getattr(exc, "status_code", None),
            error_types=getattr(exc, "error_types", ("initial_sync_failed",)),
            request_id=getattr(exc, "request_id", None),
        )
        _clear_oauth_context()
        return _oauth_failure_redirect(organization_id, _safe_square_error_code(exc, "square_sync_failed"))

    _clear_oauth_context()
    return redirect(f"{_frontend_origin()}/app/square?organizationId={organization_id}&connected=1", code=302)


@bp.get("/api/integrations/square/status")
@login_required
def square_status():
    organization = _organization_from_request()
    if organization is None:
        return json_error("Organization not found.", 404)
    permission_error = _require_org_access(organization)
    if permission_error is not None:
        return permission_error
    connection = _ensure_connection(organization)
    if not _square_read_allowed(connection):
        return json_error("Square is not enabled.", 403)
    return jsonify({"connection": _serialize_connection(connection)}), 200


@bp.post("/api/integrations/square/disconnect")
@login_required
def square_disconnect():
    organization = _organization_from_request()
    if organization is None:
        return json_error("Organization not found.", 404)
    permission_error = _require_org_access(organization)
    if permission_error is not None:
        return permission_error
    connection = _ensure_connection(organization)
    connection.status = "disconnected"
    connection.revoked_at = _now()
    connection.access_token_ciphertext = ""
    connection.refresh_token_ciphertext = ""
    connection.sync_status = "disconnected"
    connection.sync_error = ""
    record_audit_event(
        event_type="square.oauth.disconnected",
        entity_type="square_connection",
        entity_id=connection.id,
        organization_id=organization.id,
        actor_user_id=current_user.id,
    )
    response_payload = {"connection": _serialize_connection(connection)}
    db.session.commit()
    return jsonify(response_payload), 200


@bp.post("/api/integrations/square/locations/sync")
@login_required
def square_sync_locations():
    org_id = _parse_org_id_from_payload()
    if org_id is None:
        return json_error("Organization id is required.", 400)
    organization, connection, error = _ensure_connection_and_access(org_id)
    if error is not None:
        return error
    assert organization is not None and connection is not None
    connection_id = connection.id
    organization_id = organization.id
    try:
        token = _connection_token(connection)
    except Exception as exc:
        return json_error(str(exc), 409)
    job = SquareSyncJob(square_connection_id=connection.id, job_type="locations", status="running", started_at=_now(), requested_at=_now())
    db.session.add(job)
    try:
        result = _sync_locations(connection, token)
        _mark_square_sync_success(connection)
        job.status = "completed"
        job.completed_at = _now()
        job.cursor_json = result
        response_payload = {"connection": _serialize_connection(connection), "job": {"id": job.id, "status": job.status, "cursorJson": result}}
        actor_user_id = current_user.id
        db.session.commit()
        record_audit_event(
            event_type="square.locations_synced",
            entity_type="square_connection",
            entity_id=connection_id,
            organization_id=organization_id,
            actor_user_id=actor_user_id,
            metadata=result,
        )
        db.session.commit()
        return jsonify(response_payload), 200
    except Exception as exc:
        _persist_square_sync_failure(organization_id, connection_id, str(exc), job_type="locations")
        return json_error(f"Square location sync failed: {exc}", 400)


@bp.post("/api/integrations/square/catalog/sync")
@login_required
def square_sync_catalog():
    org_id = _parse_org_id_from_payload()
    if org_id is None:
        return json_error("Organization id is required.", 400)
    organization, connection, error = _ensure_connection_and_access(org_id)
    if error is not None:
        return error
    assert organization is not None and connection is not None
    connection_id = connection.id
    organization_id = organization.id
    try:
        token = _connection_token(connection)
    except Exception as exc:
        return json_error(str(exc), 409)
    job = SquareSyncJob(square_connection_id=connection.id, job_type="catalog", status="running", started_at=_now(), requested_at=_now())
    db.session.add(job)
    try:
        result = _sync_catalog(connection, token)
        _mark_square_sync_success(connection)
        job.status = "completed"
        job.completed_at = _now()
        job.cursor_json = result
        response_payload = {"connection": _serialize_connection(connection), "job": {"id": job.id, "status": job.status, "cursorJson": result}}
        actor_user_id = current_user.id
        db.session.commit()
        record_audit_event(
            event_type="square.catalog_synced",
            entity_type="square_connection",
            entity_id=connection_id,
            organization_id=organization_id,
            actor_user_id=actor_user_id,
            metadata=result,
        )
        db.session.commit()
        return jsonify(response_payload), 200
    except Exception as exc:
        _persist_square_sync_failure(organization_id, connection_id, str(exc), job_type="catalog")
        return json_error(f"Square catalog sync failed: {exc}", 400)


@bp.post("/api/integrations/square/orders/sync")
@login_required
def square_sync_orders():
    payload = request.get_json(silent=True) or {}
    org_id = _parse_org_id_from_payload()
    if org_id is None:
        return json_error("Organization id is required.", 400)
    start_at = str(payload.get("startAt") or "").strip()
    end_at = str(payload.get("endAt") or "").strip()
    if not start_at or not end_at:
        return json_error("Start and end timestamps are required.", 400)
    organization, connection, error = _ensure_connection_and_access(org_id)
    if error is not None:
        return error
    assert organization is not None and connection is not None
    location_ids = [str(item) for item in payload.get("locationIds") or [] if str(item).strip()]
    try:
        start_at_dt = datetime.fromisoformat(start_at.replace("Z", "+00:00"))
        end_at_dt = datetime.fromisoformat(end_at.replace("Z", "+00:00"))
    except ValueError:
        return json_error("Start and end timestamps must be valid ISO datetimes.", 400)
    try:
        result = sync_square_orders_for_range(
            organization,
            connection,
            start_at=start_at_dt,
            end_at=end_at_dt,
            location_ids=location_ids,
        )
        return jsonify(result), 200
    except RuntimeError as exc:
        return json_error(str(exc), 400)


@bp.post("/api/integrations/square/location-mappings")
@login_required
def square_location_mapping():
    payload = request.get_json(silent=True) or {}
    try:
        organization_id = int(payload.get("organizationId"))
        square_location_id = int(payload.get("squareLocationId"))
        restaurant_location_id = int(payload.get("restaurantLocationId"))
    except (TypeError, ValueError):
        return json_error("Organization, Square location, and restaurant location ids are required.", 400)
    organization, connection, error = _ensure_connection_and_access(organization_id)
    if error is not None:
        return error
    assert organization is not None and connection is not None
    square_location = SquareLocation.query.filter_by(id=square_location_id, square_connection_id=connection.id).first()
    restaurant_location = RestaurantLocation.query.filter_by(id=restaurant_location_id, organization_id=organization.id).first()
    if square_location is None:
        return json_error("Square location not found.", 404)
    if restaurant_location is None:
        return json_error("Restaurant location not found.", 404)
    lock_location_for_provider_change(restaurant_location.id, organization.id)
    other_provider = other_active_provider(restaurant_location.id, organization.id, PosProvider.SQUARE)
    if other_provider is not None:
        return json_error(provider_conflict_message(other_provider), 409)
    mapping = SquareLocationMapping.query.filter_by(square_location_id=square_location.id).first()
    if mapping is None:
        mapping = SquareLocationMapping(square_location_id=square_location.id, restaurant_location_id=restaurant_location_id, mapped_by_user_id=current_user.id)
        db.session.add(mapping)
    else:
        mapping.restaurant_location_id = restaurant_location_id
        mapping.mapped_by_user_id = current_user.id
        mapping.mapped_at = _now()
    db.session.flush()
    record_audit_event(
        event_type="square.location_mapped",
        entity_type="square_location_mapping",
        entity_id=mapping.id,
        organization_id=organization.id,
        actor_user_id=current_user.id,
        metadata={"squareLocationId": square_location.square_location_id, "restaurantLocationId": restaurant_location_id},
    )
    response_payload = {"connection": _serialize_connection(connection)}
    db.session.commit()
    return jsonify(response_payload), 200


@bp.get("/api/integrations/square/catalog/mappings")
@login_required
def square_catalog_mappings():
    organization = _organization_from_request()
    if organization is None:
        return json_error("Organization not found.", 404)
    permission_error = _require_org_access(organization)
    if permission_error is not None:
        return permission_error
    connection = _ensure_connection(organization)
    if not _square_read_allowed(connection):
        return json_error("Square is not enabled.", 403)
    square_error = _square_feature_error(organization, "SQUARE_INTEGRATION", "Square integration is not enabled for this organization yet.")
    if square_error is not None:
        return square_error
    location_id = _parse_location_id_from_request()
    if location_id is not None:
        location = RestaurantLocation.query.filter_by(id=location_id, organization_id=organization.id).first()
        if location is None:
            return json_error("Restaurant location not found.", 404)
    else:
        location = None
    summary = _square_mapping_summary(organization, connection, location_id=location.id if location else None)
    return (
        jsonify(
            {
                "connection": _serialize_connection(connection),
                "menuItems": summary["menuItems"],
                "mappings": summary["mappings"],
                "unmappedVariations": summary["unmappedVariations"],
                "mappingCoverage": summary["mappingCoverage"],
            }
        ),
        200,
    )


def _square_menu_import_context(payload: dict[str, Any] | None = None):
    payload = payload or {}
    try:
        organization_id = int(payload.get("organizationId") or request.args.get("organizationId"))
        location_id = int(payload.get("locationId") or request.args.get("locationId"))
    except (TypeError, ValueError):
        return None, None, None, json_error("Organization and location ids are required.", 400)
    organization, connection, error = _ensure_connection_and_access(organization_id)
    if error is not None:
        return None, None, None, error
    assert organization is not None and connection is not None
    module_error = _require_usage_modules(organization)
    if module_error is not None:
        return None, None, None, module_error
    location = RestaurantLocation.query.filter_by(id=location_id, organization_id=organization.id).first()
    if location is None:
        return None, None, None, json_error("Restaurant location not found.", 404)
    return organization, connection, location, None


@bp.get("/api/integrations/square/catalog/menu-import")
@login_required
def preview_square_menu_import():
    organization, connection, location, error = _square_menu_import_context()
    if error is not None:
        return error
    assert organization is not None and connection is not None and location is not None
    if not _square_read_allowed(connection):
        return json_error("Square is not enabled.", 403)
    rows = _square_menu_import_rows(organization, connection, location)
    return jsonify({"locationId": location.id, "summary": _square_menu_import_summary(rows), "entries": rows}), 200


@bp.post("/api/integrations/square/catalog/menu-import")
@login_required
def import_square_menu():
    payload = request.get_json(silent=True) or {}
    organization, connection, location, error = _square_menu_import_context(payload)
    if error is not None:
        return error
    assert organization is not None and connection is not None and location is not None
    rows = _square_menu_import_rows(organization, connection, location)
    imported = 0
    existing = 0
    conflicts = 0
    inactive = 0
    for row in rows:
        if row["state"] == "inactive":
            inactive += 1
            continue
        catalog_object = SquareCatalogObject.query.filter_by(id=row["squareCatalogObjectId"], square_connection_id=connection.id).first()
        mapping = SquareCatalogMapping.query.filter_by(square_catalog_object_id=row["squareCatalogObjectId"], mapping_type="menu_item").first()
        if catalog_object is None or mapping is None:
            conflicts += 1
            continue
        if row["state"] in {"mapped", "recipe_needed"}:
            menu_item = MenuItem.query.filter_by(id=row["menuItemId"], organization_id=organization.id, location_id=location.id).first()
            if menu_item is not None and mapping.status == "imported_recipe_needed":
                menu_item.name = row["name"]
                menu_item.normalized_name = _menu_normalized_name(row["name"])
                menu_item.category = row["category"]
                menu_item.selling_price = Decimal(str(row["sellingPrice"]))
                menu_item.active = True
            existing += 1
            continue
        if row["state"] == "conflict":
            mapping.status = "conflict"
            conflicts += 1
            continue
        menu_item = MenuItem(
            organization_id=organization.id,
            location_id=location.id,
            recipe_id=None,
            name=row["name"],
            normalized_name=_menu_normalized_name(row["name"]),
            category=row["category"],
            selling_price=Decimal(str(row["sellingPrice"])),
            active=True,
            notes=f"Imported from Square variation {catalog_object.square_object_id}.",
            created_by_user_id=current_user.id,
            updated_by_user_id=current_user.id,
        )
        db.session.add(menu_item)
        db.session.flush()
        mapping.flowtally_entity_type = "menu_item"
        mapping.flowtally_entity_id = str(menu_item.id)
        mapping.status = "imported_recipe_needed"
        mapping.mapped_by_user_id = current_user.id
        record_audit_event(
            event_type="square.menu_item_imported",
            entity_type="menu_item",
            entity_id=menu_item.id,
            organization_id=organization.id,
            location_id=location.id,
            actor_user_id=current_user.id,
            metadata={"squareObjectId": catalog_object.square_object_id, "parentName": row["parentName"]},
        )
        imported += 1
    db.session.commit()
    result_rows = _square_menu_import_rows(organization, connection, location)
    return jsonify({
        "locationId": location.id,
        "result": {"new": imported, "alreadyImported": existing, "mapped": sum(1 for row in result_rows if row["state"] == "mapped"), "recipeNeeded": sum(1 for row in result_rows if row["state"] == "recipe_needed"), "inactive": inactive, "conflicts": conflicts},
        "entries": result_rows,
    }), 200


@bp.post("/api/integrations/square/catalog/mappings")
@login_required
def square_catalog_mapping():
    payload = request.get_json(silent=True) or {}
    try:
        organization_id = int(payload.get("organizationId"))
        square_catalog_object_id = int(payload.get("squareCatalogObjectId"))
    except (TypeError, ValueError):
        return json_error("Organization and catalog object ids are required.", 400)
    mapping_type = str(payload.get("mappingType") or "menu_item").strip() or "menu_item"
    flowtally_entity_type = str(payload.get("flowtallyEntityType") or "").strip()
    flowtally_entity_id = str(payload.get("flowtallyEntityId") or "").strip()
    status = str(payload.get("status") or "mapped").strip() or "mapped"
    organization, connection, error = _ensure_connection_and_access(organization_id)
    if error is not None:
        return error
    assert organization is not None and connection is not None
    catalog_object = SquareCatalogObject.query.filter_by(id=square_catalog_object_id, square_connection_id=connection.id).first()
    if catalog_object is None:
        return json_error("Square catalog object not found.", 404)
    if catalog_object.is_deleted:
        return json_error("Square catalog object is not current.", 409)
    if catalog_object.object_type != "ITEM_VARIATION":
        return json_error("Only Square item variations can be mapped to Flowtally menu items.", 400)
    if flowtally_entity_type and flowtally_entity_type != "menu_item":
        return json_error("Square catalog variations can only map to a Flowtally menu item.", 400)
    if flowtally_entity_id:
        menu_item = MenuItem.query.filter_by(id=int(flowtally_entity_id), organization_id=organization.id).first()
        if menu_item is None:
            return json_error("Flowtally menu item not found.", 404)
        if location := _parse_location_id_from_request():
            if menu_item.location_id != location:
                return json_error("Menu item must belong to the selected location.", 400)
    mapping = SquareCatalogMapping.query.filter_by(square_catalog_object_id=catalog_object.id, mapping_type=mapping_type).first()
    if mapping is None:
        mapping = SquareCatalogMapping(square_catalog_object_id=catalog_object.id, mapping_type=mapping_type, flowtally_entity_type=flowtally_entity_type, flowtally_entity_id=flowtally_entity_id, status=status, mapped_by_user_id=current_user.id)
        db.session.add(mapping)
    else:
        mapping.flowtally_entity_type = flowtally_entity_type
        mapping.flowtally_entity_id = flowtally_entity_id
        mapping.status = status
        mapping.mapped_by_user_id = current_user.id
    db.session.flush()
    record_audit_event(
        event_type="square.catalog_mapped",
        entity_type="square_catalog_mapping",
        entity_id=mapping.id,
        organization_id=organization.id,
        actor_user_id=current_user.id,
        metadata={"squareObjectId": catalog_object.square_object_id, "mappingType": mapping_type, "status": status},
    )
    response_payload = {"connection": _serialize_connection(connection)}
    db.session.commit()
    return jsonify(response_payload), 200


@bp.delete("/api/integrations/square/catalog/mappings/<int:mapping_id>")
@login_required
def square_catalog_mapping_delete(mapping_id: int):
    organization = _organization_from_request()
    if organization is None:
        return json_error("Organization not found.", 404)
    permission_error = _require_org_access(organization)
    if permission_error is not None:
        return permission_error
    square_error = _square_feature_error(organization, "SQUARE_INTEGRATION", "Square integration is not enabled for this organization yet.")
    if square_error is not None:
        return square_error
    connection = _ensure_connection(organization)
    mapping = (
        SquareCatalogMapping.query.join(SquareCatalogObject, SquareCatalogMapping.square_catalog_object_id == SquareCatalogObject.id)
        .filter(
            SquareCatalogMapping.id == mapping_id,
            SquareCatalogObject.square_connection_id == connection.id,
            SquareCatalogObject.object_type == "ITEM_VARIATION",
            SquareCatalogMapping.mapping_type == "menu_item",
        )
        .first()
    )
    if mapping is None:
        return json_error("Mapping not found.", 404)
    mapping.flowtally_entity_type = ""
    mapping.flowtally_entity_id = ""
    mapping.status = "unmapped"
    mapping.mapped_by_user_id = current_user.id
    db.session.commit()
    return jsonify({"connection": _serialize_connection(connection)}), 200


@bp.get("/api/integrations/square/usage")
@login_required
def square_usage():
    organization = _organization_from_request()
    if organization is None:
        return json_error("Organization not found.", 404)
    permission_error = _require_org_access(organization)
    if permission_error is not None:
        return permission_error
    connection = _ensure_connection(organization)
    if not _square_read_allowed(connection):
        return json_error("Square is not enabled.", 403)
    module_error = _require_usage_modules(organization)
    if module_error is not None:
        return module_error
    location_id = _parse_location_id_from_request()
    if location_id is not None:
        location = RestaurantLocation.query.filter_by(id=location_id, organization_id=organization.id).first()
        if location is None:
            return json_error("Restaurant location not found.", 404)
    else:
        location = None
    start_at_raw = str(request.args.get("startAt") or "").strip()
    end_at_raw = str(request.args.get("endAt") or "").strip()
    if not start_at_raw or not end_at_raw:
        return json_error("Start and end timestamps are required.", 400)
    start_at = _parse_iso_datetime(start_at_raw)
    end_at = _parse_iso_datetime(end_at_raw)
    if start_at is None or end_at is None:
        return json_error("Start and end timestamps must be valid ISO datetimes.", 400)
    if end_at < start_at:
        return json_error("End time must be after start time.", 400)
    freshness = ensure_square_orders_fresh(
        organization,
        connection,
        start_at=start_at,
        end_at=end_at,
        restaurant_location_id=location.id if location else None,
    )
    mapping_summary = _square_mapping_summary(organization, connection, location_id=location.id if location else None)
    usage_report = _build_square_usage_report(organization, connection, location=location, start_at=start_at, end_at=end_at)
    return (
        jsonify(
            {
                "connection": _serialize_connection(connection),
                "menuItems": mapping_summary["menuItems"],
                "mappings": mapping_summary["mappings"],
                "unmappedVariations": mapping_summary["unmappedVariations"],
                "mappingCoverage": mapping_summary["mappingCoverage"],
                "freshness": freshness,
                "usage": usage_report,
            }
        ),
        200,
    )


def _apply_webhook_event(connection: SquareConnection, payload: dict[str, Any]) -> dict[str, Any]:
    event_type = str(payload.get("type") or payload.get("event_type") or "").strip()
    data = payload.get("data") or {}
    if not isinstance(data, dict):
        data = {}
    if "order" in event_type.lower():
        order_payload = data.get("object") or data.get("order") or data
        if isinstance(order_payload, dict):
            order_id = str(order_payload.get("id") or data.get("id") or "").strip()
            if order_id and "line_items" not in order_payload and "lineItems" not in order_payload:
                canonical = _square_request("GET", f"/v2/orders/{order_id}", token=_connection_token(connection))
                order_payload = canonical.get("order") if isinstance(canonical, dict) else None
            if not isinstance(order_payload, dict):
                raise RuntimeError("Square order webhook did not include a readable order.")
            order = _upsert_order(connection, order_payload)
            if order is not None:
                db.session.flush()
                organization = Organization.query.filter_by(id=connection.organization_id).first()
                if organization is not None:
                    _apply_square_order_inventory_consumption(organization, connection, order)
            _rebuild_daily_summaries(connection, [order for order in SquareOrder.query.filter_by(square_connection_id=connection.id).all()])
    elif "catalog" in event_type.lower():
        catalog_payload = data.get("object") or data.get("catalog_object") or data
        if isinstance(catalog_payload, dict):
            _sync_catalog_object_from_webhook(connection, catalog_payload)
    return {"handled": event_type or "unknown"}


def _sync_catalog_object_from_webhook(connection: SquareConnection, entry: dict[str, Any]) -> None:
    object_id = str(entry.get("id") or "").strip()
    if not object_id:
        return
    catalog_object = SquareCatalogObject.query.filter_by(square_connection_id=connection.id, square_object_id=object_id).first()
    if catalog_object is None:
        catalog_object = SquareCatalogObject(square_connection_id=connection.id, square_object_id=object_id, object_type=str(entry.get("type") or ""), raw_payload_json=dict(entry))
        db.session.add(catalog_object)
    catalog_object.object_type = str(entry.get("type") or "")
    catalog_object.version = int(entry.get("version") or 0)
    catalog_object.is_deleted = bool(entry.get("is_deleted") or False)
    catalog_object.raw_payload_json = dict(entry)


@csrf.exempt
@bp.post("/api/integrations/square/webhooks")
def square_webhooks():
    raw_body = request.get_data(cache=True, as_text=False)
    signature = request.headers.get("x-square-hmacsha256-signature") or request.headers.get("x-square-signature") or ""
    if not verify_square_webhook_signature(
        raw_body=raw_body,
        notification_url=str(current_app.config.get("SQUARE_WEBHOOK_NOTIFICATION_URL") or request.url),
        signature_header=signature,
        signature_key=str(current_app.config.get("SQUARE_WEBHOOK_SIGNATURE_KEY") or ""),
    ):
        return json_error("Invalid Square webhook signature.", 403)
    try:
        payload = json.loads(raw_body.decode("utf-8"))
    except Exception:
        return json_error("Webhook body was not valid JSON.", 400)
    if not isinstance(payload, dict):
        return json_error("Webhook body was not valid JSON.", 400)
    merchant_id = str(payload.get("merchant_id") or payload.get("merchantId") or "").strip()
    event_id = str(payload.get("event_id") or payload.get("eventId") or payload.get("id") or "").strip()
    event_type = str(payload.get("type") or payload.get("eventType") or "").strip()
    connection = SquareConnection.query.filter_by(square_merchant_id=merchant_id).first()
    if connection is None:
        return json_error("Square connection not found.", 404)
    duplicate = SquareWebhookEvent.query.filter_by(square_connection_id=connection.id, event_id=event_id).first()
    if duplicate is not None:
        duplicate.status = "duplicate"
        db.session.commit()
        return jsonify({"ok": True, "duplicate": True}), 200
    event = SquareWebhookEvent(
        square_connection_id=connection.id,
        event_id=event_id or secrets.token_hex(16),
        event_type=event_type or "unknown",
        status="received",
        raw_payload_json=payload,
    )
    db.session.add(event)
    try:
        result = _apply_webhook_event(connection, payload)
        connection.last_sync_at = _now()
        connection.sync_status = "webhook_received"
        event.status = "processed"
        event.processed_at = _now()
        record_audit_event(
            event_type="square.webhook_processed",
            entity_type="square_webhook_event",
            entity_id=event.event_id,
            organization_id=connection.organization_id,
            actor_user_id=current_user.id if current_user.is_authenticated else None,
            metadata={"eventType": event.event_type, **result},
        )
        db.session.commit()
    except Exception as exc:
        event.status = "failed"
        event.error_message = str(exc)
        connection.sync_status = "error"
        connection.sync_error = str(exc)
        db.session.commit()
        return json_error(f"Square webhook processing failed: {exc}", 400)
    return jsonify({"ok": True}), 200
