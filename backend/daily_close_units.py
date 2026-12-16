"""Unit-safe quantity aggregation for Daily Close reconciliation (#432).

Quantities are only added together within one identical (case/whitespace-normalised) unit.
Mixed units never produce a single number: ``quantity`` is ``None`` and the per-unit breakdown
carries the values.  Provider-neutral: used by both the Square and Clover Daily Close paths.
"""

from __future__ import annotations

from decimal import Decimal
from typing import Any, Iterable

LEGACY_UNIT_BASIS = "legacy_unitless"
RECONCILIATION_UNIT_FIELDS = ("recordedWaste", "otherAdjustment", "physicalCountCorrection")


def _unit_key(unit: Any) -> str:
    return " ".join(str(unit or "").split()).lower()


def summarize_quantities(rows: Iterable[tuple[Any, Any]]) -> dict[str, Any]:
    """Return ``{quantity, unit, byUnit, mixedUnits}`` for ``(quantity, unit)`` pairs.

    - no rows: ``quantity`` 0, ``unit`` None, ``byUnit`` [] (a real zero, nothing recorded)
    - one unit: ``quantity`` is the signed sum (negatives/returns net off) with that ``unit``
    - several units: ``quantity``/``unit`` are None and ``byUnit`` lists each unit's signed sum
    """
    totals: dict[str, Decimal] = {}
    labels: dict[str, str] = {}
    for quantity, unit in rows:
        key = _unit_key(unit)
        labels.setdefault(key, " ".join(str(unit or "").split()) or "each")
        totals[key] = totals.get(key, Decimal("0")) + Decimal(str(quantity or 0))
    by_unit = [{"unit": labels[key], "quantity": float(totals[key])} for key in sorted(totals)]
    if not by_unit:
        return {"quantity": 0.0, "unit": None, "byUnit": [], "mixedUnits": False}
    if len(by_unit) == 1:
        return {"quantity": by_unit[0]["quantity"], "unit": by_unit[0]["unit"], "byUnit": by_unit, "mixedUnits": False}
    return {"quantity": None, "unit": None, "byUnit": by_unit, "mixedUnits": True}


def reconciliation_unit_fields(waste: Iterable[tuple[Any, Any]], other: Iterable[tuple[Any, Any]], count: Iterable[tuple[Any, Any]]) -> dict[str, Any]:
    """Build the additive reconciliation keys (legacy numeric keys keep their names)."""
    out: dict[str, Any] = {}
    for prefix, legacy, rows in (
        ("recordedWaste", "recordedWasteQuantity", waste),
        ("otherAdjustment", "otherAdjustmentQuantity", other),
        ("physicalCountCorrection", "physicalCountCorrectionQuantity", count),
    ):
        summary = summarize_quantities(rows)
        out[legacy] = summary["quantity"]
        out[f"{prefix}Unit"] = summary["unit"]
        out[f"{prefix}ByUnit"] = summary["byUnit"]
        out[f"{prefix}MixedUnits"] = summary["mixedUnits"]
    return out


def mark_legacy_unitless(snapshot: dict[str, Any]) -> dict[str, Any]:
    """Return a copy of a *frozen* snapshot, flagging pre-#432 unitless reconciliation honestly.

    The stored snapshot is never recomputed or rewritten: quantities stay as frozen and only a
    ``unitBasis`` marker is added to the outgoing copy so clients do not invent a unit.
    """
    reconciliation = snapshot.get("reconciliation") if isinstance(snapshot, dict) else None
    if not isinstance(reconciliation, dict) or "otherAdjustmentQuantity" not in reconciliation:
        return snapshot
    if "otherAdjustmentByUnit" in reconciliation:
        return snapshot
    return {**snapshot, "reconciliation": {**reconciliation, "unitBasis": LEGACY_UNIT_BASIS}}
