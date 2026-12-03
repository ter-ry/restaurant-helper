from __future__ import annotations

from datetime import datetime, timedelta, timezone
from uuid import uuid4

from backend.extensions import db
from backend.models import RestaurantLocation, SquareConnection, SquareLocation, SquareLocationMapping, SquareSyncJob, User
from backend.seed import LOCAL_OWNER_EMAIL, LOCAL_OWNER_PASSWORD
from backend.tests.conftest import make_operational_organization


def _login(client):
    csrf = client.get("/api/auth/csrf").get_json()["csrfToken"]
    response = client.post(
        "/api/auth/login",
        json={"email": LOCAL_OWNER_EMAIL, "password": LOCAL_OWNER_PASSWORD},
        headers={"X-CSRFToken": csrf},
    )
    assert response.status_code == 200


def test_connected_square_without_physical_counts_is_ready(app, client, monkeypatch):
    _login(client)
    with app.app_context():
        owner = User.query.filter_by(email=LOCAL_OWNER_EMAIL).first()
        assert owner is not None
        organization = make_operational_organization(
            owner,
            name=f"Daily Close Ready {uuid4().hex[:8]}",
            location_name="Toronto Kitchen",
            enabled_modules=(
                "PURCHASES",
                "INVENTORY",
                "MENU_COSTING",
                "STOCK_COUNTS",
                "REORDER_PLANS",
                "SQUARE_INTEGRATION",
                "DAILY_CLOSE",
            ),
        )
        location = RestaurantLocation.query.filter_by(organization_id=organization.id).first()
        assert location is not None
        connection = SquareConnection(
            organization_id=organization.id,
            environment="sandbox",
            square_merchant_id="merchant-ready",
            status="connected",
            sync_status="idle",
            last_sync_at=datetime(2026, 8, 30, 12, 0, tzinfo=timezone.utc),
        )
        db.session.add(connection)
        db.session.flush()
        square_location = SquareLocation(
            square_connection_id=connection.id,
            square_location_id="LOC-READY",
            name="Toronto Kitchen",
            status="ACTIVE",
            raw_payload_json={},
        )
        db.session.add(square_location)
        db.session.flush()
        db.session.add(
            SquareLocationMapping(
                square_location_id=square_location.id,
                restaurant_location_id=location.id,
                mapped_by_user_id=owner.id,
            )
        )
        db.session.commit()
        location_id = location.id
        organization_id = organization.id

    csrf = client.get("/api/auth/csrf").get_json()["csrfToken"]
    selected = client.post(
        "/api/organizations/select",
        headers={"X-CSRFToken": csrf},
        json={"organizationId": organization_id},
    )
    assert selected.status_code == 200

    monkeypatch.setattr(
        "backend.daily_close._daily_close_usage",
        lambda *args, **kwargs: {
            "period": {"startAt": "2026-08-30T04:00:00Z", "endAt": "2026-08-31T03:59:59Z"},
            "coverage": {
                "totalSoldUnits": 1,
                "mappedSoldUnits": 1,
                "calculableSoldUnits": 1,
                "unmappedVariationCount": 0,
            },
            "ingredientUsage": [],
            "contributingMenuItems": [{"warnings": []}],
            "unmappedVariations": [],
            "totals": {
                "theoreticalUsage": 2,
                "actualUsage": None,
                "discrepancy": None,
                "discrepancyPercent": None,
            },
        },
    )

    # Verified, fully imported sales are required for a clean "Ready" (#315 Milestone D).
    monkeypatch.setattr("backend.daily_close.ensure_square_orders_fresh", lambda *a, **k: {"state": "current"})
    monkeypatch.setattr("backend.daily_close._order_import_covers_day", lambda *a, **k: True)
    response = client.get(
        "/api/pilot/daily-close",
        query_string={"locationId": location_id, "businessDate": "2026-08-30"},
    )
    assert response.status_code == 200
    body = response.get_json()
    assert body["exceptions"] == []
    assert body["snapshot"]["healthStatus"] == "Ready"
from backend.daily_close import _merge_manual_reconciliation


