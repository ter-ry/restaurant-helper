"""Sales coverage / confirmed-zero / net-unmapped report contract (#315 Milestone D).

Toronto (UTC-4 in August).  Local day 2026-08-30 = 2026-08-30T04:00Z .. 2026-08-31T04:00Z.
"""
from __future__ import annotations

from datetime import date, datetime, timezone
from decimal import Decimal
from uuid import uuid4

from backend.extensions import db
from backend.models import (
    RestaurantLocation,
    SquareConnection,
    SquareDailySalesSummary,
    SquareLocation,
    SquareLocationMapping,
    SquareOrder,
    SquareOrderLine,
    SquareSyncJob,
    User,
)
from backend.reporting import build_report
from backend.seed import LOCAL_OWNER_EMAIL
from backend.tests.conftest import make_operational_organization

DAY = date(2026, 8, 30)
DAY_START = "2026-08-30T04:00:00Z"
DAY_END = "2026-08-31T04:00:00Z"
UTC = timezone.utc


def _setup(square_ids=("LOC-A",), *, status="connected", synced=True):
    owner = User.query.filter_by(email=LOCAL_OWNER_EMAIL).first()
    org = make_operational_organization(owner, name=f"Coverage {uuid4().hex[:8]}", location_name="Queen St")
    location = RestaurantLocation.query.filter_by(organization_id=org.id).first()
    location.timezone = "America/Toronto"
    connection = SquareConnection(
        organization_id=org.id, environment="sandbox", square_merchant_id=f"sq-{uuid4().hex[:6]}", status=status, sync_status="idle",
        last_sync_at=datetime(2026, 9, 1, tzinfo=UTC) if synced else None,
    )
    db.session.add(connection)
    db.session.flush()
    for square_id in square_ids:
        sq = SquareLocation(square_connection_id=connection.id, square_location_id=square_id, name=square_id, status="active")
        db.session.add(sq)
        db.session.flush()
        db.session.add(SquareLocationMapping(square_location_id=sq.id, restaurant_location_id=location.id, mapped_at=datetime(2026, 1, 1, tzinfo=UTC)))
    db.session.flush()
    return org, location, connection


def _job(connection, start, end, ids, status="completed", completed=None):
    db.session.add(SquareSyncJob(
        square_connection_id=connection.id, job_type="orders", status=status, completed_at=completed or datetime(2026, 9, 1, tzinfo=UTC),
        cursor_json={"startAt": start, "endAt": end, "locationIds": list(ids)},
    ))
    db.session.flush()


def _order(connection, location, at, *lines, state="COMPLETED"):
    order = SquareOrder(square_connection_id=connection.id, square_order_id=f"o-{uuid4().hex[:10]}", restaurant_location_id=location.id,
                        order_state=state, ordered_at=at, closed_at=at)
    for name, var, gross, discount in lines:
        order.lines.append(SquareOrderLine(line_uid=f"l-{uuid4().hex[:8]}", name=name, square_item_variation_id=var, quantity=Decimal("1"),
                                           gross_amount=Decimal(gross), discount_amount=Decimal(discount)))
    # Square carries the order-level discount total alongside the per-line discounts.
    order.discount_amount = sum((Decimal(line[3]) for line in lines), Decimal("0"))
    db.session.add(order)
    db.session.flush()
    return order


def _report(location, start=DAY, end=DAY):
    return build_report(location=location, view="custom", start=start, end=end)


def test_verified_empty_day_is_a_confirmed_zero(app):
    _, location, connection = _setup()
    _job(connection, DAY_START, DAY_END, ["LOC-A"])
    cov = _report(location)["sales"]["coverage"]
    assert cov["status"] == "verified" and cov["confirmedZero"] is True
    assert (cov["periodDays"], cov["coveredDays"], cov["missingDates"], cov["missingDateCount"]) == (1, 1, [], 0)


