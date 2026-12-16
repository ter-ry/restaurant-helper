"""Provider-neutral Usage & Variance contract (#439), SQLite acceptance.

Hand-computed fixture (America/Toronto, UTC-4 in August). Window = 2026-08-08 (04:00Z .. 04:00Z next day).
Latte: 0.018 kg beans + 0.25 L milk per drink; 10 lattes -> beans 0.1800 kg, milk 2.5000 L theoretical.
Counts: beans opening 5.0000 kg (08-07 12:00Z), closing 4.7000 kg (08-09 03:00Z), no other movements
-> actual 5.0 - 4.7 = 0.3000 kg; variance 0.3000 - 0.1800 = 0.1200 kg = 66.7 %.
"""
from __future__ import annotations

from datetime import datetime, timezone
from decimal import Decimal
from uuid import uuid4

import pytest

from backend.extensions import db
from backend.models import (
    AuditEvent, CloverConnection, CloverLocationMapping, CloverShadowOrder, CloverShadowOrderLine,
    CloverShadowOrderLineInventoryConsumption, InventoryItem, InventoryMovement, MenuItem, Recipe, RecipeIngredient,
    RestaurantLocation, SquareCatalogMapping, SquareCatalogObject, SquareConnection, SquareLocation,
    SquareLocationMapping, SquareOrder, SquareOrderLine, StockCountSession, StockCountSessionLine, User,
)
from backend.seed import LOCAL_OWNER_EMAIL
from backend.tests.conftest import make_operational_organization
from backend.tests.test_menu_costing_api import login, select_org
from backend.tests.test_square_integration import configure_square

MODULES = ("PURCHASES", "INVENTORY", "REPORTING", "STOCK_COUNTS", "MENU_COSTING", "SQUARE_INTEGRATION")
Q = {"startDate": "2026-08-08", "endDate": "2026-08-08"}
IN_WINDOW = datetime(2026, 8, 8, 16, 0, tzinfo=timezone.utc)


def _cafe(name="UV Cafe", modules=MODULES, role="owner"):
    owner = User.query.filter_by(email=LOCAL_OWNER_EMAIL).first()
    org = make_operational_organization(owner, name=f"{name} {uuid4().hex[:6]}", location_name="Queen", enabled_modules=modules, role=role)
    loc = RestaurantLocation.query.filter_by(organization_id=org.id).first()
    beans = InventoryItem(organization_id=org.id, location_id=loc.id, name="Espresso Beans", normalized_name=f"b-{uuid4().hex[:6]}", stock_unit="kg", current_on_hand=Decimal("5"), average_unit_cost=Decimal("18"))
    milk = InventoryItem(organization_id=org.id, location_id=loc.id, name="Whole Milk", normalized_name=f"m-{uuid4().hex[:6]}", stock_unit="L", current_on_hand=Decimal("50"), average_unit_cost=Decimal("1.6"))
    db.session.add_all([beans, milk])
    recipe = Recipe(organization_id=org.id, location_id=loc.id, name="Latte", normalized_name=f"l-{uuid4().hex[:6]}", yield_quantity=Decimal("1"))
    db.session.add(recipe)
    db.session.flush()
    db.session.add_all([
        RecipeIngredient(organization_id=org.id, recipe_id=recipe.id, inventory_item_id=beans.id, quantity_required=Decimal("0.018"), unit="kg"),
        RecipeIngredient(organization_id=org.id, recipe_id=recipe.id, inventory_item_id=milk.id, quantity_required=Decimal("0.25"), unit="L"),
    ])
    menu = MenuItem(organization_id=org.id, location_id=loc.id, recipe_id=recipe.id, name="Latte", normalized_name=f"l-{uuid4().hex[:6]}", selling_price=Decimal("5"))
    db.session.add(menu)
    db.session.commit()
    return org, loc, beans, milk, menu