def test_manual_cash_reconciliation_is_namespaced_and_recomputed():
    class Session:
        summary_snapshot_json = {"manualReconciliation": {"countedCash": 97.5}}

    snapshot = {"healthStatus": "Ready", "cashReconciliation": {"status": "available", "expectedCash": 100.0}, "manualReconciliation": {}, "attentionItems": []}
    merged = _merge_manual_reconciliation(snapshot, Session())
    assert merged["manualReconciliation"] == {"countedCash": 97.5}
    assert merged["cashReconciliation"]["overShort"] == -2.5
    assert merged["attentionItems"][0]["type"] == "cash_variance"

    updated = _merge_manual_reconciliation(snapshot, Session(), {"reconciliation": {"countedCash": 100}})
    assert updated["cashReconciliation"]["overShort"] == 0
    assert updated["attentionItems"] == []

    square_snapshot = {"cashReconciliation": {"status": "available", "expectedCash": 100.0, "closedCash": 105.0, "overShort": 5.0}, "manualReconciliation": {}, "attentionItems": []}
    square_merged = _merge_manual_reconciliation(square_snapshot, Session())
    # Owner policy (#206): Square's closed-drawer count is provider evidence and never overrides the staff count.
    # Staff counted 97.50 against expected 100.00 -> -2.50, while Square's 105.00 is kept and the disagreement flagged.
    cash = square_merged["cashReconciliation"]
    assert cash["overShort"] == -2.5 and cash["closedCash"] == 105.0
    assert cash["providerCountDifference"] == -7.5 and cash["providerCountDisagrees"] is True
    assert "cash_count_disagreement" in [item["type"] for item in square_merged["attentionItems"]]

    class NoCount:
        summary_snapshot_json = {}

    uncounted = _merge_manual_reconciliation({"cashReconciliation": dict(square_snapshot["cashReconciliation"]), "manualReconciliation": {}, "attentionItems": []}, NoCount())
    assert uncounted["cashReconciliation"]["overShort"] is None
    assert uncounted["cashReconciliation"]["varianceStatus"] == "unavailable"


def test_intraday_usage_period_does_not_create_daily_close_variance_attention():
    from datetime import date
    from backend.daily_close import _attention_items, _business_date_bounds, _daily_close_exceptions, _physical_usage_matches_period
    summary = {"locationMapped": True, "refunds": 0, "cancelledOrders": 0}
    start_at, end_at = _business_date_bounds(type("Location", (), {"timezone": "America/Toronto"})(), date(2026, 10, 4))
    usage = {
        "period": {"startAt": start_at.isoformat().replace("+00:00", "Z"), "endAt": end_at.isoformat().replace("+00:00", "Z")},
        "coverage": {},
        "ingredientUsage": [{"inventoryItemName": "Chicken", "actualUsage": 1, "discrepancy": 1, "discrepancyPercent": 100, "unit": "kg", "actualUsageBasis": {"openingCountCompletedAt": "2026-10-04T13:45:00Z", "closingCountCompletedAt": "2026-10-04T14:45:00Z"}}],
    }
    period_matches = _physical_usage_matches_period(usage, start_at, end_at)
    assert period_matches is False
    assert "Material usage variance exceeds threshold." not in _daily_close_exceptions(None, summary, usage, period_matches=period_matches)
    assert _attention_items(summary, usage, type("Location", (), {"id": 1})(), period_matches=period_matches) == []


def test_cash_drawer_permission_failure_falls_back_to_cash_takings(monkeypatch):
    from types import SimpleNamespace
    from datetime import date
    from backend import daily_close
    from backend.square_integration import SquareRequestError
    connection = SimpleNamespace(status="connected", environment="production")
    location = SimpleNamespace(timezone="America/Toronto", id=1)
    monkeypatch.setattr(daily_close, "_square_location_ids_for_location", lambda *_args: ["SQ-1"])
    monkeypatch.setattr(daily_close, "_connection_token", lambda *_args: "token")
    def request(_method, path, **_kwargs):
        if "cash-drawers" in path:
            raise SquareRequestError("denied", status_code=403)
        return {"payments": [{"status": "COMPLETED", "source_type": "CASH", "total_money": {"amount": 2500}, "refunded_money": {"amount": 0}}]}
    monkeypatch.setattr(daily_close, "_square_request", request)
    result = daily_close._cash_reconciliation(connection, location, date(2026, 10, 4))
    assert result["mode"] == "payments"
    assert result["expectedCash"] is None
    assert result["expectedCashTakings"] == 25
    assert result["reconnectRequired"] is True