def test_weekly_report_exposes_authoritative_prior_period_coverage(app):
    _, location, connection = _setup()
    # Current period is Aug 31-Sep 1; its prior period is Aug 29-30.
    _job(connection, "2026-08-29T04:00:00Z", "2026-08-31T04:00:00Z", ["LOC-A"])
    report = build_report(location=location, view="weekly", start=date(2026, 8, 31), end=date(2026, 9, 1))
    assert report["sales"]["coverage"]["status"] == "unavailable"
    assert report["period"]["priorCoverage"]["status"] == "verified"
    assert report["period"]["priorCoverage"]["coveredDays"] == 2


def test_prior_coverage_both_verified_partial_and_unavailable(app):
    # Current period Aug 31-Sep 1 -> prior period Aug 29-30.
    _, location, connection = _setup()
    _job(connection, "2026-08-31T04:00:00Z", "2026-09-02T04:00:00Z", ["LOC-A"], completed=datetime(2026, 9, 3, tzinfo=UTC))
    weekly = dict(location=location, view="weekly", start=date(2026, 8, 31), end=date(2026, 9, 1))
    # Prior period has no import evidence: unavailable, never a verified zero.
    report = build_report(**weekly)
    assert report["sales"]["coverage"]["status"] == "verified"
    assert report["period"]["priorCoverage"]["status"] == "unavailable"
    assert report["period"]["priorCoverage"].get("confirmedZero") is not True
    # Only one of the two prior days imported: partial, with the missing day named.
    _job(connection, "2026-08-30T04:00:00Z", "2026-08-31T04:00:00Z", ["LOC-A"])
    report = build_report(**weekly)
    prior = report["period"]["priorCoverage"]
    assert prior["status"] == "partial" and prior["coveredDays"] == 1
    assert report["sales"]["coverage"]["status"] == "verified"
    # Both prior days imported: verified alongside verified current coverage.
    _job(connection, "2026-08-29T04:00:00Z", "2026-08-30T04:00:00Z", ["LOC-A"])
    report = build_report(**weekly)
    assert report["period"]["priorCoverage"]["status"] == "verified"
    assert report["sales"]["coverage"]["status"] == "verified"


def test_no_import_evidence_is_unavailable_not_zero(app):
    _, location, _ = _setup()
    report = _report(location)
    cov = report["sales"]["coverage"]
    assert cov["status"] == "unavailable" and cov["confirmedZero"] is False and cov["reason"]
    assert report["exceptions"][0]["type"] == "sales_coverage_incomplete"
    assert report["sales"]["totalCollected"] == 0  # figure unchanged; UI must use coverage, not the number


def test_import_one_second_short_does_not_cover(app):
    _, location, connection = _setup()
    _job(connection, DAY_START, "2026-08-31T03:59:59Z", ["LOC-A"])
    assert _report(location)["sales"]["coverage"]["status"] == "unavailable"


def test_failed_and_running_jobs_are_not_evidence(app):
    _, location, connection = _setup()
    _job(connection, DAY_START, DAY_END, ["LOC-A"], status="failed")
    _job(connection, DAY_START, DAY_END, ["LOC-A"], status="running")
    assert _report(location)["sales"]["coverage"]["status"] == "unavailable"


def test_partial_period_lists_missing_days(app):
    _, location, connection = _setup()
    _job(connection, DAY_START, DAY_END, ["LOC-A"])  # only Aug 30 of Aug 30-Sep 1
    cov = _report(location, DAY, date(2026, 9, 1))["sales"]["coverage"]
    assert cov["status"] == "partial" and cov["confirmedZero"] is False
    assert (cov["periodDays"], cov["coveredDays"], cov["missingDateCount"]) == (3, 1, 2)
    assert cov["missingDates"] == ["2026-08-31", "2026-09-01"]


def test_multi_location_requires_every_mapped_location(app):
    _, location, connection = _setup(("LOC-A", "LOC-B"))
    _job(connection, DAY_START, DAY_END, ["LOC-A"])
    assert _report(location)["sales"]["coverage"]["status"] == "unavailable"
    _job(connection, DAY_START, DAY_END, ["LOC-B"])
    assert _report(location)["sales"]["coverage"]["status"] == "verified"


