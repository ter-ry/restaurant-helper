"""Dashboard operational attention follows the location's POS and business day (#315).

"Daily Close is outstanding" was raised only from Square sales (Clover-only locations never got it), compared the
close's business date with the UTC date, and Square tiles showed on Clover locations.
"""
from __future__ import annotations

from datetime import date, datetime, timezone

import pytest

import backend.pilot_api as pilot_module
from backend.extensions import db
from backend.models import DailyCloseSession, SquareCatalogObject, SquareConnection, SquareOrder
from backend.tests.test_daily_close_clover import _clover_cafe, _login, _order, _pay, _select

# Sunday 2026-08-30 21:00 in Toronto is already 2026-08-31 in UTC.
EVENING = datetime(2026, 8, 31, 1, 0, tzinfo=timezone.utc)
BUSINESS_DATE = date(2026, 8, 30)


@pytest.fixture()
def cafe(app, client, monkeypatch):
    monkeypatch.setattr(pilot_module, "_now", lambda: EVENING)
    _login(client)
    org, location, connection = _clover_cafe()
    _select(client, org.id)
    return org, location, connection


def _attention(client):
    response = client.get("/api/pilot/dashboard")
    assert response.status_code == 200, response.get_data(as_text=True)
    return response.get_json()


def _close(org, location, status, business_date=BUSINESS_DATE):
    db.session.add(DailyCloseSession(organization_id=org.id, location_id=location.id, business_date=business_date, status=status))
    db.session.commit()


def test_clover_location_with_sales_and_no_close_is_outstanding(client, cafe):
    org, location, connection = cafe
    assert _attention(client)["operationalAttention"]["dailyClose"]["count"] == 0  # no sales evidence yet
    _order(org, location, connection, [_pay(1130, 130)])
    db.session.commit()
    body = _attention(client)
    assert body["operationalAttention"]["dailyClose"] == {"count": 1, "severity": "attention"}


def test_clover_cancelled_orders_alone_are_not_sales_evidence(client, cafe):
    org, location, connection = cafe
    _order(org, location, connection, [_pay(1130, 130)], status="cancelled")
    db.session.commit()
    assert _attention(client)["operationalAttention"]["dailyClose"]["count"] == 0


@pytest.mark.parametrize("status,outstanding,workflow", [("DRAFT", 1, "In progress"), ("COMPLETED", 0, "Complete")])
def test_close_is_matched_on_the_location_business_date_not_utc(client, cafe, status, outstanding, workflow):
    org, location, connection = cafe
    _order(org, location, connection, [_pay(1130, 130)])
    _close(org, location, status)
    body = _attention(client)
    assert body["operationalAttention"]["dailyClose"]["count"] == outstanding
    assert body["workflow"]["close"] == workflow


def test_clover_location_does_not_show_another_locations_square_problems(client, cafe):
    org, _, _ = cafe
    square = SquareConnection(organization_id=org.id, status="connected", sync_error="boom", access_token_ciphertext="x")
    db.session.add(square)
    db.session.flush()
    db.session.add(SquareCatalogObject(square_connection_id=square.id, square_object_id="v1", object_type="ITEM_VARIATION"))
    db.session.commit()
    assert _attention(client)["operationalAttention"]["square"] == {"syncErrorCount": 0, "unmappedVariationCount": 0, "severity": "none"}


def test_square_location_keeps_its_daily_close_and_sync_attention(app, client, monkeypatch):
    monkeypatch.setattr(pilot_module, "_now", lambda: EVENING)
    _login(client)
    org, location, clover = _clover_cafe(connection_status="disconnected")
    _select(client, org.id)
    square = SquareConnection(organization_id=org.id, status="connected", sync_error="boom", access_token_ciphertext="x")
    db.session.add(square)
    db.session.flush()
    db.session.add(SquareOrder(square_connection_id=square.id, square_order_id="s1", restaurant_location_id=location.id, order_state="COMPLETED"))
    db.session.commit()

    attention = _attention(client)["operationalAttention"]
    assert attention["dailyClose"]["count"] == 1
    assert attention["square"]["syncErrorCount"] == 1
