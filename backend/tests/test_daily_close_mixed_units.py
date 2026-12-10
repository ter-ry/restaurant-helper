"""Daily Close reconciliation quantities are unit-safe (#432), Square and Clover alike.

Hand-computed fixture (all inside the 2026-08-30 Toronto business day):
  kg item: manual adjustment +2.5, manual adjustment -0.5      -> other adjustment 2.0 kg
  L item : manual adjustment +28.5                              -> other adjustment 28.5 L
  Mixed total is NOT 30.5; the response carries per-unit values and a null aggregate.
"""
from __future__ import annotations

from decimal import Decimal

import pytest

from backend.daily_close_units import LEGACY_UNIT_BASIS, summarize_quantities
from backend.extensions import db
from backend.models import DailyCloseSession, InventoryItem, InventoryMovement, InventoryWasteEvent
from backend.tests.test_daily_close_acceptance import DAY, IN_DAY, OUT_OF_DAY, _get as _square_get, _open as _square_open, _post as _square_post, _setup
from backend.tests.test_daily_close_clover import _get as _clover_get, cafe, no_square  # noqa: F401  (fixtures)


def _item(org_id, location_id, name, unit):
    item = InventoryItem(organization_id=org_id, location_id=location_id, name=name, normalized_name=f"{name.lower()}-{unit}", stock_unit=unit, current_on_hand=Decimal("10"), average_unit_cost=Decimal("2.00"))
    db.session.add(item)
    db.session.flush()
    return item


_seq = [0]


def _move(org_id, location_id, item, delta, source="manual adjustment", when=IN_DAY, unit=None):
    _seq[0] += 1
    movement = InventoryMovement(organization_id=org_id, location_id=location_id, inventory_item_id=item.id, quantity_delta=Decimal(str(delta)), quantity_before=Decimal("0"), quantity_after=Decimal("0"), unit=unit or item.stock_unit, source_type=source, source_record_id=f"mixed-{_seq[0]}", created_at=when)
    db.session.add(movement)
    db.session.flush()
    return movement


def _waste(org_id, location_id, item, qty):
    movement = _move(org_id, location_id, item, -Decimal(str(qty)), "inventory waste")
    db.session.add(InventoryWasteEvent(organization_id=org_id, location_id=location_id, inventory_item_id=item.id, inventory_movement_id=movement.id, quantity=Decimal(str(qty)), unit=item.stock_unit, reason="spoiled", occurred_at=IN_DAY, unit_cost=Decimal("2.00"), total_cost=Decimal(str(qty)) * 2))


def _seed_mixed(org_id, location_id):
    kg = _item(org_id, location_id, "Chicken", "kg")
    litre = _item(org_id, location_id, "Milk", "L")
    _move(org_id, location_id, kg, 2.5)
    _move(org_id, location_id, kg, -0.5)
    _move(org_id, location_id, litre, 28.5)
    _move(org_id, location_id, kg, -9, when=OUT_OF_DAY)  # other day: excluded
    _move(org_id, location_id, kg, -4, "square sale consumption")  # POS consumption: excluded as before
    _move(org_id, location_id, kg, 7, "invoice receipt")  # receipt: excluded as before
    _waste(org_id, location_id, kg, 1)
    _waste(org_id, location_id, litre, 3)
    _move(org_id, location_id, kg, -0.25, "stock count reconciliation")
    db.session.commit()


def _assert_mixed(rec):
    assert rec["otherAdjustmentQuantity"] is None and rec["otherAdjustmentMixedUnits"] is True
    assert rec["otherAdjustmentUnit"] is None
    assert rec["otherAdjustmentByUnit"] == [{"unit": "kg", "quantity": 2.0}, {"unit": "L", "quantity": 28.5}] or rec["otherAdjustmentByUnit"] == [{"unit": "L", "quantity": 28.5}, {"unit": "kg", "quantity": 2.0}]
    # waste: kg + L also mixed; the cost is a currency amount and stays an exact total
    assert rec["recordedWasteQuantity"] is None and rec["recordedWasteMixedUnits"] is True
    assert {(r["unit"], r["quantity"]) for r in rec["recordedWasteByUnit"]} == {("kg", 1.0), ("L", 3.0)}
    assert rec["recordedWasteCost"] == 8.0
    # a single-unit bucket keeps the legacy number and gains an explicit unit
    assert (rec["physicalCountCorrectionQuantity"], rec["physicalCountCorrectionUnit"], rec["physicalCountCorrectionMixedUnits"]) == (-0.25, "kg", False)


def test_summarize_quantities_rules():
    assert summarize_quantities([]) == {"quantity": 0.0, "unit": None, "byUnit": [], "mixedUnits": False}  # real zero, nothing recorded
    assert summarize_quantities([("2.5", "kg"), ("-0.5", " KG ")])["quantity"] == 2.0  # identical unit after normalisation
    single = summarize_quantities([(5, "kg"), (-5, "kg")])
    assert (single["quantity"], single["unit"], single["mixedUnits"]) == (0.0, "kg", False)  # returns net to a true zero with a unit
    mixed = summarize_quantities([(1, "kg"), (1, "g"), (-1, "kg")])
    assert mixed["quantity"] is None and mixed["unit"] is None and mixed["mixedUnits"] is True
    assert {(r["unit"], r["quantity"]) for r in mixed["byUnit"]} == {("kg", 0.0), ("g", 1.0)}  # kg and g are never converted or merged