def test_cash_drawer_and_payments_permission_failures_are_unavailable(monkeypatch):
    from types import SimpleNamespace
    from datetime import date
    from backend import daily_close
    from backend.square_integration import SquareRequestError
    connection = SimpleNamespace(status="connected", environment="production")
    location = SimpleNamespace(timezone="America/Toronto", id=1)
    monkeypatch.setattr(daily_close, "_square_location_ids_for_location", lambda *_args: ["SQ-1"])
    monkeypatch.setattr(daily_close, "_connection_token", lambda *_args: "token")
    monkeypatch.setattr(daily_close, "_square_request", lambda *_args, **_kwargs: (_ for _ in ()).throw(SquareRequestError("denied", status_code=403)))
    result = daily_close._cash_reconciliation(connection, location, date(2026, 10, 4))
    assert result["status"] == "unavailable"
    assert result["reconnectRequired"] is True


def test_cash_drawer_temporary_failure_still_uses_payments(monkeypatch):
    from types import SimpleNamespace
    from datetime import date
    from backend import daily_close
    from backend.square_integration import SquareRequestError
    connection = SimpleNamespace(status="connected", environment="production")
    location = SimpleNamespace(timezone="America/Toronto", id=1)
    monkeypatch.setattr(daily_close, "_square_location_ids_for_location", lambda *_args: ["SQ-1"])
    monkeypatch.setattr(daily_close, "_connection_token", lambda *_args: "token")
    def request(_method, path, **_kwargs):
        if "cash-drawers" in path:
            raise SquareRequestError("temporary", status_code=503)
        return {"payments": [{"status": "COMPLETED", "source_type": "CASH", "total_money": {"amount": 1000}, "refunded_money": {"amount": 0}}]}
    monkeypatch.setattr(daily_close, "_square_request", request)
    result = daily_close._cash_reconciliation(connection, location, date(2026, 10, 4))
    assert result["mode"] == "payments"
    assert result["expectedCashTakings"] == 10
    assert result["reconnectRequired"] is False
    assert result["reason"] == "Cash drawer data is temporarily unavailable."


def test_partial_drawer_details_fall_back_without_false_balanced_result(monkeypatch):
    from types import SimpleNamespace
    from datetime import date
    from backend import daily_close
    connection = SimpleNamespace(status="connected", environment="production")
    location = SimpleNamespace(timezone="America/Toronto", id=1)
    monkeypatch.setattr(daily_close, "_square_location_ids_for_location", lambda *_args: ["SQ-1"])
    monkeypatch.setattr(daily_close, "_connection_token", lambda *_args: "token")
    def request(_method, path, **_kwargs):
        if path.startswith("/v2/cash-drawers/shifts?"):
            return {"cash_drawer_shifts": [{"id": "front", "opened_at": "2026-10-04T12:00:00Z"}, {"id": "bar", "opened_at": "2026-10-04T12:30:00Z"}]}
        if "/front?" in path:
            return {"cash_drawer_shift": {"id": "front", "opened_cash_money": {"amount": 10000}, "cash_payment_money": {"amount": 0}, "cash_refunds_money": {"amount": 0}, "closed_cash_money": {"amount": 10000}}}
        if "/bar?" in path:
            raise RuntimeError("temporary detail failure")
        if "/v2/payments?" in path:
            return {"payments": [{"status": "COMPLETED", "source_type": "CASH", "total_money": {"amount": 2500}, "refunded_money": {"amount": 0}}]}
        raise AssertionError(path)
    monkeypatch.setattr(daily_close, "_square_request", request)
    result = daily_close._cash_reconciliation(connection, location, date(2026, 10, 4))
    assert result["mode"] == "payments"
    assert result["reconnectRequired"] is False
    assert result["reason"] == "Cash drawer data is temporarily unavailable."
    assert result["expectedCash"] is None


