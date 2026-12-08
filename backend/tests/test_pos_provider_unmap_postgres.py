"""PostgreSQL forced-RLS safety evidence for the legacy dual-provider recovery path (#430).

Covers the existing owner-only, location-scoped Clover unmap (DELETE /api/integrations/clover/location-mapping)
against a location that already has Clover shadow-order history, ledger movements, a frozen Daily Close, a Square
mapping and a second location, plus the read-only per-location provider status contract
(GET /api/pilot/pos/location-status).  Disposable database only; the provider catalog client is never called for
the unmap and is stubbed for the single remap check.  In GitHub Actions a missing PostgreSQL configuration fails.
"""
from __future__ import annotations

import os
import threading
from datetime import date, datetime, timezone
from decimal import Decimal
from types import SimpleNamespace
from uuid import uuid4

import pytest
from cryptography.fernet import Fernet

from backend.extensions import db
from backend.models import (
    AuditEvent,
    CloverConnection,
    CloverLocationMapping,
    CloverMenuMapping,
    CloverShadowOrder,
    CloverShadowOrderLine,
    CloverShadowOrderLineInventoryConsumption,
    DailyCloseSession,
    InventoryItem,
    InventoryMovement,
    MenuItem,
    OrganizationMembership,
    OrganizationModule,
    RestaurantLocation,
    SquareConnection,
    SquareLocation,
    SquareLocationMapping,
    User,
)
from backend.tests.test_postgres_rls import (  # noqa: F401  (postgres_app is a fixture)
    POSTGRES_URL,
    _create_org,
    _login_owner,
    _login_user,
    _seed_admin_fixture,
    postgres_app,
)

IN_GITHUB_ACTIONS = os.environ.get("GITHUB_ACTIONS") == "true"
pytestmark = pytest.mark.skipif(
    not POSTGRES_URL.startswith("postgres") and not IN_GITHUB_ACTIONS,
    reason="PostgreSQL test database is not configured.",
)

BASE = "http://127.0.0.1:5001"
PASSWORD = "PosRecovery123!"
MODULES = ("INVENTORY", "REPORTING", "MENU_COSTING", "SQUARE_INTEGRATION", "DAILY_CLOSE")


def _csrf(client) -> dict:
    return {"X-CSRFToken": client.get("/api/auth/csrf", base_url=BASE).get_json()["csrfToken"]}


def _configure(app, allowed):
    app.config.update({
        "CLOVER_ENABLED": True, "CLOVER_ENVIRONMENT": "sandbox", "CLOVER_ALLOWED_ORGANIZATION_IDS": list(allowed),
        "CLOVER_CLIENT_ID": "c", "CLOVER_CLIENT_SECRET": "s", "CLOVER_REDIRECT_URI": "http://127.0.0.1/cb",
        "CLOVER_MAPPING_ENABLED": True, "INTEGRATION_ENCRYPTION_KEY": Fernet.generate_key().decode(),
    })


def _unmap(client, org_id, location_id):
    return client.delete("/api/integrations/clover/location-mapping", query_string={"organizationId": org_id, "locationId": location_id}, headers=_csrf(client), base_url=BASE)


def _status(client, location_id=None):
    qs = {} if location_id is None else {"locationId": location_id}
    return client.get("/api/pilot/pos/location-status", query_string=qs, base_url=BASE)


def _select(client, org_id, location_id):
    assert client.post("/api/organizations/select", json={"organizationId": org_id}, headers=_csrf(client), base_url=BASE).status_code == 200
    assert client.post("/api/locations/select", json={"locationId": location_id}, headers=_csrf(client), base_url=BASE).status_code == 200


