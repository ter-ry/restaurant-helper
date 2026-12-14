import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PilotDailyClosePage } from "../../src/pilot/PilotDailyClosePage";

const pilotSessionMock = vi.hoisted(() => ({ usePilotSession: vi.fn() }));
const pilotApiMocks = vi.hoisted(() => ({
  fetchPilotDailyClose: vi.fn(),
  openPilotDailyClose: vi.fn(),
  syncPilotDailyCloseSales: vi.fn(),
  updatePilotDailyClose: vi.fn(),
  finalizePilotDailyClose: vi.fn(),
}));

vi.mock("../../src/pilot/PilotSessionProvider", () => ({ usePilotSession: pilotSessionMock.usePilotSession }));
vi.mock("../../src/pilot/pilotApi", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return { ...actual, ...pilotApiMocks };
});

const usage = {
  period: { startAt: "2026-08-30T04:00:00Z", endAt: "2026-08-31T03:59:59Z" },
  coverage: {},
  totals: { theoreticalUsage: null, actualUsage: null, discrepancy: null, discrepancyPercent: null },
  contributingMenuItems: [],
  unmappedVariations: [],
  ingredientUsage: [],
};

function cloverResponse(overrides: { sales?: Record<string, unknown>; cash?: Record<string, unknown>; foodCost?: Record<string, unknown>; attention?: unknown[] } = {}) {
  const snapshot = {
    provider: "square",
    healthStatus: "Ready",
    inventoryValue: 100,
    sales: { provider: "square", cloverStatus: "connected", locationMapped: true, orders: 4, netSales: 36, netSalesAvailable: true, tax: 4.68, tips: 1.5, deliveryOrders: 1, excludedOrders: 0, grossSales: null, discounts: null, refunds: null, cancelledOrders: null, ...overrides.sales },
    usage,
    foodCost: { available: true, usageCostCents: 400, netSalesCents: 3600, percent: 11.11, unavailableReason: null, ...overrides.foodCost },
    variance: { quantity: null, percent: null, value: null },
    reconciliation: { recordedWasteQuantity: 0, recordedWasteCost: 0, otherAdjustmentQuantity: 0 },
    cashReconciliation: { status: "available", mode: "clover_cash_tenders", expectedCash: 12.8, openingFloat: null, cashPayments: 12.8, cashRefunds: null, paidIn: null, paidOut: null, closedCash: null, reason: null, ...overrides.cash },
    attentionItems: overrides.attention ?? [],
    manualReconciliation: {},
    readyToFinalize: true,
  };
  return {
    session: null,
    snapshot,
    usage,
    exceptions: [],
    history: [],
    location: { id: 7, name: "Queen St Cafe", timezone: "America/Toronto" },
    businessDate: "2026-08-30",
    square: null,
  };
}

function withSession(response: ReturnType<typeof cloverResponse>) {
  return {
    ...response,
    session: { id: 9, organizationId: 42, locationId: 7, businessDate: "2026-08-30", status: "DRAFT", summarySnapshot: {}, usageSnapshot: {}, exceptionsSnapshot: [], notes: "", completedAt: null, completedByUserId: null, createdByUserId: 1, createdAt: "2026-08-30T00:00:00Z", updatedAt: "2026-08-30T00:00:00Z", currentSnapshot: response.snapshot },
  };
}


function responseWith(reconciliation: Record<string, unknown>) {
  const base = cloverResponse();
  const snapshot = { ...base.snapshot, provider: "square", reconciliation };
  return { ...withSession({ ...base, snapshot } as any) };
}

describe("Daily Close unit-safe reconciliation context (#431/#432)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pilotSessionMock.usePilotSession.mockReturnValue({
      organization: { id: 42, name: "Cafe" },
      currentLocation: { id: 7, name: "Queen St Cafe", timezone: "America/Toronto" },
      locations: [{ id: 7, name: "Queen St Cafe" }],
    });
  });
  const show = async (rec: Record<string, unknown>) => {
    pilotApiMocks.fetchPilotDailyClose.mockResolvedValue(responseWith(rec));
    render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);
    await screen.findByText("Additional context");
  };

  it("old API shape: zero quantities stay hidden and waste reads 'No recorded entries'", async () => {
    await show({ recordedWasteQuantity: 0, recordedWasteCost: 0, otherAdjustmentQuantity: 0 });
    expect(screen.getByText("No recorded entries")).toBeInTheDocument();
    expect(screen.queryByTestId("close-adjustments")).not.toBeInTheDocument();
    expect(screen.queryByTestId("close-legacy-units")).not.toBeInTheDocument();
  });

  it("mixed units: shows each unit row and never collapses null to 0", async () => {
    await show({
      recordedWasteQuantity: null, recordedWasteUnit: null, recordedWasteMixedUnits: true, recordedWasteCost: 0,
      recordedWasteByUnit: [{ unit: "kg", quantity: 2 }, { unit: "L", quantity: 3.5 }],
      otherAdjustmentQuantity: null, otherAdjustmentMixedUnits: true,
      otherAdjustmentByUnit: [{ unit: "kg", quantity: 2 }, { unit: "L", quantity: 28.5 }],
      physicalCountCorrectionQuantity: 0, physicalCountCorrectionMixedUnits: false, physicalCountCorrectionByUnit: [],
    });
    expect(screen.getByTestId("close-adjustments")).toHaveTextContent("+2 kg, +28.5 L");
    expect(screen.getByText("2 kg, 3.5 L")).toBeInTheDocument();
    expect(screen.queryByTestId("close-count-corrections")).not.toBeInTheDocument();
  });

  it("net-zero per-unit adjustments are still shown, true empty is not", async () => {
    await show({
      recordedWasteQuantity: 0, recordedWasteByUnit: [], recordedWasteMixedUnits: false, recordedWasteCost: 0,
      otherAdjustmentQuantity: 0, otherAdjustmentUnit: "kg", otherAdjustmentMixedUnits: false,
      otherAdjustmentByUnit: [{ unit: "kg", quantity: 0 }],
      physicalCountCorrectionQuantity: -1.5, physicalCountCorrectionUnit: "kg", physicalCountCorrectionMixedUnits: false,
      physicalCountCorrectionByUnit: [{ unit: "kg", quantity: -1.5 }],
    });
    expect(screen.getByTestId("close-adjustments")).toHaveTextContent("0 kg");
    expect(screen.getByTestId("close-count-corrections")).toHaveTextContent("-1.5 kg");
    expect(screen.getByText("No recorded entries")).toBeInTheDocument();
  });

  it("legacy_unitless closes show the stored number with no unit and an older-close label", async () => {
    await show({ unitBasis: "legacy_unitless", recordedWasteQuantity: 4, recordedWasteCost: 0, otherAdjustmentQuantity: 3 });
    expect(screen.getByTestId("close-legacy-units")).toHaveTextContent("Older close");
    expect(screen.getByTestId("close-adjustments")).toHaveTextContent("+3");
    expect(screen.getByTestId("close-adjustments").textContent).not.toMatch(/kg|L\b/);
  });

  it("null mixed total without per-unit rows reads as unavailable, not zero", async () => {
    await show({ recordedWasteQuantity: null, recordedWasteMixedUnits: true, recordedWasteCost: 0 });
    expect(screen.getByText("Mixed units")).toBeInTheDocument();
    expect(screen.queryByText("No recorded entries")).not.toBeInTheDocument();
  });
});
