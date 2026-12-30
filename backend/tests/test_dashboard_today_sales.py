"""Dashboard "Today" sales follow the location's POS and business date (#315).

The card read only Square daily summaries, which are keyed by UTC date: Clover locations always showed nothing and a
Toronto evening showed the wrong day. It now agrees with the Daily report it links to.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest

import backend.pilot_api as pilot_module
import backend.reporting as reporting_module
from backend.extensions import db
from backend.models import SquareConnection, SquareDailySalesSummary, SquareOrder, SquareOrderLine
from backend.tests.test_daily_close_clover import _clover_cafe, _login, _order, _pay, _select

# Sunday 2026-08-30 21:00 in Toronto is already 2026-08-31 in UTC.
EVENING = datetime(2026, 8, 31, 1, 0, tzinfo=timezone.utc)
TODAY = "2026-08-30"


@pytest.fixture()
def cafe(app, client, monkeypatch):
    real_business_date = reporting_module._business_date_for_location
    monkeypatch.setattr(pilot_module, "_now", lambda: EVENING)
    monkeypatch.setattr(reporting_module, "_business_date_for_location", lambda location, value=None: real_business_date(location, value or EVENING))
    _login(client)
    org, location, connection = _clover_cafe()
    _select(client, org.id)
    return org, location, connection


def _dashboard_today(client):
    response = client.get("/api/pilot/dashboard")
    assert response.status_code == 200, response.get_data(as_text=True)
    return response.get_json()["insights"]["today"]


def _daily_report_sales(client):
    response = client.get("/api/pilot/reports", query_string={"view": "daily"})
    assert response.status_code == 200, response.get_data(as_text=True)
    return response.get_json()["sales"]


def test_clover_location_shows_its_own_sales_for_the_local_day(client, cafe):
    org, location, connection = cafe
    _order(org, location, connection, [_pay(1130, 130)])
    db.session.commit()
    today, report = _dashboard_today(client), _daily_report_sales(client)
    assert today["businessDate"] == TODAY
    assert (today["totalCollected"], today["orderCount"]) == (report["totalCollected"], report["orderCount"]) == (11.3, 1)
    assert today["coverage"]["status"] == "verified"


def test_clover_day_without_a_verifiable_total_has_no_figures_rather_than_zero(client, cafe):
    today = _dashboard_today(client)  # nothing stored
    assert (today["totalCollected"], today["orderCount"]) == (None, None)
    assert today["coverage"]["status"] == "unavailable" and today["coverage"]["reason"]


def _square_location():
    org, location, _ = _clover_cafe(connection_status="disconnected")
    connection = SquareConnection(organization_id=org.id, status="connected", access_token_ciphertext="x")
    db.session.add(connection)
    db.session.flush()
    return org, location, connection


def _square_order(location, connection, order_id, at, amount):
    order = SquareOrder(
        square_connection_id=connection.id, square_order_id=order_id, square_location_id="LOC-1",
        restaurant_location_id=location.id, order_state="COMPLETED", ordered_at=at, closed_at=at,
        gross_amount=Decimal(amount), net_amount=Decimal(amount), raw_payload_json={},
    )
    order.lines.append(SquareOrderLine(line_uid=f"{order_id}-1", name="Latte", quantity=Decimal("1"), gross_amount=Decimal(amount), net_amount=Decimal(amount)))
    db.session.add(order)


def _utc_summary(location, connection, sale_date, amount):
    db.session.add(SquareDailySalesSummary(
        square_connection_id=connection.id, square_location_id="LOC-1", restaurant_location_id=location.id,
        sale_date=sale_date, gross_amount=Decimal(amount), net_amount=Decimal(amount), order_count=1,
    ))


@pytest.fixture()
def square_cafe(app, client, monkeypatch):
    real_business_date = reporting_module._business_date_for_location
    monkeypatch.setattr(pilot_module, "_now", lambda: EVENING)
    monkeypatch.setattr(reporting_module, "_business_date_for_location", lambda location, value=None: real_business_date(location, value or EVENING))
    _login(client)
    org, location, connection = _square_location()
    _select(client, org.id)
    db.session.commit()
    return org, location, connection


def test_square_today_is_the_local_day_not_the_utc_day(client, square_cafe):
    _, location, connection = square_cafe
    # A $7 sale at 20:30 today (31st in UTC) and a $5 sale at 21:00 yesterday (30th in UTC).
    today_sale, yesterday_sale = EVENING - timedelta(minutes=30), EVENING - timedelta(days=1)
    _square_order(location, connection, "today", today_sale, "7")
    _square_order(location, connection, "yesterday", yesterday_sale, "5")
    _utc_summary(location, connection, today_sale.date(), "7")
    _utc_summary(location, connection, yesterday_sale.date(), "5")
    db.session.commit()
    today = _dashboard_today(client)
    assert (today["businessDate"], today["totalCollected"], today["orderCount"]) == (TODAY, 7.0, 1)
    assert _daily_report_sales(client)["totalCollected"] == 7.0


def test_yesterday_evening_is_not_shown_as_today_when_today_has_no_orders(client, square_cafe):
    _, location, connection = square_cafe
    at = EVENING - timedelta(days=1)  # 29th 21:00 local, UTC date = 30th
    _square_order(location, connection, "yesterday", at, "5")
    _utc_summary(location, connection, at.date(), "5")
    db.session.commit()
    today, report = _dashboard_today(client), _daily_report_sales(client)
    assert (today["totalCollected"], today["orderCount"]) == (report["totalCollected"], report["orderCount"]) == (0.0, 0)
    assert today["coverage"]["status"] == "unavailable" and today["coverage"]["confirmedZero"] is False


def test_square_summary_stands_in_only_when_no_orders_are_stored(client, square_cafe):
    _, location, connection = square_cafe
    _utc_summary(location, connection, EVENING.date() - timedelta(days=1), "9")  # dated the local today
    db.session.commit()
    today = _dashboard_today(client)
    assert (today["totalCollected"], today["orderCount"]) == (9.0, 1)