def test_manual_cash_variance_updates_health_and_restores_underlying_state():
    from backend.daily_close import _merge_manual_reconciliation
    snapshot = {"healthStatus": "Ready", "cashReconciliation": {"status": "available", "expectedCash": 100.0}, "manualReconciliation": {}, "attentionItems": []}
    short = _merge_manual_reconciliation(snapshot, None, {"reconciliation": {"countedCash": 88}})
    assert short["healthStatus"] == "Ready with warnings"
    class Session:
        summary_snapshot_json = {"manualReconciliation": {"countedCash": 88}}
    fresh = {"healthStatus": "Ready", "cashReconciliation": {"status": "available", "expectedCash": 100.0}, "manualReconciliation": {}, "attentionItems": []}
    balanced = _merge_manual_reconciliation(fresh, Session(), {"reconciliation": {"countedCash": 100}})
    assert balanced["healthStatus"] == "Ready"
    unrelated = {"healthStatus": "Ready with warnings", "cashReconciliation": {"status": "available", "expectedCash": 100.0}, "manualReconciliation": {}, "attentionItems": [{"type": "usage_variance"}]}
    cleared = _merge_manual_reconciliation(unrelated, None, {"reconciliation": {"countedCash": 100}})
    assert cleared["healthStatus"] == "Ready with warnings"


def test_stored_manual_cash_does_not_restore_stale_base_health_over_fresh_warning():
    from backend.daily_close import _merge_manual_reconciliation

    class Session:
        summary_snapshot_json = {"manualReconciliation": {"countedCash": 88}}

    snapshot = {
        "healthStatus": "Ready with warnings",
        "cashReconciliation": {"status": "available", "expectedCash": 100.0},
        "manualReconciliation": {},
        "attentionItems": [{"type": "square_mapping", "title": "Square mapping needs review"}],
    }
    balanced = _merge_manual_reconciliation(snapshot, Session(), {"reconciliation": {"countedCash": 100}})
    assert balanced["cashReconciliation"]["overShort"] == 0
    assert all(item["type"] != "cash_variance" for item in balanced["attentionItems"])
    assert balanced["attentionItems"] == [{"type": "square_mapping", "title": "Square mapping needs review"}]
    assert balanced["healthStatus"] == "Ready with warnings"
    assert "baseHealthStatus" not in balanced["manualReconciliation"]


def test_cash_reconciliation_uses_exact_business_day_payments_and_paginates(monkeypatch):
    from types import SimpleNamespace
    from datetime import date
    from backend import daily_close

    connection = SimpleNamespace(status="connected", environment="production")
    location = SimpleNamespace(timezone="America/Toronto", id=1)
    calls = []

    monkeypatch.setattr(daily_close, "_square_location_ids_for_location", lambda *_args: ["SQ-1"])
    monkeypatch.setattr(daily_close, "_connection_token", lambda *_args: "token")

    def request(method, path, **_kwargs):
        calls.append(path)
        if "cash-drawers/shifts?" in path:
            return {"cash_drawer_shifts": []}
        if "cursor=next" in path:
            return {"payments": [{"status": "COMPLETED", "source_type": "CASH", "total_money": {"amount": 2500, "currency": "CAD"}}]}
        return {"payments": [], "cursor": "next"}

    monkeypatch.setattr(daily_close, "_square_request", request)
    result = daily_close._cash_reconciliation(connection, location, date(2026, 10, 4))
    assert result["cashPayments"] == 25
    payment_calls = [call for call in calls if "/v2/payments?" in call]
    assert len(payment_calls) == 2
    assert "begin_time=2026-10-04T04%3A00%3A00Z" in payment_calls[0]
    assert "end_time=2026-10-05T03%3A59%3A59.999999Z" in payment_calls[0]
    assert "2026-10-03" not in payment_calls[0] and "2026-10-06" not in payment_calls[0]