def _seed() -> dict:
    """Two tenants. Tenant A's main site is a legacy conflict (Square + Clover, history everywhere); its annex is Clover-only."""

    def _seed_all():
        owner_a = User.query.order_by(User.id).first()
        owner_b = User(email=f"pos-b-{uuid4().hex[:8]}@example.com", is_active=True)
        owner_b.set_password(PASSWORD)
        manager_a = User(email=f"pos-mgr-{uuid4().hex[:8]}@example.com", is_active=True)
        manager_a.set_password(PASSWORD)
        db.session.add_all([owner_b, manager_a])
        db.session.flush()
        org_a = _create_org(owner_a, f"POS Recovery A {uuid4().hex[:6]}")
        org_b = _create_org(owner_b, f"POS Recovery B {uuid4().hex[:6]}")
        db.session.add(OrganizationMembership(user=manager_a, organization=org_a, role="manager"))
        out = {"owner_b_email": owner_b.email, "manager_email": manager_a.email, "org_a": org_a.id, "org_b": org_b.id}
        for key, org in (("a", org_a), ("b", org_b)):
            for module in MODULES:
                db.session.add(OrganizationModule(organization_id=org.id, module_key=module, status="ENABLED"))
            main = RestaurantLocation.query.filter_by(organization_id=org.id).one()
            annex = RestaurantLocation(organization_id=org.id, name=f"{org.name} Annex", address_line1="9 Annex St", city="Toronto", region="ON", postal_code="M5V 2B2", country="Canada", timezone="America/Toronto")
            db.session.add(annex)
            clover = CloverConnection(organization_id=org.id, environment="sandbox", merchant_id=f"m-{uuid4().hex[:6]}", status="connected", access_token_ciphertext="x")
            square = SquareConnection(organization_id=org.id, status="connected", square_merchant_id=f"sq-{uuid4().hex[:6]}")
            db.session.add_all([clover, square])
            db.session.flush()
            sq_loc = SquareLocation(square_connection_id=square.id, square_location_id=f"SQ-{uuid4().hex[:6]}", name="Main")
            db.session.add(sq_loc)
            db.session.flush()
            db.session.add(SquareLocationMapping(square_location_id=sq_loc.id, restaurant_location_id=main.id))
            for loc in (main, annex):
                db.session.add(CloverLocationMapping(clover_connection_id=clover.id, organization_id=org.id, restaurant_location_id=loc.id, clover_merchant_id=clover.merchant_id, clover_location_id=f"CL-{loc.id}"))
            item_main = MenuItem(organization_id=org.id, location_id=main.id, name="Burger", normalized_name=f"burger-{uuid4().hex[:6]}", selling_price=Decimal("18"))
            item_annex = MenuItem(organization_id=org.id, location_id=annex.id, name="Burger", normalized_name=f"burger-{uuid4().hex[:6]}", selling_price=Decimal("18"))
            db.session.add_all([item_main, item_annex])
            db.session.flush()
            for loc, item in ((main, item_main), (annex, item_annex)):
                db.session.add(CloverMenuMapping(clover_connection_id=clover.id, organization_id=org.id, restaurant_location_id=loc.id, clover_merchant_id=clover.merchant_id, clover_item_id=f"ci-{loc.id}", flowtally_menu_item_id=item.id))
            # History that must survive an unmap: shadow order + consumption + ledger movement + frozen close + audit.
            stock = InventoryItem(organization_id=org.id, location_id=main.id, name="Beef", normalized_name=f"beef-{uuid4().hex[:6]}", stock_unit="kg", current_on_hand=Decimal("9.5"), average_unit_cost=Decimal("10"), active=True)
            db.session.add(stock)
            db.session.flush()
            order = CloverShadowOrder(organization_id=org.id, clover_connection_id=clover.id, restaurant_location_id=main.id, clover_merchant_id=clover.merchant_id, clover_order_id=f"o-{uuid4().hex[:8]}", normalized_status="paid", requires_review=False, source_closed_at=datetime(2026, 11, 1, 16, 0, tzinfo=timezone.utc), raw_payload_json={})
            db.session.add(order)
            db.session.flush()
            line = CloverShadowOrderLine(organization_id=org.id, restaurant_location_id=main.id, shadow_order_id=order.id, clover_line_item_id=f"l-{uuid4().hex[:6]}", clover_item_id=f"ci-{main.id}", name="Burger", quantity=Decimal("1"), mapping_status="mapped", recipe_preview_json={})
            db.session.add(line)
            db.session.flush()
            db.session.add(CloverShadowOrderLineInventoryConsumption(organization_id=org.id, location_id=main.id, clover_shadow_order_line_id=line.id, inventory_item_id=stock.id, applied_quantity=Decimal("-0.5000"), unit_cost_snapshot=Decimal("10")))
            db.session.add(InventoryMovement(organization_id=org.id, location_id=main.id, inventory_item_id=stock.id, quantity_delta=Decimal("-0.5"), quantity_before=Decimal("10"), quantity_after=Decimal("9.5"), unit="kg", source_type="clover_order", source_record_id=str(order.id), source_line_id=str(line.id)))
            db.session.add(DailyCloseSession(organization_id=org.id, location_id=main.id, business_date=date(2026, 11, 1), status="COMPLETED", summary_snapshot_json={"frozen": True}, usage_snapshot_json={}, exceptions_snapshot_json=[]))
            db.session.add(AuditEvent(organization_id=org.id, location_id=main.id, event_type="clover.mapping.location_confirmed", entity_type="clover_location_mapping", entity_id="history", metadata_json={}))
            out[f"{key}_main"], out[f"{key}_annex"] = main.id, annex.id
        db.session.flush()
        return out

    return _seed_admin_fixture("pos unmap rls", _seed_all)


