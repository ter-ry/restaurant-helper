import type { PilotDailyCloseSnapshot } from "../pilotApi";

type Reconciliation = NonNullable<PilotDailyCloseSnapshot["reconciliation"]>;
export type ReconciliationKey = "recordedWaste" | "otherAdjustment" | "physicalCountCorrection";

export interface UnitDisplay {
  /** "none": nothing recorded. "unavailable": value unknown (never shown as 0). */
  kind: "none" | "value" | "unavailable";
  text: string;
  legacy: boolean;
}

function fmt(quantity: number, signed: boolean) {
  const n = Number(quantity);
  const body = Number.isInteger(n) ? String(Math.abs(n)) : Math.abs(n).toFixed(2).replace(/\.?0+$/, "");
  const sign = n < 0 ? "-" : signed && n > 0 ? "+" : "";
  return `${sign}${body}`;
}

/**
 * Honest per-unit rendering of a frozen/live reconciliation quantity.
 * Never treats null as 0 and never invents a unit: legacy closes show the stored number unitless.
 */
export function describeReconciliation(rec: Reconciliation | undefined, key: ReconciliationKey, signed: boolean): UnitDisplay {
  const r = (rec ?? {}) as Record<string, unknown>;
  const legacy = r.unitBasis === "legacy_unitless";
  const byUnit = r[`${key}ByUnit`] as Array<{ unit: string | null; quantity: number }> | undefined;
  const quantity = r[`${key}Quantity`] as number | null | undefined;
  const mixed = r[`${key}MixedUnits`] === true;
  const unit = (r[`${key}Unit`] as string | null | undefined) ?? null;

  if (!legacy && Array.isArray(byUnit)) {
    if (byUnit.length === 0) return { kind: "none", text: "", legacy: false };
    if (mixed || byUnit.length > 1) {
      return { kind: "value", text: byUnit.map((row) => `${fmt(row.quantity, signed)}${row.unit ? ` ${row.unit}` : ""}`).join(", "), legacy: false };
    }
    const only = byUnit[0];
    return { kind: "value", text: `${fmt(only.quantity, signed)}${only.unit ? ` ${only.unit}` : ""}`, legacy: false };
  }
  if (quantity == null || !Number.isFinite(Number(quantity))) {
    return mixed ? { kind: "unavailable", text: "Mixed units", legacy } : { kind: quantity === undefined ? "none" : "unavailable", text: quantity === undefined ? "" : "Not available", legacy };
  }
  if (Number(quantity) === 0) return { kind: "none", text: "", legacy };
  return { kind: "value", text: `${fmt(Number(quantity), signed)}${unit ? ` ${unit}` : ""}`, legacy };
}