def _square(org, loc, menu, *, lattes="10", extra_unmapped="0", ordered_at=IN_WINDOW):
    conn = SquareConnection(organization_id=org.id, environment="sandbox", square_merchant_id="m", status="connected", sync_status="idle")
    db.session.add(conn)
    db.session.flush()
    sq = SquareLocation(square_connection_id=conn.id, square_location_id="LOC-1", name="Front", status="active", raw_payload_json={"id": "LOC-1"})
    db.session.add(sq)
    db.session.flush()
    db.session.add(SquareLocationMapping(square_location_id=sq.id, restaurant_location_id=loc.id))
    var = SquareCatalogObject(square_connection_id=conn.id, square_object_id="VAR-L", object_type="ITEM_VARIATION", version=1, is_deleted=False, raw_payload_json={"id": "VAR-L"})
    db.session.add(var)
    db.session.flush()
    db.session.add(SquareCatalogMapping(square_catalog_object_id=var.id, mapping_type="menu_item", flowtally_entity_type="menu_item", flowtally_entity_id=str(menu.id), status="mapped"))
    for idx, (variation, qty) in enumerate([("VAR-L", lattes), ("VAR-UNKNOWN", extra_unmapped)]):
        if Decimal(qty) == 0:
            continue
        order = SquareOrder(square_connection_id=conn.id, square_order_id=f"O-{idx}", square_location_id="LOC-1", restaurant_location_id=loc.id, order_state="COMPLETED", currency="CAD",
                            gross_amount=Decimal("0"), discount_amount=Decimal("0"), tax_amount=Decimal("0"), tip_amount=Decimal("0"), refund_amount=Decimal("0"), net_amount=Decimal("0"),
                            item_quantity=Decimal(qty), line_count=1, ordered_at=ordered_at, closed_at=ordered_at, raw_payload_json={})
        db.session.add(order)
        db.session.flush()
        db.session.add(SquareOrderLine(order=order, line_uid=f"l{idx}", line_index=0, square_item_variation_id=variation, name="Latte", quantity=Decimal(qty), gross_amount=Decimal("0"),
                                       discount_amount=Decimal("0"), tax_amount=Decimal("0"), tip_amount=Decimal("0"), net_amount=Decimal("0"), raw_payload_json={}))
    db.session.commit()
    return conn


def _counts(org, loc, item, opening, closing, *, opened_at=datetime(2026, 8, 8, 2, 0, tzinfo=timezone.utc), closed_at=datetime(2026, 8, 9, 3, 0, tzinfo=timezone.utc)):
    for completed, qty in ((opened_at, opening), (closed_at, closing)):
        s = StockCountSession(organization_id=org.id, location_id=loc.id, status="Completed", completed_at=completed)
        db.session.add(s)
        db.session.flush()
        db.session.add(StockCountSessionLine(session_id=s.id, inventory_item_id=item.id, line_index=0, item_name_snapshot=item.name, stock_unit_snapshot=item.stock_unit,
                                             expected_quantity=Decimal(qty), counted_quantity=Decimal(qty), resulting_quantity=Decimal(qty), status="counted"))
    db.session.commit()


def _clover(org, loc, *, status="connected", with_mapping=True):
    conn = CloverConnection(organization_id=org.id, environment="sandbox", merchant_id=f"m-{uuid4().hex[:5]}", status=status, access_token_ciphertext="x")
    db.session.add(conn)
    db.session.flush()
    if with_mapping:
        db.session.add(CloverLocationMapping(clover_connection_id=conn.id, organization_id=org.id, restaurant_location_id=loc.id, clover_merchant_id=conn.merchant_id))
    db.session.commit()
    return conn


def _clover_sale(org, loc, conn, item, qty="0.1800", *, closed=IN_WINDOW, status="paid", raw=None):
    order = CloverShadowOrder(organization_id=org.id, clover_connection_id=conn.id, restaurant_location_id=loc.id, clover_merchant_id=conn.merchant_id, clover_order_id=f"c-{uuid4().hex[:6]}",
                              normalized_status=status, requires_review=False, source_closed_at=closed, raw_payload_json=raw or {})
    db.session.add(order)
    db.session.flush()
    line = CloverShadowOrderLine(organization_id=org.id, restaurant_location_id=loc.id, shadow_order_id=order.id, clover_line_item_id=f"cl-{uuid4().hex[:6]}", clover_item_id="i", name="Latte",
                                 quantity=Decimal("10"), mapping_status="mapped",
                                 recipe_preview_json={"flowtallyMenuItemName": "Latte", "ingredients": [{"inventoryItemId": item.id, "quantity": qty, "unit": item.stock_unit, "name": item.name}]})
    db.session.add(line)
    db.session.flush()
    db.session.add(CloverShadowOrderLineInventoryConsumption(organization_id=org.id, location_id=loc.id, clover_shadow_order_line_id=line.id, inventory_item_id=item.id,
                                                             applied_quantity=-Decimal(qty), unit_cost_snapshot=Decimal("18")))
    db.session.commit()