def _snapshot(org_id: int, main_id: int, annex_id: int) -> dict:
    """Admin-connection counts of everything an unmap must NOT change, plus the rows it must change."""

    def _read():
        def n(model, **kw):
            return db.session.query(model).filter_by(**kw).count()

        return {
            "square_map": db.session.query(SquareLocationMapping).join(SquareLocation, SquareLocation.id == SquareLocationMapping.square_location_id).join(SquareConnection, SquareConnection.id == SquareLocation.square_connection_id).filter(SquareConnection.organization_id == org_id, SquareLocationMapping.restaurant_location_id == main_id).count(),
            "clover_loc_main": n(CloverLocationMapping, organization_id=org_id, restaurant_location_id=main_id),
            "clover_loc_annex": n(CloverLocationMapping, organization_id=org_id, restaurant_location_id=annex_id),
            "clover_menu_main": n(CloverMenuMapping, organization_id=org_id, restaurant_location_id=main_id),
            "clover_menu_annex": n(CloverMenuMapping, organization_id=org_id, restaurant_location_id=annex_id),
            "orders": n(CloverShadowOrder, organization_id=org_id),
            "lines": n(CloverShadowOrderLine, organization_id=org_id),
            "consumption": n(CloverShadowOrderLineInventoryConsumption, organization_id=org_id),
            "movements": n(InventoryMovement, organization_id=org_id),
            "on_hand": [str(i.current_on_hand) for i in InventoryItem.query.filter_by(organization_id=org_id).order_by(InventoryItem.id)],
            "closes": [(c.status, c.summary_snapshot_json) for c in DailyCloseSession.query.filter_by(organization_id=org_id)],
            "history_audit": n(AuditEvent, organization_id=org_id, entity_id="history"),
            "removed_audit": n(AuditEvent, organization_id=org_id, event_type="clover.mapping.location_removed"),
            "invalidated_audit": n(AuditEvent, organization_id=org_id, event_type="clover.mapping.menu_item_invalidated"),
            "clover_conn": [c.status for c in CloverConnection.query.filter_by(organization_id=org_id)],
            "square_conn": [c.status for c in SquareConnection.query.filter_by(organization_id=org_id)],
        }

    return _seed_admin_fixture("pos unmap snapshot", _read)


def _owner_a(app, seeded):
    client = app.test_client()
    _login_owner(client)
    _select(client, seeded["org_a"], seeded["a_main"])
    return client


def test_postgres_runtime_role_is_configured_in_github_actions():
    if IN_GITHUB_ACTIONS:
        assert "flowtally_runtime" in POSTGRES_URL