def test_square_close_mixed_units_have_no_single_total_and_freeze_unchanged(app, client, monkeypatch):
    org_id, location_id, _ = _setup(app, client, monkeypatch)
    _seed_mixed(org_id, location_id)
    snap = _square_get(client, location_id).get_json()["snapshot"]
    _assert_mixed(snap["reconciliation"])

    session_id = _square_open(client, location_id)["session"]["id"]
    final = _square_post(client, f"/api/pilot/daily-close/{session_id}/finalize")
    assert final.status_code == 200, final.get_data(as_text=True)
    frozen = final.get_json()["snapshot"]["reconciliation"]
    _assert_mixed(frozen)

    # Later movements (even one in the same day) never move the frozen quantities.
    _move(org_id, location_id, _item(org_id, location_id, "Eggs", "dozen"), 5)
    db.session.commit()
    reread = _square_get(client, location_id).get_json()
    assert reread["session"]["status"] == "COMPLETED"
    assert reread["session"]["summarySnapshot"]["reconciliation"] == frozen


def test_square_single_unit_and_empty_day_keep_legacy_numbers_with_an_explicit_unit(app, client, monkeypatch):
    org_id, location_id, _ = _setup(app, client, monkeypatch)
    empty = _square_get(client, location_id).get_json()["snapshot"]["reconciliation"]
    assert (empty["otherAdjustmentQuantity"], empty["otherAdjustmentUnit"], empty["otherAdjustmentByUnit"], empty["otherAdjustmentMixedUnits"]) == (0.0, None, [], False)

    kg = _item(org_id, location_id, "Chicken", "kg")
    _move(org_id, location_id, kg, 2.5)
    _move(org_id, location_id, kg, -2.5)  # a return/negative adjustment that nets to a true zero, distinct from "nothing recorded"
    db.session.commit()
    rec = _square_get(client, location_id).get_json()["snapshot"]["reconciliation"]
    assert (rec["otherAdjustmentQuantity"], rec["otherAdjustmentUnit"], rec["otherAdjustmentMixedUnits"]) == (0.0, "kg", False)
    assert rec["otherAdjustmentByUnit"] == [{"unit": "kg", "quantity": 0.0}]


def test_legacy_frozen_unitless_snapshot_is_flagged_not_recomputed(app, client, monkeypatch):
    org_id, location_id, _ = _setup(app, client, monkeypatch)
    _seed_mixed(org_id, location_id)
    session_id = _square_open(client, location_id)["session"]["id"]
    assert _square_post(client, f"/api/pilot/daily-close/{session_id}/finalize").status_code == 200
    # Simulate a close frozen before #432 (unitless aggregate of mixed units, +30.5).
    record = db.session.get(DailyCloseSession, session_id)
    legacy = dict(record.summary_snapshot_json)
    rec = {k: v for k, v in legacy["reconciliation"].items() if not k.endswith(("Unit", "ByUnit", "MixedUnits"))}
    rec["otherAdjustmentQuantity"] = 30.5
    legacy["reconciliation"] = rec
    record.summary_snapshot_json = legacy
    db.session.commit()
    stored_before = dict(db.session.get(DailyCloseSession, session_id).summary_snapshot_json["reconciliation"])

    body = _square_get(client, location_id).get_json()
    for served in (body["session"]["summarySnapshot"]["reconciliation"], body["snapshot"]["reconciliation"]):
        assert served["otherAdjustmentQuantity"] == 30.5  # honest: shown as frozen, not inferred or recomputed
        assert served["unitBasis"] == LEGACY_UNIT_BASIS and "otherAdjustmentByUnit" not in served
    db.session.expire_all()
    assert db.session.get(DailyCloseSession, session_id).summary_snapshot_json["reconciliation"] == stored_before  # stored row untouched


def test_clover_close_mixed_units_match_square_contract(app, client, cafe):  # noqa: F811
    org, location, _ = cafe
    _seed_mixed(org.id, location.id)
    snap = _clover_get(client, location.id).get_json()["snapshot"]
    assert snap["provider"] == "clover"
    _assert_mixed(snap["reconciliation"])


@pytest.mark.parametrize("who", ["square", "clover"])
def test_unit_fields_never_cross_tenants(app, client, monkeypatch, who, request):
    if who == "square":
        org_id, location_id, _ = _setup(app, client, monkeypatch)
        getter = _square_get
    else:
        org, location, _ = request.getfixturevalue("cafe")
        org_id, location_id, getter = org.id, location.id, _clover_get
    other_org_id, other_location_id, _ = _setup_other(app, monkeypatch)
    _seed_mixed(other_org_id, other_location_id)  # another tenant's movements must not leak in
    rec = getter(client, location_id).get_json()["snapshot"]["reconciliation"]
    assert (rec["otherAdjustmentQuantity"], rec["otherAdjustmentByUnit"], rec["recordedWasteByUnit"]) == (0.0, [], [])


def _setup_other(app, monkeypatch):
    from uuid import uuid4
    from backend.models import RestaurantLocation, User
    from backend.seed import LOCAL_OWNER_EMAIL
    from backend.tests.conftest import make_operational_organization
    owner = User.query.filter_by(email=LOCAL_OWNER_EMAIL).first()
    org = make_operational_organization(owner, name=f"Other {uuid4().hex[:8]}", location_name="Other St", enabled_modules=("INVENTORY", "DAILY_CLOSE"))
    location = RestaurantLocation.query.filter_by(organization_id=org.id).first()
    return org.id, location.id, None