def _get(client, loc, **extra):
    return client.get("/api/pilot/usage-variance", query_string={"locationId": loc.id, **Q, **extra})


def _row(body, name):
    return next(r for r in body["rows"] if r["name"] == name)


@pytest.fixture()
def session(app, client):
    configure_square(app)
    app.config["CLOVER_ENABLED"] = True
    login(client)
    return client


def test_square_verified_theoretical_without_counts_has_no_variance(session):
    org, loc, beans, milk, menu = _cafe()
    _square(org, loc, menu)
    select_org(session, org.id)
    body = _get(session, loc).get_json()
    assert (body["status"], body["provider"], body["coverage"]["state"]) == ("ok", "square", "verified")
    assert _row(body, "Espresso Beans")["theoreticalUsage"] == "0.1800"
    assert _row(body, "Whole Milk")["theoreticalUsage"] == "2.5000"
    bean = _row(body, "Espresso Beans")
    assert bean["actualUsage"] is None and bean["variance"] is None and bean["varianceUnavailableReason"] == "needs_two_completed_counts"
    # kg and L are never merged into one total
    assert {t["unit"]: t["theoreticalUsage"] for t in body["totalsByUnit"]} == {"kg": "0.1800", "L": "2.5000"} and body["mixedUnits"] is True


def test_square_variance_computed_only_with_two_counts_and_verified_coverage(session):
    org, loc, beans, milk, menu = _cafe()
    _square(org, loc, menu)
    _counts(org, loc, beans, "5.0000", "4.7000")
    select_org(session, org.id)
    bean = _row(_get(session, loc).get_json(), "Espresso Beans")
    assert (bean["actualUsage"], bean["variance"], bean["variancePercent"]) == ("0.3000", "0.1200", "66.7")
    assert bean["countBasis"]["openingCountSessionId"] != bean["countBasis"]["closingCountSessionId"]


def test_square_variance_withheld_when_count_interval_is_wider_than_window(session):
    org, loc, beans, milk, menu = _cafe()
    _square(org, loc, menu)
    # opening count 10 days before the one-day window, closing count at the window end: actual spans ~11 days, theoretical 1 day
    _counts(org, loc, beans, "5.0000", "4.7000", opened_at=datetime(2026, 7, 29, 12, 0, tzinfo=timezone.utc))
    select_org(session, org.id)
    body = _get(session, loc).get_json()
    bean = _row(body, "Espresso Beans")
    assert bean["actualUsage"] == "0.3000" and bean["countBasis"]["openingCountSessionId"] is not None
    assert bean["variance"] is None and bean["variancePercent"] is None and bean["varianceUnavailableReason"] == "count_interval_differs_from_window"
    assert {t["unit"]: t["variance"] for t in body["totalsByUnit"]}["kg"] is None


def test_square_partial_coverage_suppresses_variance_but_keeps_actual(session):
    org, loc, beans, milk, menu = _cafe()
    _square(org, loc, menu, extra_unmapped="4")
    _counts(org, loc, beans, "5.0000", "4.7000")
    select_org(session, org.id)
    body = _get(session, loc).get_json()
    assert body["coverage"]["state"] == "partial" and body["coverage"]["excludedUnits"] == "4.0000"
    assert any(e["reason"] == "needs_mapping" for e in body["coverage"]["exceptions"])
    bean = _row(body, "Espresso Beans")
    assert bean["actualUsage"] == "0.3000" and bean["variance"] is None and bean["varianceUnavailableReason"] == "theoretical_usage_incomplete"


def test_no_orders_is_not_a_verified_zero(session):
    org, loc, beans, milk, menu = _cafe()
    _square(org, loc, menu, lattes="0", extra_unmapped="0")
    select_org(session, org.id)
    body = _get(session, loc).get_json()
    assert body["status"] == "ok" and body["coverage"]["state"] == "no_sales_recorded" and body["rows"] == []