def test_status_contract_reports_conflict_and_is_role_tenant_scoped(postgres_app):
    seeded = _seed()
    _configure(postgres_app, [seeded["org_a"], seeded["org_b"]])
    owner = _owner_a(postgres_app, seeded)

    conflict = _status(owner)
    assert conflict.status_code == 200, conflict.get_data(as_text=True)
    body = conflict.get_json()
    assert body == {"locationId": seeded["a_main"], "activeProviders": ["square", "clover"], "status": "conflict", "canManage": True}
    # Minimum necessary information: provider names only, no merchant ids or mapping details.
    assert set(body) == {"locationId", "activeProviders", "status", "canManage"}

    annex = _status(owner, seeded["a_annex"]).get_json()
    assert (annex["activeProviders"], annex["status"]) == (["clover"], "clover")

    # A manager may read the state (to see "ask the owner") but cannot manage.
    manager = postgres_app.test_client()
    _login_user(manager, seeded["manager_email"], PASSWORD)
    _select(manager, seeded["org_a"], seeded["a_main"])
    managed = _status(manager).get_json()
    assert (managed["status"], managed["canManage"]) == ("conflict", False)

    # Cross-tenant location ids are not readable; unauthenticated is rejected; bad input is a 400.
    assert _status(owner, seeded["b_main"]).status_code == 404
    assert _status(owner, "abc").status_code == 400
    assert _status(postgres_app.test_client()).status_code == 401
    other = postgres_app.test_client()
    _login_user(other, seeded["owner_b_email"], PASSWORD)
    _select(other, seeded["org_b"], seeded["b_main"])
    assert _status(other, seeded["a_main"]).status_code == 404
    assert _status(other).get_json()["locationId"] == seeded["b_main"]


def test_status_ignores_disconnected_providers_and_unmapped_locations(postgres_app):
    seeded = _seed()
    _configure(postgres_app, [seeded["org_a"]])

    def _disconnect_square():
        for conn in SquareConnection.query.filter_by(organization_id=seeded["org_a"]):
            conn.status = "disconnected"

    _seed_admin_fixture("status disconnect square", _disconnect_square)
    owner = _owner_a(postgres_app, seeded)
    body = _status(owner).get_json()
    assert (body["activeProviders"], body["status"]) == (["clover"], "clover")

    def _drop_clover():
        CloverLocationMapping.query.filter_by(organization_id=seeded["org_a"]).delete()

    _seed_admin_fixture("status drop clover", _drop_clover)
    assert _status(owner).get_json()["activeProviders"] == [] and _status(owner).get_json()["status"] == "unconnected"


def test_owner_unmap_preserves_history_other_location_and_square_and_is_idempotent(postgres_app):
    seeded = _seed()
    _configure(postgres_app, [seeded["org_a"], seeded["org_b"]])
    a_before = _snapshot(seeded["org_a"], seeded["a_main"], seeded["a_annex"])
    b_before = _snapshot(seeded["org_b"], seeded["b_main"], seeded["b_annex"])
    assert (a_before["clover_loc_main"], a_before["clover_menu_main"], a_before["square_map"]) == (1, 1, 1)

    owner = _owner_a(postgres_app, seeded)
    response = _unmap(owner, seeded["org_a"], seeded["a_main"])
    assert response.status_code == 200 and response.get_json() == {"ok": True}

    after = _snapshot(seeded["org_a"], seeded["a_main"], seeded["a_annex"])
    # Cleared: only the Clover location mapping and its menu mappings for THIS location.
    assert (after["clover_loc_main"], after["clover_menu_main"]) == (0, 0)
    # Preserved: Square mapping, other location's Clover mapping, history, ledger, frozen close, connections, prior audit.
    for key in ("square_map", "clover_loc_annex", "clover_menu_annex", "orders", "lines", "consumption", "movements", "on_hand", "closes", "history_audit", "clover_conn", "square_conn"):
        assert after[key] == a_before[key], key
    # Audit trail records the removal (1 location + 1 menu mapping) in addition to preserved history.
    assert (after["removed_audit"], after["invalidated_audit"]) == (1, 1)
    # Other tenant untouched.
    assert _snapshot(seeded["org_b"], seeded["b_main"], seeded["b_annex"]) == b_before

    # The conflict is gone and the location resolves to Square; the annex is still Clover.
    assert _status(owner).get_json()["status"] == "square"
    assert _status(owner, seeded["a_annex"]).get_json()["status"] == "clover"

    # Retry/replay is idempotent: 200, no further deletes, no duplicate audit events.
    again = _unmap(owner, seeded["org_a"], seeded["a_main"])
    assert again.status_code == 200 and again.get_json() == {"ok": True}
    assert _snapshot(seeded["org_a"], seeded["a_main"], seeded["a_annex"]) == after


