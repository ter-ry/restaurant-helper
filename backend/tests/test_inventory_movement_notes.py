"""Waste-event notes are exposed on inventory movement records (list + report), with one query per list (#315)."""
from __future__ import annotations

from decimal import Decimal

from backend.extensions import db
from backend.models import InventoryItem, User
from backend.reporting import build_report
from backend.seed import LOCAL_OWNER_EMAIL
from backend.tests.test_final_core_features import csrf_headers, login, select_org
from backend.tests.conftest import make_operational_organization


def test_waste_note_is_exposed_on_movement_and_blank_for_other_sources(app, client):
    login(client)
    owner = User.query.filter_by(email=LOCAL_OWNER_EMAIL).first()
    org = make_operational_organization(owner, name="Notes cafe", location_name="Kitchen")
    location = org.locations[0]
    select_org(client, org.id)
    with app.app_context():
        item = InventoryItem(organization_id=org.id, location_id=location.id, name="Milk", normalized_name="milk", stock_unit="litre", current_on_hand=Decimal("10"), average_unit_cost=Decimal("3.25"), active=True)
        db.session.add(item)
        db.session.commit()
        item_id = item.id
    assert client.post("/api/pilot/inventory/waste-events", json={"inventoryItemId": item_id, "quantity": 2, "unit": "litre", "reason": "spoilage / expired", "note": "Fridge left open overnight"}, headers=csrf_headers(client)).status_code == 201
    assert client.post(f"/api/pilot/inventory/items/{item_id}/adjustments", json={"movementType": "manual increase", "quantityDelta": 1, "reason": "recount"}, headers=csrf_headers(client)).status_code == 201
    with app.app_context():
        from backend.models import RestaurantLocation
        movements = build_report(location=RestaurantLocation.query.get(location.id), view="weekly")["inventory"]["recentMovements"]
    by_source = {m["sourceType"]: m for m in movements}
    assert by_source["inventory waste"]["note"] == "Fridge left open overnight"
    assert by_source["inventory waste"]["reason"] == "spoilage / expired"
    assert all(m["note"] == "" for m in movements if m["sourceType"] != "inventory waste")