def test_cash_reconciliation_mixes_shift_expected_cash_and_matches_events(monkeypatch):
    from types import SimpleNamespace
    from datetime import date
    from backend import daily_close

    connection = SimpleNamespace(status="connected", environment="production")
    location = SimpleNamespace(timezone="America/Toronto", id=1)
    event_pages = iter([
        {"cash_drawer_shift_events": [{"event_type": "PAID_OUT", "event_money": {"amount": 500, "currency": "CAD"}, "created_at": "2026-10-04T21:00:00Z"}], "cursor": "events-2"},
        {"cash_drawer_shift_events": [{"event_type": "CASH_TENDER_PAYMENT", "event_money": {"amount": 2500, "currency": "CAD"}, "created_at": "2026-10-04T20:00:00Z"}]},
    ])
    calls = []
    monkeypatch.setattr(daily_close, "_square_location_ids_for_location", lambda *_args: ["SQ-1"])
    monkeypatch.setattr(daily_close, "_connection_token", lambda *_args: "token")

    def request(_method, path, **_kwargs):
        calls.append(path)
        if "/events?" in path:
            return next(event_pages)
        if "/v2/cash-drawers/shifts?" in path:
            return {"cash_drawer_shifts": [
                {"id": "shift-1", "state": "CLOSED", "opened_at": "2026-10-04T12:00:00Z", "closed_at": "2026-10-04T22:00:00Z"},
                {"id": "shift-2", "state": "OPEN", "opened_at": "2026-10-04T23:00:00Z"},
            ]}
        if "shift-1?" in path:
            return {"cash_drawer_shift": {"id": "shift-1", "state": "CLOSED", "opened_at": "2026-10-04T12:00:00Z", "closed_at": "2026-10-04T22:00:00Z", "opened_cash_money": {"amount": 10000, "currency": "CAD"}, "cash_payment_money": {"amount": 2000, "currency": "CAD"}, "cash_refunds_money": {"amount": 100, "currency": "CAD"}, "cash_paid_in_money": {"amount": 300, "currency": "CAD"}, "cash_paid_out_money": {"amount": 50, "currency": "CAD"}, "expected_cash_money": {"amount": 12150, "currency": "CAD"}, "closed_cash_money": {"amount": 12100, "currency": "CAD"}}}
        return {"cash_drawer_shift": {"id": "shift-2", "state": "OPEN", "opened_at": "2026-10-04T23:00:00Z", "opened_cash_money": {"amount": 5000, "currency": "CAD"}, "cash_payment_money": {"amount": 1000, "currency": "CAD"}, "cash_refunds_money": {"amount": 0, "currency": "CAD"}, "cash_paid_in_money": {"amount": 0, "currency": "CAD"}, "cash_paid_out_money": {"amount": 0, "currency": "CAD"}}}

    monkeypatch.setattr(daily_close, "_square_request", request)
    result = daily_close._cash_reconciliation(connection, location, date(2026, 10, 4))
    assert result["basis"] == "mixed"
    # One shift is still open: expected cash is not verified for the day, so there is none (and no variance).
    assert result["expectedCash"] is None and result["expectedCashComplete"] is False
    assert result["partialExpectedCash"] == 181.5  # informational only: every shift observed so far
    assert "still open" in result["expectedCashUnavailableReason"]
    assert result["reconciledExpectedCash"] == 121.5  # closed shifts only: what Square's own count is compared with
    assert result["closedCash"] == 121 and result["providerClosedCash"] == 121
    assert result["providerOverShort"] == -0.5  # Square's variance is provider evidence, not the primary variance
    assert "overShort" not in result
    assert result["reconciledShiftCount"] == 1
    assert result["openShiftCount"] == 1
    assert result["unreconciledShiftCount"] == 1
    assert [match["type"] for match in result["possibleMatches"]] == ["PAID_OUT", "CASH_TENDER_PAYMENT"]
    assert all("location_id=SQ-1" in path for path in calls if "/events?" in path)
    assert all("location_id=SQ-1" in path for path in calls if "/shifts/shift-" in path and "/events?" not in path)
    assert result["possibleMatches"][0]["createdAt"]