def test_orders_outside_the_location_day_are_excluded(session):
    org, loc, beans, milk, menu = _cafe()
    _square(org, loc, menu, ordered_at=datetime(2026, 8, 9, 4, 30, tzinfo=timezone.utc))  # 00:30 local on the 9th
    select_org(session, org.id)
    assert _get(session, loc).get_json()["coverage"]["state"] == "no_sales_recorded"


def test_clover_ledger_usage_and_variance_parity(session):
    org, loc, beans, milk, menu = _cafe(modules=("PURCHASES", "INVENTORY", "REPORTING", "STOCK_COUNTS", "MENU_COSTING"))
    conn = _clover(org, loc)
    _clover_sale(org, loc, conn, beans)
    _counts(org, loc, beans, "5.0000", "4.7000")
    select_org(session, org.id)
    body = _get(session, loc).get_json()
    assert (body["status"], body["provider"], body["coverage"]["state"]) == ("ok", "clover", "verified")
    bean = _row(body, "Espresso Beans")
    assert (bean["theoreticalUsage"], bean["actualUsage"], bean["variance"], bean["variancePercent"]) == ("0.1800", "0.3000", "0.1200", "66.7")


def test_clover_variance_withheld_when_count_interval_is_wider_than_window(session):
    org, loc, beans, milk, menu = _cafe(modules=("PURCHASES", "INVENTORY", "REPORTING", "STOCK_COUNTS", "MENU_COSTING"))
    conn = _clover(org, loc)
    _clover_sale(org, loc, conn, beans)
    _counts(org, loc, beans, "5.0000", "4.7000", opened_at=datetime(2026, 7, 29, 12, 0, tzinfo=timezone.utc))
    select_org(session, org.id)
    bean = _row(_get(session, loc).get_json(), "Espresso Beans")
    assert bean["actualUsage"] == "0.3000" and bean["variance"] is None and bean["varianceUnavailableReason"] == "count_interval_differs_from_window"


def test_clover_refunded_order_makes_coverage_partial_without_variance(session):
    org, loc, beans, milk, menu = _cafe(modules=("PURCHASES", "INVENTORY", "REPORTING", "STOCK_COUNTS", "MENU_COSTING"))
    conn = _clover(org, loc)
    _clover_sale(org, loc, conn, beans)
    _clover_sale(org, loc, conn, beans, raw={"refunds": [{"id": "r"}]})
    _counts(org, loc, beans, "5.0000", "4.7000")
    select_org(session, org.id)
    body = _get(session, loc).get_json()
    assert body["coverage"]["state"] == "partial" and {"reason": "refund_present", "count": 1} in body["coverage"]["exceptions"]
    assert _row(body, "Espresso Beans")["variance"] is None


def test_clover_day_boundary_uses_location_timezone(session):
    org, loc, beans, milk, menu = _cafe(modules=("PURCHASES", "INVENTORY", "REPORTING", "STOCK_COUNTS", "MENU_COSTING"))
    conn = _clover(org, loc)
    _clover_sale(org, loc, conn, beans, closed=datetime(2026, 8, 9, 3, 30, tzinfo=timezone.utc))   # 23:30 local, in the 8th
    _clover_sale(org, loc, conn, beans, closed=datetime(2026, 8, 9, 4, 30, tzinfo=timezone.utc))   # 00:30 local, the 9th
    select_org(session, org.id)
    assert _row(_get(session, loc).get_json(), "Espresso Beans")["theoreticalUsage"] == "0.1800"


def test_clover_flag_off_or_disconnected_fails_closed(session, app):
    org, loc, beans, milk, menu = _cafe(modules=("PURCHASES", "INVENTORY", "REPORTING", "STOCK_COUNTS", "MENU_COSTING"))
    conn = _clover(org, loc)
    _clover_sale(org, loc, conn, beans)
    select_org(session, org.id)
    app.config["CLOVER_ENABLED"] = False
    body = _get(session, loc).get_json()
    assert (body["status"], body["reason"], body["rows"]) == ("unavailable", "clover_disabled", [])
    app.config["CLOVER_ENABLED"] = True
    conn.status = "revoked"
    db.session.commit()
    body = _get(session, loc).get_json()
    assert body["status"] == "unconnected" and body["rows"] == []