def test_unmap_denied_for_nonowner_cross_tenant_unauthenticated_and_disabled_flag(postgres_app):
    seeded = _seed()
    _configure(postgres_app, [seeded["org_a"], seeded["org_b"]])
    a_before = _snapshot(seeded["org_a"], seeded["a_main"], seeded["a_annex"])
    b_before = _snapshot(seeded["org_b"], seeded["b_main"], seeded["b_annex"])

    # Unauthenticated.
    anon = postgres_app.test_client()
    assert anon.delete("/api/integrations/clover/location-mapping", query_string={"organizationId": seeded["org_a"], "locationId": seeded["a_main"]}, base_url=BASE).status_code in {400, 401}

    # Manager (non-owner member of the tenant).
    manager = postgres_app.test_client()
    _login_user(manager, seeded["manager_email"], PASSWORD)
    assert _unmap(manager, seeded["org_a"], seeded["a_main"]).status_code == 403

    # Another tenant's owner cannot unmap this tenant's location, and cannot use their own org id to reach it.
    other = postgres_app.test_client()
    _login_user(other, seeded["owner_b_email"], PASSWORD)
    # Tenant isolation hides the foreign organization entirely (404), so its existence is not revealed.
    assert _unmap(other, seeded["org_a"], seeded["a_main"]).status_code == 404
    assert _unmap(other, seeded["org_b"], seeded["a_main"]).status_code == 200  # a foreign location id matches nothing in B's tenant
    assert _snapshot(seeded["org_a"], seeded["a_main"], seeded["a_annex"]) == a_before
    assert _snapshot(seeded["org_b"], seeded["b_main"], seeded["b_annex"]) == b_before

    # Owner with the mapping feature disabled, and an org that is not allowlisted: 404, nothing changes.
    owner = _owner_a(postgres_app, seeded)
    postgres_app.config["CLOVER_MAPPING_ENABLED"] = False
    assert _unmap(owner, seeded["org_a"], seeded["a_main"]).status_code == 404
    postgres_app.config["CLOVER_MAPPING_ENABLED"] = True
    postgres_app.config["CLOVER_ALLOWED_ORGANIZATION_IDS"] = [seeded["org_b"]]
    assert _unmap(owner, seeded["org_a"], seeded["a_main"]).status_code == 404
    assert _snapshot(seeded["org_a"], seeded["a_main"], seeded["a_annex"]) == a_before