def test_daily_close_other_adjustments_exclude_pos_sale_movements(app, monkeypatch):
    from datetime import date
    from decimal import Decimal

    from backend import daily_close
    from backend.models import InventoryItem, InventoryMovement

    with app.app_context():
        owner = User.query.filter_by(email=LOCAL_OWNER_EMAIL).first()
        organization = make_operational_organization(owner, name=f"Close Adj {uuid4().hex[:8]}", location_name="Main")
        location = RestaurantLocation.query.filter_by(organization_id=organization.id).first()
        item = InventoryItem(organization_id=organization.id, location_id=location.id, name="Flour", normalized_name="flour", stock_unit="kg")
        db.session.add(item)
        db.session.flush()
        business_date = date(2026, 8, 30)
        start_at, _end = daily_close._business_date_bounds(location, business_date)
        sources = {
            "square sale consumption": "-1",
            "clover sale consumption": "-2",
            "clover sale correction": "-4",
            "manual adjustment": "-8",
        }
        for source, delta in sources.items():
            movement = InventoryMovement(organization_id=organization.id, location_id=location.id, inventory_item_id=item.id, quantity_delta=Decimal(delta), unit="kg", source_type=source)
            db.session.add(movement)
            db.session.flush()
            movement.created_at = start_at + timedelta(hours=3)
        db.session.commit()

        monkeypatch.setattr(daily_close, "ensure_square_orders_fresh", lambda *a, **k: {})
        monkeypatch.setattr(daily_close, "_sales_summary_for_day", lambda *a, **k: {"orders": 0, "grossSales": 0, "netSales": 0, "itemQuantity": 0, "refunds": 0, "cancelledOrders": 0})
        monkeypatch.setattr(daily_close, "_cash_reconciliation", lambda *a, **k: {"overShort": None})
        monkeypatch.setattr(
            daily_close,
            "_daily_close_usage",
            lambda *a, **k: {
                "period": None,
                "coverage": {},
                "ingredientUsage": [],
                "contributingMenuItems": [],
                "unmappedVariations": [],
                "totals": {"theoreticalUsage": 0, "actualUsage": None, "discrepancy": None, "discrepancyPercent": None},
            },
        )
        snapshot, _usage, _exceptions, _connection = daily_close._daily_close_snapshot(organization, location, business_date)
        # Only the manual adjustment is an unexplained "other" adjustment. Square
        # and Clover sale consumption/correction are explained by recipe usage.
        assert snapshot["reconciliation"]["otherAdjustmentQuantity"] == -8.0


def _sales_org(app_ctx_name: str):
    owner = User.query.filter_by(email=LOCAL_OWNER_EMAIL).first()
    organization = make_operational_organization(
        owner, name=f"{app_ctx_name} {uuid4().hex[:8]}", location_name="Toronto Kitchen",
        enabled_modules=("PURCHASES", "INVENTORY", "SQUARE_INTEGRATION", "DAILY_CLOSE"),
    )
    return organization, RestaurantLocation.query.filter_by(organization_id=organization.id).first()


def test_sales_summary_unavailable_without_square_connection_is_not_a_zero_day(app):
    from datetime import date
    from backend.daily_close import _sales_summary_for_day
    with app.app_context():
        _, location = _sales_org("Sales NoConn")
        summary = _sales_summary_for_day(None, location, date(2026, 8, 30))
        assert summary["salesStatus"] == "unavailable"
        assert summary["salesUnavailableReason"]


def test_sales_summary_unavailable_when_unmapped_or_unsynced_and_available_when_verified_zero(app):
    from datetime import date
    from backend.daily_close import _sales_summary_for_day
    with app.app_context():
        organization, location = _sales_org("Sales Zero")
        connection = SquareConnection(organization_id=organization.id, environment="sandbox", square_merchant_id="m-zero", status="connected", sync_status="idle", last_sync_at=None)
        db.session.add(connection)
        db.session.flush()
        sq = SquareLocation(square_connection_id=connection.id, square_location_id="LOC-Z", name="K", status="ACTIVE", raw_payload_json={})
        db.session.add(sq)
        db.session.flush()
        day = date(2026, 8, 30)
        assert _sales_summary_for_day(connection, location, day)["salesStatus"] == "unavailable"  # unmapped
        db.session.add(SquareLocationMapping(square_location_id=sq.id, restaurant_location_id=location.id, mapped_by_user_id=User.query.filter_by(email=LOCAL_OWNER_EMAIL).first().id))
        db.session.flush()
        unsynced = _sales_summary_for_day(connection, location, day)
        assert unsynced["salesStatus"] == "unavailable" and "synced" in unsynced["salesUnavailableReason"]
        connection.last_sync_at = datetime(2026, 8, 31, 12, 0, tzinfo=timezone.utc)
        db.session.flush()
        ok = _sales_summary_for_day(connection, location, day)
        assert ok["salesStatus"] == "available" and ok["salesUnavailableReason"] is None
        assert ok["netSales"] == 0 and ok["orders"] == 0  # a verified zero day stays available
        connection.status = "disconnected"
        assert _sales_summary_for_day(connection, location, day)["salesStatus"] == "unavailable"
        db.session.rollback()