def test_both_providers_active_is_a_conflict_with_no_figures(session):
    org, loc, beans, milk, menu = _cafe()
    _square(org, loc, menu)
    _clover(org, loc)
    select_org(session, org.id)
    body = _get(session, loc).get_json()
    assert body["status"] == "conflict" and sorted(body["activeProviders"]) == ["clover", "square"] and body["rows"] == [] and body["provider"] is None


def test_unconnected_location(session):
    org, loc, *_ = _cafe()
    select_org(session, org.id)
    body = _get(session, loc).get_json()
    assert body["status"] == "unconnected" and body["rows"] == []


def test_module_and_square_flag_denials(session, app):
    org, loc, beans, milk, menu = _cafe(modules=("PURCHASES", "INVENTORY", "REPORTING", "STOCK_COUNTS", "SQUARE_INTEGRATION"))
    _square(org, loc, menu)
    select_org(session, org.id)
    assert _get(session, loc).get_json()["reason"] == "module_disabled:MENU_COSTING"
    org2, loc2, _b, _m, menu2 = _cafe(modules=("PURCHASES", "INVENTORY", "REPORTING", "STOCK_COUNTS", "MENU_COSTING"))
    _square(org2, loc2, menu2)
    select_org(session, org2.id)
    assert _get(session, loc2).get_json()["reason"] == "module_disabled:SQUARE_INTEGRATION"
    org3, loc3, _b, _m, menu3 = _cafe()
    _square(org3, loc3, menu3)
    select_org(session, org3.id)
    app.config["SQUARE_ENABLED"] = False
    assert _get(session, loc3).get_json()["reason"] == "square_unavailable"


def test_cross_tenant_location_denied_and_manager_allowed(session):
    org, loc, *_ = _cafe()
    other, other_loc, *_ = _cafe("Other")
    select_org(session, org.id)
    assert _get(session, other_loc).status_code == 404
    mgr_org, mgr_loc, *_ = _cafe("Mgr", role="manager")
    select_org(session, mgr_org.id)
    assert _get(session, mgr_loc).status_code == 200  # same operational.read set as Reports


def test_invalid_periods_and_missing_dates(session):
    org, loc, *_ = _cafe()
    select_org(session, org.id)
    assert session.get("/api/pilot/usage-variance", query_string={"locationId": loc.id}).status_code == 400
    assert _get(session, loc, startDate="2026-08-09", endDate="2026-08-08").get_json()["reason"] == "invalid_period"
    assert _get(session, loc, startDate="2026-01-01", endDate="2026-08-08").get_json()["reason"] == "period_too_long"


def test_read_only_no_import_no_writes(session, monkeypatch):
    org, loc, beans, milk, menu = _cafe()
    _square(org, loc, menu)
    select_org(session, org.id)

    def boom(*a, **k):
        raise AssertionError("usage-variance must never trigger a live Square import")

    monkeypatch.setattr("backend.square_integration.ensure_square_orders_fresh", boom)
    before = (InventoryMovement.query.count(), AuditEvent.query.count(), SquareOrder.query.count(), beans.current_on_hand)
    assert _get(session, loc).status_code == 200
    db.session.expire_all()
    assert (InventoryMovement.query.count(), AuditEvent.query.count(), SquareOrder.query.count(), InventoryItem.query.get(beans.id).current_on_hand) == before


def test_legacy_square_usage_route_still_registered(app):
    assert any(r.rule == "/api/integrations/square/usage" for r in app.url_map.iter_rules())


def test_square_order_at_next_day_midnight_is_not_double_counted(session):
    org, loc, beans, milk, menu = _cafe()
    _square(org, loc, menu, ordered_at=datetime(2026, 8, 9, 4, 0, tzinfo=timezone.utc))  # exactly 00:00 local on the 9th
    select_org(session, org.id)
    assert _get(session, loc).get_json()["coverage"]["state"] == "no_sales_recorded"
    nxt = _get(session, loc, startDate="2026-08-09", endDate="2026-08-09").get_json()
    assert _row(nxt, "Espresso Beans")["theoreticalUsage"] == "0.1800"