def test_daily_summary_row_is_not_coverage_evidence(app):
    _, location, connection = _setup()
    db.session.add(SquareDailySalesSummary(
        square_connection_id=connection.id, restaurant_location_id=location.id, sale_date=DAY, gross_amount=Decimal("0"),
        net_amount=Decimal("0"), order_count=0,
    ))
    db.session.flush()
    cov = _report(location)["sales"]["coverage"]
    assert cov["status"] == "unavailable" and cov["confirmedZero"] is False


def test_nonzero_verified_day_is_not_confirmed_zero(app):
    _, location, connection = _setup()
    _job(connection, DAY_START, DAY_END, ["LOC-A"])
    _order(connection, location, datetime(2026, 8, 30, 16, 0, tzinfo=UTC), ("Latte", "V1", "10.00", "0"))
    cov = _report(location)["sales"]["coverage"]
    assert cov["status"] == "verified" and cov["confirmedZero"] is False


def test_disconnected_unmapped_and_unsynced_are_unavailable(app):
    _, location, connection = _setup(status="disconnected")
    _job(connection, DAY_START, DAY_END, ["LOC-A"])
    assert "not connected" in _report(location)["sales"]["coverage"]["reason"]
    _, location2, connection2 = _setup(square_ids=())
    _job(connection2, DAY_START, DAY_END, ["LOC-A"])
    assert "Map this location" in _report(location2)["sales"]["coverage"]["reason"]
    _, location3, connection3 = _setup(synced=False)
    _job(connection3, DAY_START, DAY_END, ["LOC-A"])
    assert "not synced" in _report(location3)["sales"]["coverage"]["reason"]


def test_overlong_period_is_unavailable(app):
    _, location, connection = _setup()
    _job(connection, "2024-01-01T00:00:00Z", "2027-01-01T00:00:00Z", ["LOC-A"])
    cov = _report(location, date(2025, 1, 1), date(2026, 8, 30))["sales"]["coverage"]
    assert cov["status"] == "unavailable"


def test_net_unmapped_sales_hand_computed(app):
    _, location, connection = _setup()
    _job(connection, DAY_START, DAY_END, ["LOC-A"])
    at = datetime(2026, 8, 30, 16, 0, tzinfo=UTC)
    _order(connection, location, at, ("Mystery", "V9", "20.00", "5.00"), ("Mystery", "V9", "10.00", "0"))
    _order(connection, location, at, ("Other", "V8", "30.00", "0"))
    report = _report(location)
    lines = {row["variationId"]: row for row in report["sales"]["unmappedLines"]}
    assert (lines["V9"]["grossAmount"], lines["V9"]["discountAmount"], lines["V9"]["netAmount"]) == (30.0, 5.0, 25.0)
    assert lines["V8"]["netAmount"] == 30.0
    costing = report["costing"]
    assert costing["unmappedSalesAmount"] == 60.0  # gross figure unchanged
    assert costing["unmappedNetSalesAmount"] == 55.0
    assert costing["unmappedNetSalesPercentOfNet"] == 100.0  # 55 of 55 net item sales
    assert report["sales"]["netItemSales"] == 55.0


def test_unmapped_net_nets_fully_refunded_orders_and_flags_partial_refunds(app):
    _, location, connection = _setup()
    _job(connection, DAY_START, DAY_END, ["LOC-A"])
    at = datetime(2026, 8, 30, 16, tzinfo=UTC)
    _order(connection, location, at, ("Latte", "v-latte", "10.00", "0"))                       # no refund
    full = _order(connection, location, at, ("Scone", "v-scone", "6.00", "1.00"))              # collected 5.00
    full.refund_amount = Decimal("5.00")
    c = _report(location)["costing"]
    assert (c["unmappedNetSalesAmount"], c["unmappedRefundedNetAmount"], c["unmappedNetSalesAfterRefundsAmount"]) == (15.0, 5.0, 10.0)
    assert c["unmappedRefundStatus"] == "applied"

    partial = _order(connection, location, at, ("Muffin", "v-muffin", "8.00", "0"))
    partial.refund_amount = Decimal("3.00")
    c = _report(location)["costing"]
    assert c["unmappedRefundStatus"] == "partial_unallocated" and c["unmappedPartialRefundLineCount"] == 1
    assert c["unmappedNetSalesAfterRefundsAmount"] == 18.0  # partial refund is flagged, never guessed onto lines