def test_remap_after_unmap_never_restores_menu_mappings_and_fails_closed_against_active_square(postgres_app, monkeypatch):
    seeded = _seed()
    _configure(postgres_app, [seeded["org_a"]])
    monkeypatch.setattr("backend.clover_integration.decrypt_integration_secret", lambda _: "token")
    monkeypatch.setattr("backend.clover_integration.CloverCatalogClient.fetch_snapshot", lambda self: SimpleNamespace(items=(), location=None))
    owner = _owner_a(postgres_app, seeded)
    body = {"organizationId": seeded["org_a"], "cloverLocationId": None, "confirm": True}

    # Main: after the owner unmaps Clover, Square is the active provider, so Clover cannot be re-added there (no implicit switch).
    assert _unmap(owner, seeded["org_a"], seeded["a_main"]).status_code == 200
    blocked = owner.post("/api/integrations/clover/location-mapping", json={**body, "locationId": seeded["a_main"]}, headers=_csrf(owner), base_url=BASE)
    assert blocked.status_code == 409 and "Square" in blocked.get_json()["error"]
    final = _snapshot(seeded["org_a"], seeded["a_main"], seeded["a_annex"])
    assert (final["clover_loc_main"], final["clover_menu_main"], final["square_map"]) == (0, 0, 1)

    # Annex (Clover only): unmap, then remap restores the location row only; menu mappings stay deleted.
    assert _unmap(owner, seeded["org_a"], seeded["a_annex"]).status_code == 200
    mid = _snapshot(seeded["org_a"], seeded["a_main"], seeded["a_annex"])
    assert (mid["clover_loc_annex"], mid["clover_menu_annex"]) == (0, 0)
    remap = owner.post("/api/integrations/clover/location-mapping", json={**body, "locationId": seeded["a_annex"]}, headers=_csrf(owner), base_url=BASE)
    assert remap.status_code == 200, remap.get_data(as_text=True)
    end = _snapshot(seeded["org_a"], seeded["a_main"], seeded["a_annex"])
    assert (end["clover_loc_annex"], end["clover_menu_annex"]) == (1, 0)


def test_concurrent_square_and_clover_mapping_leave_exactly_one_active_provider(postgres_app, monkeypatch):
    """Both mapping endpoints serialize on the location row lock: racing requests can never create a new conflict."""
    seeded = _seed()
    _configure(postgres_app, [seeded["org_a"]])
    monkeypatch.setattr("backend.clover_integration.decrypt_integration_secret", lambda _: "token")
    monkeypatch.setattr("backend.clover_integration.CloverCatalogClient.fetch_snapshot", lambda self: SimpleNamespace(items=(), location=None))

    def _clear_main():
        CloverMenuMapping.query.filter_by(organization_id=seeded["org_a"], restaurant_location_id=seeded["a_main"]).delete()
        CloverLocationMapping.query.filter_by(organization_id=seeded["org_a"], restaurant_location_id=seeded["a_main"]).delete()
        for mapping in SquareLocationMapping.query.filter_by(restaurant_location_id=seeded["a_main"]).all():
            db.session.delete(mapping)
        sq = SquareConnection.query.filter_by(organization_id=seeded["org_a"]).one()
        return SquareLocation.query.filter_by(square_connection_id=sq.id).one().id

    sq_location_pk = _seed_admin_fixture("clear main providers", _clear_main)
    clients = []
    for _ in range(2):
        client = postgres_app.test_client()
        _login_owner(client)
        _select(client, seeded["org_a"], seeded["a_main"])
        clients.append(client)
    results: dict[str, int] = {}
    barrier = threading.Barrier(2)

    def _square():
        barrier.wait()
        r = clients[0].post("/api/integrations/square/location-mappings", json={"organizationId": seeded["org_a"], "squareLocationId": sq_location_pk, "restaurantLocationId": seeded["a_main"]}, headers=_csrf(clients[0]), base_url=BASE)
        results["square"] = r.status_code

    def _clover():
        barrier.wait()
        r = clients[1].post("/api/integrations/clover/location-mapping", json={"organizationId": seeded["org_a"], "locationId": seeded["a_main"], "cloverLocationId": None, "confirm": True}, headers=_csrf(clients[1]), base_url=BASE)
        results["clover"] = r.status_code

    threads = [threading.Thread(target=_square), threading.Thread(target=_clover)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=60)
    assert sorted(results.values()) == [200, 409], results
    snap = _snapshot(seeded["org_a"], seeded["a_main"], seeded["a_annex"])
    assert snap["square_map"] + snap["clover_loc_main"] == 1, (results, snap)
    status = _status(clients[0]).get_json()
    assert len(status["activeProviders"]) == 1 and status["status"] != "conflict"