def test_square_empty_recipe_or_skipped_ingredient_is_never_verified(session):
    org, loc, beans, milk, menu = _cafe()
    _square(org, loc, menu)
    _counts(org, loc, beans, "5.0000", "4.7000")
    ing = RecipeIngredient.query.filter_by(inventory_item_id=milk.id).first()
    ing.unit = "mL"  # unit mismatch -> ingredient skipped by the canonical resolver
    db.session.commit()
    select_org(session, org.id)
    body = _get(session, loc).get_json()
    assert body["coverage"]["state"] == "partial" and any(e["reason"] == "recipe_ingredients_incomplete" for e in body["coverage"]["exceptions"])
    assert (body["coverage"]["soldUnits"], body["coverage"]["calculableSoldUnits"], body["coverage"]["excludedUnits"]) == ("10.0000", "0.0000", "10.0000")
    assert _row(body, "Espresso Beans")["variance"] is None
    RecipeIngredient.query.filter_by(recipe_id=menu.recipe_id).delete()
    db.session.commit()
    assert _get(session, loc).get_json()["coverage"]["state"] == "partial"


def test_clover_sold_units_include_unmapped_sales(session):
    org, loc, beans, milk, menu = _cafe(modules=("PURCHASES", "INVENTORY", "REPORTING", "STOCK_COUNTS", "MENU_COSTING"))
    conn = _clover(org, loc)
    _clover_sale(org, loc, conn, beans)  # 10 covered drinks
    order = CloverShadowOrder.query.first()
    db.session.add(CloverShadowOrderLine(organization_id=org.id, restaurant_location_id=loc.id, shadow_order_id=order.id, clover_line_item_id="u1", clover_item_id="x", name="Mystery",
                                         quantity=Decimal("4"), mapping_status="unmapped", recipe_preview_json={}))
    db.session.commit()
    select_org(session, org.id)
    cov = _get(session, loc).get_json()["coverage"]
    assert cov["state"] == "partial" and cov["soldUnits"] == "14.0000" and cov["calculableSoldUnits"] is None


# ---- count-interval tolerance (owner authorization 2026-12-16): window 2026-08-08 = 04:00Z .. 04:00Z next day ----
def _both(session, kind):
    mods = MODULES if kind == "square" else ("PURCHASES", "INVENTORY", "REPORTING", "STOCK_COUNTS", "MENU_COSTING")
    org, loc, beans, milk, menu = _cafe(modules=mods)
    if kind == "square":
        _square(org, loc, menu)
    else:
        _clover_sale(org, loc, _clover(org, loc), beans)
    return org, loc, beans


def _bean(session, org, loc, **q):
    select_org(session, org.id)
    body = _get(session, loc, **q).get_json()
    return body, _row(body, "Espresso Beans")


@pytest.mark.parametrize("kind", ["square", "clover"])
def test_counts_exactly_at_window_edges_give_numeric_variance(session, kind):
    org, loc, beans = _both(session, kind)
    _counts(org, loc, beans, "5.0000", "4.7000", opened_at=datetime(2026, 8, 8, 4, 0, tzinfo=timezone.utc), closed_at=datetime(2026, 8, 9, 4, 0, tzinfo=timezone.utc))
    body, bean = _bean(session, org, loc)
    assert (bean["variance"], bean["varianceUnavailableReason"]) == ("0.1200", None)
    assert {t["unit"]: t["variance"] for t in body["totalsByUnit"]}["kg"] == "0.1200"


@pytest.mark.parametrize("kind", ["square", "clover"])
def test_opening_count_just_outside_tolerance_withholds_variance(session, kind):
    org, loc, beans = _both(session, kind)
    # 6h + 1 min before the start: the interval is nearly 30h for a 24h window
    _counts(org, loc, beans, "5.0000", "4.7000", opened_at=datetime(2026, 8, 7, 21, 59, tzinfo=timezone.utc))
    body, bean = _bean(session, org, loc)
    assert bean["actualUsage"] == "0.3000" and bean["variance"] is None and bean["variancePercent"] is None
    assert bean["varianceUnavailableReason"] == "count_interval_differs_from_window"
    assert {t["unit"]: t["variance"] for t in body["totalsByUnit"]}["kg"] is None


@pytest.mark.parametrize("kind", ["square", "clover"])
def test_nearly_double_length_interval_withholds_variance(session, kind):
    org, loc, beans = _both(session, kind)
    _counts(org, loc, beans, "5.0000", "4.7000", opened_at=datetime(2026, 8, 7, 5, 0, tzinfo=timezone.utc))  # 23h before start -> ~47h interval
    body, bean = _bean(session, org, loc)
    assert bean["variance"] is None and bean["varianceUnavailableReason"] == "count_interval_differs_from_window"
    assert bean["countBasis"]["openingCountSessionId"] is not None and bean["actualUsage"] == "0.3000"


