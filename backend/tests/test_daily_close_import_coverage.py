"""Daily Close full-day import coverage shares Reports' evidence rules (#315 Milestone D follow-up).

Toronto (UTC-4 in August).  Local day 2026-08-30 = 2026-08-30T04:00Z .. 2026-08-31T04:00Z.
"""
from __future__ import annotations

from datetime import datetime, timezone

from backend.daily_close import _business_date_bounds, _order_import_covers_day
from backend.extensions import db
from backend.models import SquareLocation, SquareLocationMapping, SquareConnection, RestaurantLocation
from backend.tests.test_reporting_sales_coverage import DAY, UTC, _job, _setup


def _covers(location, connection, day=DAY):
    start, end = _business_date_bounds(location, day)
    return _order_import_covers_day(connection, location, start, end)


def _full(location, day=DAY):
    start, end = _business_date_bounds(location, day)
    return start.isoformat(), end.isoformat()


def test_full_day_import_after_midnight_covers(app):
    _, location, connection = _setup()
    s, e = _full(location)
    _job(connection, s, e, ["LOC-A"], completed=datetime(2026, 8, 31, 5, 0, tzinfo=UTC))
    assert _covers(location, connection) is True


def test_future_end_is_capped_at_completion_time(app):
    _, location, connection = _setup()
    s, e = _full(location)
    _job(connection, s, e, ["LOC-A"], completed=datetime(2026, 8, 30, 16, 0, tzinfo=UTC))  # noon local, asked for whole day
    assert _covers(location, connection) is False


def test_import_before_mapping_is_not_evidence(app):
    _, location, connection = _setup()
    s, e = _full(location)
    _job(connection, s, e, ["LOC-A"], completed=datetime(2026, 9, 1, tzinfo=UTC))
    mapping = SquareLocationMapping.query.filter_by(restaurant_location_id=location.id).one()
    mapping.mapped_at = datetime(2026, 9, 2, tzinfo=UTC)
    db.session.flush()
    assert _covers(location, connection) is False
    _job(connection, s, e, ["LOC-A"], completed=datetime(2026, 9, 3, tzinfo=UTC))
    assert _covers(location, connection) is True


def test_no_mapped_square_location_is_never_covered(app):
    _, location, connection = _setup()
    s, e = _full(location)
    _job(connection, s, e, ["LOC-A"])
    SquareLocationMapping.query.filter_by(restaurant_location_id=location.id).delete()
    db.session.flush()
    assert _covers(location, connection) is False


def test_multi_location_needs_every_mapped_location_and_combines_separate_imports(app):
    _, location, connection = _setup(("LOC-A", "LOC-B"))
    s, e = _full(location)
    _job(connection, s, e, ["LOC-A"])
    assert _covers(location, connection) is False
    _job(connection, s, e, ["LOC-B"])
    assert _covers(location, connection) is True


def test_failed_job_and_short_window_are_not_evidence(app):
    _, location, connection = _setup()
    s, e = _full(location)
    _job(connection, s, e, ["LOC-A"], status="failed")
    _job(connection, "2026-08-30T04:00:00+00:00", "2026-08-31T03:59:00+00:00", ["LOC-A"])
    assert _covers(location, connection) is False


def test_other_day_import_does_not_cover_and_timezone_bounds_respected(app):
    _, location, connection = _setup()
    # A UTC-calendar-day import (00:00Z-24:00Z) is not the Toronto business day.
    _job(connection, "2026-08-30T00:00:00Z", "2026-08-30T23:59:59.999999Z", ["LOC-A"])
    assert _covers(location, connection) is False