def test_refund_status_none_without_refunds(app):
    _, location, connection = _setup()
    _job(connection, DAY_START, DAY_END, ["LOC-A"])
    _order(connection, location, datetime(2026, 8, 30, 16, tzinfo=UTC), ("Latte", "v-latte", "10.00", "0"))
    c = _report(location)["costing"]
    assert c["unmappedRefundStatus"] == "none" and c["unmappedNetSalesAfterRefundsAmount"] == 10.0

def test_import_requesting_a_future_end_only_covers_time_before_it_ran(app):
    _, location, connection = _setup()
    # Ran mid-day on Aug 30 (16:00Z = noon local) but asked for the whole day: the afternoon was never imported.
    _job(connection, DAY_START, DAY_END, ["LOC-A"], completed=datetime(2026, 8, 30, 16, 0, tzinfo=UTC))
    cov = _report(location)["sales"]["coverage"]
    assert cov["status"] == "unavailable" and cov["confirmedZero"] is False
    _job(connection, DAY_START, DAY_END, ["LOC-A"], completed=datetime(2026, 8, 31, 4, 0, tzinfo=UTC))
    assert _report(location)["sales"]["coverage"]["status"] == "verified"


def test_import_before_location_mapping_is_not_evidence(app):
    _, location, connection = _setup()
    _job(connection, DAY_START, DAY_END, ["LOC-A"], completed=datetime(2026, 9, 1, tzinfo=UTC))
    mapping = SquareLocationMapping.query.filter_by(restaurant_location_id=location.id).one()
    mapping.mapped_at = datetime(2026, 9, 2, tzinfo=UTC)  # mapped/remapped after the import
    db.session.flush()
    cov = _report(location)["sales"]["coverage"]
    assert cov["status"] == "unavailable" and cov["confirmedZero"] is False
    _job(connection, DAY_START, DAY_END, ["LOC-A"], completed=datetime(2026, 9, 3, tzinfo=UTC))  # re-import under the mapping
    assert _report(location)["sales"]["coverage"]["status"] == "verified"


def test_daily_close_import_window_ending_one_microsecond_before_midnight_is_coverage(app):
    from backend.daily_close import _business_date_bounds

    _, location, connection = _setup()
    start, end = _business_date_bounds(location, DAY)  # the exact window the Daily Close sync-sales endpoint imports
    _job(connection, start.isoformat(), end.isoformat(), ["LOC-A"], completed=datetime(2026, 8, 31, 5, 0, tzinfo=UTC))
    cov = _report(location)["sales"]["coverage"]
    assert cov["status"] == "verified" and cov["confirmedZero"] is True


def test_refund_equal_to_merchandise_is_partial_when_a_service_charge_was_collected(app):
    _, location, connection = _setup()
    _job(connection, DAY_START, DAY_END, ["LOC-A"])
    order = _order(connection, location, datetime(2026, 8, 30, 16, tzinfo=UTC), ("Catering tray", "v-tray", "10.00", "0"))
    order.net_amount = Decimal("15.00")  # $10 merchandise + $5 service charge
    order.refund_amount = Decimal("10.00")
    c = _report(location)["costing"]
    assert c["unmappedRefundStatus"] == "partial_unallocated" and c["unmappedRefundedNetAmount"] == 0.0
    order.refund_amount = Decimal("15.00")
    assert _report(location)["costing"]["unmappedRefundStatus"] == "applied"