@pytest.mark.parametrize("kind", ["square", "clover"])
def test_interval_covering_only_part_of_a_two_day_window_withholds_variance(session, kind):
    org, loc, beans = _both(session, kind)
    # window 08-08..08-09; counts bracket only the first day (closing 25h before the window end)
    _counts(org, loc, beans, "5.0000", "4.7000", opened_at=datetime(2026, 8, 8, 3, 0, tzinfo=timezone.utc), closed_at=datetime(2026, 8, 9, 3, 0, tzinfo=timezone.utc))
    body, bean = _bean(session, org, loc, endDate="2026-08-09")
    assert bean["variance"] is None and bean["varianceUnavailableReason"] == "count_interval_differs_from_window"
    # the same counts are valid for the one-day window they actually bracket
    _, one = _bean(session, org, loc)
    assert one["variance"] == "0.1200"


@pytest.mark.parametrize("kind", ["square", "clover"])
def test_single_count_or_no_counts_never_reports_interval_reason(session, kind):
    org, loc, beans = _both(session, kind)
    s = StockCountSession(organization_id=org.id, location_id=loc.id, status="Completed", completed_at=datetime(2026, 8, 8, 3, 0, tzinfo=timezone.utc))
    db.session.add(s)
    db.session.flush()
    db.session.add(StockCountSessionLine(session_id=s.id, inventory_item_id=beans.id, line_index=0, item_name_snapshot=beans.name, stock_unit_snapshot="kg",
                                         expected_quantity=Decimal("5"), counted_quantity=Decimal("5"), resulting_quantity=Decimal("5"), status="counted"))
    db.session.commit()
    _, bean = _bean(session, org, loc)
    assert bean["actualUsage"] is None and bean["varianceUnavailableReason"] == "needs_two_completed_counts"


def test_interval_rule_handles_dst_days_and_tolerance_edges():
    from zoneinfo import ZoneInfo
    from backend.usage_variance import _interval_matches_window

    def window(day, days=1):
        tz = ZoneInfo("America/Toronto")
        a = datetime(day.year, day.month, day.day, tzinfo=tz).astimezone(timezone.utc)
        e = datetime.combine(day + __import__("datetime").timedelta(days=days), datetime.min.time(), tzinfo=tz).astimezone(timezone.utc)
        return a, e

    def basis(o, c):
        return {"openingCountCompletedAt": o.isoformat(), "closingCountCompletedAt": c.isoformat()}

    from datetime import date, timedelta
    for day, hours in ((date(2026, 3, 8), 23), (date(2026, 11, 1), 25), (date(2026, 8, 8), 24)):
        a, e = window(day)
        assert (e - a) == timedelta(hours=hours)
        assert _interval_matches_window(basis(a, e), a, e)  # exact local midnights
        assert _interval_matches_window(basis(a - timedelta(hours=6), e - timedelta(hours=6)), a, e)  # tolerance edges
        assert not _interval_matches_window(basis(a - timedelta(hours=6, minutes=1), e), a, e)
        assert not _interval_matches_window(basis(a, e - timedelta(hours=6, minutes=1)), a, e)
        assert not _interval_matches_window(basis(a - timedelta(hours=24), a), a, e)  # previous-day-only interval
        assert not _interval_matches_window(basis(a - timedelta(hours=23), e), a, e)  # ~double length
    assert not _interval_matches_window({"openingCountCompletedAt": None, "closingCountCompletedAt": None}, *window(date(2026, 8, 8)))


def test_partial_coverage_takes_precedence_over_interval_reason(session):
    org, loc, beans, milk, menu = _cafe()
    _square(org, loc, menu, extra_unmapped="4")
    _counts(org, loc, beans, "5.0000", "4.7000", opened_at=datetime(2026, 7, 29, 12, 0, tzinfo=timezone.utc))
    select_org(session, org.id)
    assert _row(_get(session, loc).get_json(), "Espresso Beans")["varianceUnavailableReason"] == "theoretical_usage_incomplete"