def test_in_progress_or_failed_order_import_makes_sales_unavailable(app, monkeypatch):
    from datetime import date
    import backend.daily_close as dc
    with app.app_context():
        organization, location = _sales_org("Sales Fresh")
        owner = User.query.filter_by(email=LOCAL_OWNER_EMAIL).first()
        connection = SquareConnection(organization_id=organization.id, environment="sandbox", square_merchant_id="m-fresh", status="connected", sync_status="idle", last_sync_at=datetime(2026, 8, 31, 12, 0, tzinfo=timezone.utc))
        db.session.add(connection)
        db.session.flush()
        sq = SquareLocation(square_connection_id=connection.id, square_location_id="LOC-F", name="K", status="ACTIVE", raw_payload_json={})
        db.session.add(sq)
        db.session.flush()
        db.session.add(SquareLocationMapping(square_location_id=sq.id, restaurant_location_id=location.id, mapped_by_user_id=owner.id, mapped_at=datetime(2026, 1, 1, tzinfo=timezone.utc)))
        db.session.flush()
        job = SquareSyncJob(square_connection_id=connection.id, job_type="orders", status="completed", completed_at=datetime(2026, 8, 31, 12, 0, tzinfo=timezone.utc),
                            cursor_json={"startAt": "2026-08-30T04:00:00Z", "endAt": "2026-08-31T04:00:00Z", "locationIds": ["LOC-F"]})
        db.session.add(job)
        db.session.flush()
        for state, expected in (("refreshing", "unavailable"), ("temporarily_unavailable", "unavailable"), ("current", "available")):
            monkeypatch.setattr(dc, "ensure_square_orders_fresh", lambda *a, _s=state, **k: {"state": _s, "refreshed": False})
            snapshot, *_ = dc._build_daily_close_snapshot(organization, location, date(2026, 8, 30))
            assert snapshot["sales"]["salesStatus"] == expected, state
        # Recently-synced day does not prove a different, never-imported business date.
        monkeypatch.setattr(dc, "ensure_square_orders_fresh", lambda *a, **k: {"state": "current", "refreshed": False})
        other, *_ = dc._build_daily_close_snapshot(organization, location, date(2026, 8, 20))
        assert other["sales"]["salesStatus"] == "unavailable"
        assert "imported" in other["sales"]["salesUnavailableReason"]

        # A covering import must stay valid after many newer, unrelated imports (no row cap).
        for i in range(205):
            db.session.add(SquareSyncJob(square_connection_id=connection.id, job_type="orders", status="completed", completed_at=datetime(2026, 9, 1, 12, 0, tzinfo=timezone.utc) + timedelta(minutes=i),
                                         cursor_json={"startAt": "2026-09-01T04:00:00Z", "endAt": "2026-09-02T04:00:00Z", "locationIds": ["LOC-F"]}))
        db.session.flush()
        covered, *_ = dc._build_daily_close_snapshot(organization, location, date(2026, 8, 30))
        assert covered["sales"]["salesStatus"] == "available"

        # Two Square locations mapped to one restaurant location, each imported separately for the full day.
        sq2 = SquareLocation(square_connection_id=connection.id, square_location_id="LOC-F2", name="K2", status="ACTIVE", raw_payload_json={})
        db.session.add(sq2)
        db.session.flush()
        db.session.add(SquareLocationMapping(square_location_id=sq2.id, restaurant_location_id=location.id, mapped_by_user_id=owner.id, mapped_at=datetime(2026, 1, 1, tzinfo=timezone.utc)))
        db.session.flush()
        window = {"startAt": "2026-08-29T04:00:00Z", "endAt": "2026-08-30T04:00:00Z"}
        db.session.add(SquareSyncJob(square_connection_id=connection.id, job_type="orders", status="completed", completed_at=datetime(2026, 9, 3, 12, 0, tzinfo=timezone.utc), cursor_json={**window, "locationIds": ["LOC-F"]}))
        partial, *_ = dc._build_daily_close_snapshot(organization, location, date(2026, 8, 29))
        assert partial["sales"]["salesStatus"] == "unavailable"  # LOC-F2 not imported for that day yet
        db.session.add(SquareSyncJob(square_connection_id=connection.id, job_type="orders", status="completed", completed_at=datetime(2026, 9, 3, 12, 5, tzinfo=timezone.utc), cursor_json={**window, "locationIds": ["LOC-F2"]}))
        combined, *_ = dc._build_daily_close_snapshot(organization, location, date(2026, 8, 29))
        assert combined["sales"]["salesStatus"] == "available"
        db.session.rollback()
