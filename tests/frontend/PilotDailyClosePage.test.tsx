import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PilotDailyClosePage } from "../../src/pilot/PilotDailyClosePage";

const pilotSessionMock = vi.hoisted(() => ({
  usePilotSession: vi.fn(),
}));

const pilotApiMocks = vi.hoisted(() => ({
  fetchPilotDailyClose: vi.fn(),
  openPilotDailyClose: vi.fn(),
  syncPilotDailyCloseSales: vi.fn(),
  updatePilotDailyClose: vi.fn(),
  finalizePilotDailyClose: vi.fn(),
}));

vi.mock("../../src/pilot/PilotSessionProvider", () => ({
  usePilotSession: pilotSessionMock.usePilotSession,
}));

vi.mock("../../src/pilot/pilotApi", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    fetchPilotDailyClose: pilotApiMocks.fetchPilotDailyClose,
    openPilotDailyClose: pilotApiMocks.openPilotDailyClose,
    syncPilotDailyCloseSales: pilotApiMocks.syncPilotDailyCloseSales,
    updatePilotDailyClose: pilotApiMocks.updatePilotDailyClose,
    finalizePilotDailyClose: pilotApiMocks.finalizePilotDailyClose,
  };
});

describe("PilotDailyClosePage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pilotSessionMock.usePilotSession.mockReturnValue({
      organization: { id: 42, name: "Variance Cafe" },
      currentLocation: { id: 7, name: "Line Kitchen" },
      locations: [{ id: 7, name: "Line Kitchen" }],
    });
  });

  it("starts a daily close and keeps square context visible", async () => {
    pilotApiMocks.fetchPilotDailyClose.mockResolvedValue({
      session: null,
      snapshot: {
        healthStatus: "Open",
        inventoryValue: 1250,
        sales: { netSales: 340, orders: 12, refunds: 0, cancelledOrders: 0 },
        usage: {
          period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
          coverage: {},
          totals: { theoreticalUsage: 18, actualUsage: null, discrepancy: null, discrepancyPercent: null },
          contributingMenuItems: [],
          unmappedVariations: [],
          ingredientUsage: [],
        },
        variance: { quantity: null, percent: null, value: 0 },
        square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
        readyToFinalize: true,
      },
      usage: {
        period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
        coverage: {},
        totals: { theoreticalUsage: 18, actualUsage: null, discrepancy: null, discrepancyPercent: null },
        contributingMenuItems: [],
        unmappedVariations: [],
        ingredientUsage: [],
      },
      exceptions: [],
      history: [],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-08-30",
      square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    });
    pilotApiMocks.openPilotDailyClose.mockResolvedValue({
      session: {
        id: 9,
        organizationId: 42,
        locationId: 7,
        businessDate: "2026-08-30",
        status: "DRAFT",
        summarySnapshot: {},
        usageSnapshot: {},
        exceptionsSnapshot: [],
        notes: "",
        completedAt: null,
        completedByUserId: null,
        createdByUserId: 1,
        createdAt: "2026-08-30T00:00:00Z",
        updatedAt: "2026-08-30T00:00:00Z",
      },
      snapshot: {
        healthStatus: "Open",
        inventoryValue: 1250,
        sales: { netSales: 340, orders: 12, refunds: 0, cancelledOrders: 0 },
        usage: {
          period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
          coverage: {},
          totals: { theoreticalUsage: 18, actualUsage: null, discrepancy: null, discrepancyPercent: null },
          contributingMenuItems: [],
          unmappedVariations: [],
          ingredientUsage: [],
        },
        variance: { quantity: null, percent: null, value: 0 },
        square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
        readyToFinalize: true,
      },
      usage: {
        period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
        coverage: {},
        totals: { theoreticalUsage: 18, actualUsage: null, discrepancy: null, discrepancyPercent: null },
        contributingMenuItems: [],
        unmappedVariations: [],
        ingredientUsage: [],
      },
      exceptions: [],
      history: [],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-08-30",
      square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    });

    render(
      <MemoryRouter>
        <PilotDailyClosePage />
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: "Daily Close" })).toBeVisible();
    expect(screen.queryByText("Daily close", { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText("Daily close progress")).not.toBeInTheDocument();
    expect(screen.queryByText("Not evaluated")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Setup & Sync" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Usage & Variance" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Business date")).toHaveValue("2026-08-30");
    expect(screen.getAllByText("Connected").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Start close" }));
    await waitFor(() => expect(pilotApiMocks.openPilotDailyClose).toHaveBeenCalledWith({ locationId: 7, businessDate: "2026-08-30" }));
  });

  it("offers Try again after a failed first load and blocks Start close until it succeeds", async () => {
    pilotApiMocks.fetchPilotDailyClose.mockRejectedValueOnce(new Error("Service unavailable"));
    pilotApiMocks.fetchPilotDailyClose.mockResolvedValueOnce({
      session: null,
      snapshot: { healthStatus: "Open", inventoryValue: 0, sales: {}, usage: { totals: {}, ingredientUsage: [] }, variance: { quantity: null, percent: null, value: 0 }, square: {}, readyToFinalize: true },
      usage: { totals: {}, ingredientUsage: [] },
      exceptions: [],
      history: [],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-09-01",
      square: {},
    });

    render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);

    expect(await screen.findByText("Service unavailable")).toBeVisible();
    expect(screen.getByRole("button", { name: "Start close" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByText("Service unavailable")).toBeNull());
    expect(pilotApiMocks.fetchPilotDailyClose).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("button", { name: "Start close" })).toBeEnabled();
  });

  it("keeps Start close disabled while a retry is still pending", async () => {
    let resolveRetry: (value: unknown) => void = () => undefined;
    pilotApiMocks.fetchPilotDailyClose.mockRejectedValueOnce(new Error("Service unavailable"));
    pilotApiMocks.fetchPilotDailyClose.mockReturnValueOnce(new Promise((resolve) => { resolveRetry = resolve; }));

    render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);

    await screen.findByText("Service unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(pilotApiMocks.fetchPilotDailyClose).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: "Start close" })).toBeDisabled();
    resolveRetry({
      session: null,
      snapshot: { healthStatus: "Open", inventoryValue: 0, sales: {}, usage: { totals: {}, ingredientUsage: [] }, variance: { quantity: null, percent: null, value: 0 }, square: {}, readyToFinalize: true },
      usage: { totals: {}, ingredientUsage: [] },
      exceptions: [],
      history: [],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-09-01",
      square: {},
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Start close" })).toBeEnabled());
  });

  it("renders date-only business dates without a timezone shift", async () => {
    pilotApiMocks.fetchPilotDailyClose.mockResolvedValue({
      session: null,
      snapshot: { healthStatus: "Open", inventoryValue: 0, sales: {}, usage: { totals: {}, ingredientUsage: [] }, variance: { quantity: null, percent: null, value: 0 }, square: {}, readyToFinalize: true },
      usage: { totals: {}, ingredientUsage: [] },
      exceptions: [],
      history: [{ id: 9, organizationId: 42, locationId: 7, businessDate: "2026-09-01", status: "DRAFT", notes: "", currentSnapshot: null }],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-09-01",
      square: {},
    });

    render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);

    expect(await screen.findByText("Business date Sep 1")).toBeVisible();
    expect(screen.getByText("Sep 1")).toBeVisible();
  });

  it("does not present an unloaded Square snapshot as disconnected", async () => {
    let resolveLoad: ((value: any) => void) | undefined;
    pilotApiMocks.fetchPilotDailyClose.mockReturnValue(new Promise((resolve) => { resolveLoad = resolve; }));

    render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);

    expect(screen.getByRole("link", { name: "Checking Square…" })).toBeVisible();
    expect(screen.getAllByText("Checking mapping…").length).toBeGreaterThan(0);
    expect(screen.queryByRole("link", { name: "Connect Square" })).not.toBeInTheDocument();
    expect(screen.queryByText("Location unmapped")).not.toBeInTheDocument();

    resolveLoad?.({
      session: null,
      snapshot: { healthStatus: "Open", sales: {}, usage: { totals: {}, ingredientUsage: [] }, square: { squareStatus: "Not connected", squareSynced: false, locationMapped: false } },
      usage: { totals: {}, ingredientUsage: [] }, exceptions: [], history: [], location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" }, businessDate: "2026-08-30", square: { squareStatus: "Not connected", squareSynced: false, locationMapped: false },
    });
    expect(await screen.findByRole("link", { name: "Connect Square" })).toBeVisible();
    expect(screen.getAllByText("Location unmapped").length).toBeGreaterThan(0);
  });

  it("shows structured Square cash event matches when available", async () => {
    pilotApiMocks.fetchPilotDailyClose.mockResolvedValue({
      session: { id: 22, organizationId: 42, locationId: 7, businessDate: "2026-09-01", status: "DRAFT", notes: "", currentSnapshot: null },
      snapshot: {
        healthStatus: "Ready with warnings",
        inventoryValue: 0,
        sales: {},
        usage: { totals: {}, ingredientUsage: [] },
        variance: { quantity: null, percent: null, value: 0 },
        cashReconciliation: {
          status: "available",
          mode: "drawer_shift",
          expectedCash: 100,
          closedCash: 95,
          overShort: -5,
          openingFloat: 50,
          cashPayments: 50,
          cashRefunds: 0,
          paidIn: 0,
          paidOut: 0,
          possibleMatches: [{ type: "PAID_OUT", amount: 5, description: "Paid Out", occurredAt: "2026-09-01T20:00:00Z", shiftId: "shift-1" }],
        },
        attentionItems: [{ type: "cash_variance", title: "Cash drawer short", severity: "warning", detail: "$5.00 short" }],
        square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
        readyToFinalize: true,
      },
      usage: { totals: {}, ingredientUsage: [] },
      exceptions: [],
      history: [],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-09-01",
      square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    });

    render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);

    expect(await screen.findByText("Possible matches")).toBeVisible();
    expect(screen.getByText(/Paid Out/)).toBeVisible();
    expect(screen.getByText("$5.00")).toBeVisible();
    expect(screen.queryByText("Likely causes")).not.toBeInTheDocument();
  });

  it("loads the daily close without exposing a routine Square sync action", async () => {
    pilotApiMocks.fetchPilotDailyClose.mockResolvedValue({
      session: {
        id: 12,
        organizationId: 42,
        locationId: 7,
        businessDate: "2026-08-30",
        status: "DRAFT",
        summarySnapshot: {},
        usageSnapshot: {},
        exceptionsSnapshot: [],
        notes: "Initial note",
        completedAt: null,
        completedByUserId: null,
        createdByUserId: 1,
        createdAt: "2026-08-30T00:00:00Z",
        updatedAt: "2026-08-30T00:00:00Z",
        currentSnapshot: {
          healthStatus: "Ready with warnings",
          inventoryValue: 1250,
          sales: { netSales: 340, orders: 12, refunds: 0, cancelledOrders: 0 },
          usage: {
            period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
            coverage: {},
            totals: { theoreticalUsage: 18, actualUsage: 17, discrepancy: 1, discrepancyPercent: 5.6 },
            contributingMenuItems: [],
            unmappedVariations: [],
            ingredientUsage: [],
          },
          variance: { quantity: 1, percent: 5.6, value: 4.2 },
          square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
          readyToFinalize: true,
        },
      },
      snapshot: {
        healthStatus: "Ready with warnings",
        inventoryValue: 1250,
        sales: { netSales: 340, orders: 12, refunds: 0, cancelledOrders: 0 },
        usage: {
          period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
          coverage: {},
          totals: { theoreticalUsage: 18, actualUsage: 17, discrepancy: 1, discrepancyPercent: 5.6 },
          contributingMenuItems: [],
          unmappedVariations: [],
          ingredientUsage: [],
        },
        variance: { quantity: 1, percent: 5.6, value: 4.2 },
        square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
        readyToFinalize: true,
      },
      usage: {
        period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
        coverage: {},
        totals: { theoreticalUsage: 18, actualUsage: 17, discrepancy: 1, discrepancyPercent: 5.6 },
        contributingMenuItems: [],
        unmappedVariations: [],
        ingredientUsage: [],
      },
      exceptions: ["Square not synced."],
      history: [],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-08-30",
      square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    });
    pilotApiMocks.syncPilotDailyCloseSales.mockResolvedValue({
      session: {
        id: 12,
        organizationId: 42,
        locationId: 7,
        businessDate: "2026-08-30",
        status: "DRAFT",
        summarySnapshot: {},
        usageSnapshot: {},
        exceptionsSnapshot: [],
        notes: "Initial note",
        completedAt: null,
        completedByUserId: null,
        createdByUserId: 1,
        createdAt: "2026-08-30T00:00:00Z",
        updatedAt: "2026-08-30T00:00:00Z",
        currentSnapshot: {
          healthStatus: "Reconciled",
          inventoryValue: 1250,
          sales: { netSales: 1234.56, orders: 18, refunds: 0, cancelledOrders: 0 },
          usage: {
            period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
            coverage: {},
            totals: { theoreticalUsage: 18, actualUsage: 17, discrepancy: 1, discrepancyPercent: 5.6 },
            contributingMenuItems: [],
            unmappedVariations: [],
            ingredientUsage: [],
          },
          variance: { quantity: 1, percent: 5.6, value: 4.2 },
          square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
          readyToFinalize: true,
        },
      },
      snapshot: {
        healthStatus: "Reconciled",
        inventoryValue: 1250,
        sales: { netSales: 1234.56, orders: 18, refunds: 0, cancelledOrders: 0 },
        usage: {
          period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
          coverage: {},
          totals: { theoreticalUsage: 18, actualUsage: 17, discrepancy: 1, discrepancyPercent: 5.6 },
          contributingMenuItems: [],
          unmappedVariations: [],
          ingredientUsage: [],
        },
        variance: { quantity: 1, percent: 5.6, value: 4.2 },
        square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
        readyToFinalize: true,
      },
      usage: {
        period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
        coverage: {},
        totals: { theoreticalUsage: 18, actualUsage: 17, discrepancy: 1, discrepancyPercent: 5.6 },
        contributingMenuItems: [],
        unmappedVariations: [],
        ingredientUsage: [],
      },
      exceptions: ["Square not synced."],
      history: [],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-08-30",
      square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    });

    render(
      <MemoryRouter>
        <PilotDailyClosePage />
      </MemoryRouter>,
    );

    await screen.findByText("Active daily close");
    expect(screen.queryByRole("button", { name: "Sync sales" })).not.toBeInTheDocument();
    expect(pilotApiMocks.syncPilotDailyCloseSales).not.toHaveBeenCalled();
  });

  it("shows Sales unavailable with the reason instead of $0 when Square sales are unverified", async () => {
    pilotApiMocks.fetchPilotDailyClose.mockResolvedValue({
      session: { id: 12, organizationId: 42, locationId: 7, businessDate: "2026-08-30", status: "DRAFT", summarySnapshot: {}, usageSnapshot: {}, exceptionsSnapshot: [], notes: "", completedAt: null, completedByUserId: null, createdByUserId: 1, createdAt: "2026-08-30T00:00:00Z", updatedAt: "2026-08-30T00:00:00Z" },
      snapshot: {
        healthStatus: "Open",
        inventoryValue: 1250,
        sales: { netSales: 0, orders: 0, refunds: 0, cancelledOrders: 0, salesStatus: "unavailable", salesUnavailableReason: "Orders for this business date have not been imported from Square yet, so sales cannot be confirmed." },
        usage: { period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" }, coverage: {}, totals: { theoreticalUsage: 0, actualUsage: null, discrepancy: null, discrepancyPercent: null }, contributingMenuItems: [], unmappedVariations: [], ingredientUsage: [] },
        variance: { quantity: null, percent: null, value: 0 },
        square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
        readyToFinalize: false,
      },
      usage: null,
      exceptions: [],
      history: [],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-08-30",
      square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    });
    render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);
    expect(await screen.findByTestId("square-sales-unavailable")).toHaveTextContent("Sales unavailable");
    expect(screen.getByTestId("square-sales-unavailable-reason")).toHaveTextContent("Orders for this business date have not been imported");
    expect(screen.queryByText("Net sales")).not.toBeInTheDocument();
  });

  it("uses locked-record wording, not re-fetch advice, for a completed close with unavailable sales", async () => {
    pilotApiMocks.fetchPilotDailyClose.mockResolvedValue({
      session: { id: 12, organizationId: 42, locationId: 7, businessDate: "2026-10-07", status: "COMPLETED", summarySnapshot: {}, usageSnapshot: {}, exceptionsSnapshot: [], notes: "", completedAt: "2026-10-08T02:00:00Z", completedByUserId: 1, createdByUserId: 1, createdAt: "2026-10-07T00:00:00Z", updatedAt: "2026-10-08T02:00:00Z" },
      snapshot: {
        healthStatus: "Completed",
        inventoryValue: 1250,
        sales: { netSales: 0, orders: 0, refunds: 0, cancelledOrders: 0, salesStatus: "unavailable", salesUnavailableReason: "Orders were not imported." },
        usage: { period: { startAt: "2026-10-06T00:00:00Z", endAt: "2026-10-07T00:00:00Z" }, coverage: {}, totals: { theoreticalUsage: 0, actualUsage: null, discrepancy: null, discrepancyPercent: null }, contributingMenuItems: [], unmappedVariations: [], ingredientUsage: [] },
        variance: { quantity: null, percent: null, value: 0 },
        square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
        readyToFinalize: false,
      },
      usage: null,
      exceptions: [],
      history: [],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-10-07",
      square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    });
    render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);
    expect(await screen.findByTestId("square-sales-unavailable-completed")).toHaveTextContent("Sales were recorded as unavailable when this close was completed");
    expect(screen.queryByText(/Fetch Square sales again/)).not.toBeInTheDocument();
  });

  it("shows $0.00 for a verified zero-sales Square day", async () => {
    pilotApiMocks.fetchPilotDailyClose.mockResolvedValue({
      session: { id: 12, organizationId: 42, locationId: 7, businessDate: "2026-08-30", status: "DRAFT", summarySnapshot: {}, usageSnapshot: {}, exceptionsSnapshot: [], notes: "", completedAt: null, completedByUserId: null, createdByUserId: 1, createdAt: "2026-08-30T00:00:00Z", updatedAt: "2026-08-30T00:00:00Z" },
      snapshot: {
        healthStatus: "Open",
        inventoryValue: 1250,
        sales: { netSales: 0, orders: 0, refunds: 0, cancelledOrders: 0, salesStatus: "available", salesUnavailableReason: null },
        usage: { period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" }, coverage: {}, totals: { theoreticalUsage: 0, actualUsage: null, discrepancy: null, discrepancyPercent: null }, contributingMenuItems: [], unmappedVariations: [], ingredientUsage: [] },
        variance: { quantity: null, percent: null, value: 0 },
        square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
        readyToFinalize: false,
      },
      usage: null,
      exceptions: [],
      history: [],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-08-30",
      square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    });
    render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);
    expect(await screen.findByText("Net sales")).toBeVisible();
    expect(screen.queryByTestId("square-sales-unavailable")).not.toBeInTheDocument();
  });

  it("shows Connect Square when the close is disconnected", async () => {
    pilotApiMocks.fetchPilotDailyClose.mockResolvedValue({
      session: null,
      snapshot: {
        healthStatus: "Incomplete",
        inventoryValue: 1250,
        sales: { netSales: 0, orders: 0, refunds: 0, cancelledOrders: 0 },
        usage: {
          period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
          coverage: {},
          totals: { theoreticalUsage: 0, actualUsage: null, discrepancy: null, discrepancyPercent: null },
          contributingMenuItems: [],
          unmappedVariations: [],
          ingredientUsage: [],
        },
        variance: { quantity: null, percent: null, value: 0 },
        square: { squareStatus: "Not connected", squareSynced: false, locationMapped: false },
        readyToFinalize: false,
      },
      usage: {
        period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
        coverage: {},
        totals: { theoreticalUsage: 0, actualUsage: null, discrepancy: null, discrepancyPercent: null },
        contributingMenuItems: [],
        unmappedVariations: [],
        ingredientUsage: [],
      },
      exceptions: ["Square not synced."],
      history: [],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-08-30",
      square: { squareStatus: "Not connected", squareSynced: false, locationMapped: false },
    });

    render(
      <MemoryRouter>
        <PilotDailyClosePage />
      </MemoryRouter>,
    );

    expect(await screen.findByText("Start a daily close")).toBeVisible();
    expect(screen.getByRole("link", { name: "Connect Square" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Sync sales" })).not.toBeInTheDocument();
  });

  it("saves notes and finalizes an existing daily close", async () => {
    pilotApiMocks.fetchPilotDailyClose.mockResolvedValue({
      session: {
        id: 12,
        organizationId: 42,
        locationId: 7,
        businessDate: "2026-08-30",
        status: "DRAFT",
        summarySnapshot: {},
        usageSnapshot: {},
        exceptionsSnapshot: [],
        notes: "Initial note",
        completedAt: null,
        completedByUserId: null,
        createdByUserId: 1,
        createdAt: "2026-08-30T00:00:00Z",
        updatedAt: "2026-08-30T00:00:00Z",
        currentSnapshot: {
          healthStatus: "Ready with warnings",
          inventoryValue: 1250,
          sales: { netSales: 340, orders: 12, refunds: 0, cancelledOrders: 0 },
          usage: {
            period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
            coverage: {},
            totals: { theoreticalUsage: 18, actualUsage: 17, discrepancy: 1, discrepancyPercent: 5.6 },
            contributingMenuItems: [],
            unmappedVariations: [],
            ingredientUsage: [
              {
                inventoryItemId: 1,
                inventoryItemName: "Chicken Breast",
                theoreticalUsage: 1.2,
                actualUsage: 1.0,
                discrepancy: -0.2,
                warnings: [],
              },
            ],
          },
          variance: { quantity: 1, percent: 5.6, value: 4.2 },
          square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
          readyToFinalize: true,
        },
      },
      snapshot: {
        healthStatus: "Ready with warnings",
        inventoryValue: 1250,
        sales: { netSales: 340, orders: 12, refunds: 0, cancelledOrders: 0 },
        usage: {
          period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
          coverage: {},
          totals: { theoreticalUsage: 18, actualUsage: 17, discrepancy: 1, discrepancyPercent: 5.6 },
          contributingMenuItems: [],
          unmappedVariations: [],
          ingredientUsage: [],
        },
        variance: { quantity: 1, percent: 5.6, value: 4.2 },
        square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
        readyToFinalize: true,
      },
      usage: {
        period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
        coverage: {},
        totals: { theoreticalUsage: 18, actualUsage: 17, discrepancy: 1, discrepancyPercent: 5.6 },
        contributingMenuItems: [],
        unmappedVariations: [],
        ingredientUsage: [],
      },
      exceptions: ["Square not synced."],
      history: [],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-08-30",
      square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    });
    pilotApiMocks.updatePilotDailyClose.mockResolvedValue({
      session: {
        id: 12,
        organizationId: 42,
        locationId: 7,
        businessDate: "2026-08-30",
        status: "DRAFT",
        summarySnapshot: {},
        usageSnapshot: {},
        exceptionsSnapshot: [],
        notes: "Updated note",
        completedAt: null,
        completedByUserId: null,
        createdByUserId: 1,
        createdAt: "2026-08-30T00:00:00Z",
        updatedAt: "2026-08-30T00:00:00Z",
        currentSnapshot: {
          healthStatus: "Ready with warnings",
          inventoryValue: 1250,
          sales: { netSales: 340, orders: 12, refunds: 0, cancelledOrders: 0 },
          usage: {
            period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
            coverage: {},
            totals: { theoreticalUsage: 18, actualUsage: 17, discrepancy: 1, discrepancyPercent: 5.6 },
            contributingMenuItems: [],
            unmappedVariations: [],
            ingredientUsage: [],
          },
          variance: { quantity: 1, percent: 5.6, value: 4.2 },
          square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
          readyToFinalize: true,
        },
      },
      snapshot: {
        healthStatus: "Ready with warnings",
        inventoryValue: 1250,
        sales: { netSales: 340, orders: 12, refunds: 0, cancelledOrders: 0 },
        usage: {
          period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
          coverage: {},
          totals: { theoreticalUsage: 18, actualUsage: 17, discrepancy: 1, discrepancyPercent: 5.6 },
          contributingMenuItems: [],
          unmappedVariations: [],
          ingredientUsage: [],
        },
        variance: { quantity: 1, percent: 5.6, value: 4.2 },
        square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
        readyToFinalize: true,
      },
      usage: {
        period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
        coverage: {},
        totals: { theoreticalUsage: 18, actualUsage: 17, discrepancy: 1, discrepancyPercent: 5.6 },
        contributingMenuItems: [],
        unmappedVariations: [],
        ingredientUsage: [],
      },
      exceptions: ["Square not synced."],
      history: [],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-08-30",
      square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    });
    pilotApiMocks.finalizePilotDailyClose.mockResolvedValue({
      session: {
        id: 12,
        organizationId: 42,
        locationId: 7,
        businessDate: "2026-08-30",
        status: "COMPLETED",
        summarySnapshot: {},
        usageSnapshot: {},
        exceptionsSnapshot: ["Square not synced."],
        notes: "Updated note",
        completedAt: "2026-08-30T23:59:00Z",
        completedByUserId: 1,
        createdByUserId: 1,
        createdAt: "2026-08-30T00:00:00Z",
        updatedAt: "2026-08-30T23:59:00Z",
        currentSnapshot: {
          healthStatus: "Reconciled",
          inventoryValue: 1250,
          sales: { netSales: 340, orders: 12, refunds: 0, cancelledOrders: 0 },
          usage: {
            period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
            coverage: {},
            totals: { theoreticalUsage: 18, actualUsage: 17, discrepancy: 1, discrepancyPercent: 5.6 },
            contributingMenuItems: [],
            unmappedVariations: [],
            ingredientUsage: [],
          },
          variance: { quantity: 1, percent: 5.6, value: 4.2 },
          square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
          readyToFinalize: true,
        },
      },
      snapshot: {
        healthStatus: "Reconciled",
        inventoryValue: 1250,
        sales: { netSales: 340, orders: 12, refunds: 0, cancelledOrders: 0 },
        usage: {
          period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
          coverage: {},
          totals: { theoreticalUsage: 18, actualUsage: 17, discrepancy: 1, discrepancyPercent: 5.6 },
          contributingMenuItems: [],
          unmappedVariations: [],
          ingredientUsage: [],
        },
        variance: { quantity: 1, percent: 5.6, value: 4.2 },
        square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
        readyToFinalize: true,
      },
      usage: {
        period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
        coverage: {},
        totals: { theoreticalUsage: 18, actualUsage: 17, discrepancy: 1, discrepancyPercent: 5.6 },
        contributingMenuItems: [],
        unmappedVariations: [],
        ingredientUsage: [],
      },
      exceptions: ["Square not synced."],
      history: [],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-08-30",
      square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    });

    render(
      <MemoryRouter>
        <PilotDailyClosePage />
      </MemoryRouter>,
    );

    const notes = await screen.findByRole("textbox");
    expect(notes).toHaveValue("Initial note");
    fireEvent.change(notes, { target: { value: "Updated note" } });
    fireEvent.click(screen.getByRole("button", { name: "Save notes" }));
    await waitFor(() => expect(pilotApiMocks.updatePilotDailyClose).toHaveBeenCalledWith(12, { notes: "Updated note", reconciliation: { countedCash: null } }));

    fireEvent.click(screen.getByRole("button", { name: "Complete close" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm and complete" }));
    await waitFor(() => expect(pilotApiMocks.finalizePilotDailyClose).toHaveBeenCalledWith(12));
    expect(await screen.findByText("Completed daily close")).toBeVisible();
    expect(screen.getAllByText("Read only").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Sync sales" })).not.toBeInTheDocument();
  });

  it("opens a historical daily close from history and keeps the loaded session read-only", async () => {
    pilotApiMocks.fetchPilotDailyClose.mockResolvedValueOnce({
      session: null,
      snapshot: {
        healthStatus: "Open",
        inventoryValue: 1250,
        sales: { netSales: 340, orders: 12, refunds: 0, cancelledOrders: 0 },
        usage: {
          period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
          coverage: {},
          totals: { theoreticalUsage: 18, actualUsage: null, discrepancy: null, discrepancyPercent: null },
          contributingMenuItems: [], unmappedVariations: [], ingredientUsage: [],
        },
        variance: { quantity: null, percent: null, value: 0 },
        square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
        readyToFinalize: true,
      },
      usage: {
        period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
        coverage: {},
        totals: { theoreticalUsage: 18, actualUsage: null, discrepancy: null, discrepancyPercent: null },
        contributingMenuItems: [], unmappedVariations: [], ingredientUsage: [],
      },
      exceptions: [],
      history: [
        {
          id: 77,
          organizationId: 42,
          locationId: 7,
          businessDate: "2026-08-29",
          status: "COMPLETED",
          summarySnapshot: {},
          usageSnapshot: {},
          exceptionsSnapshot: [],
          notes: "Closed yesterday",
          completedAt: "2026-08-29T23:59:00Z",
          completedByUserId: 1,
          createdByUserId: 1,
          createdAt: "2026-08-29T00:00:00Z",
          updatedAt: "2026-08-29T23:59:00Z",
        },
      ],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-08-30",
      square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    });
    pilotApiMocks.fetchPilotDailyClose.mockResolvedValueOnce({
      session: {
        id: 77,
        organizationId: 42,
        locationId: 7,
        businessDate: "2026-08-29",
        status: "COMPLETED",
        summarySnapshot: {},
        usageSnapshot: {},
        exceptionsSnapshot: [],
        notes: "Closed yesterday",
        completedAt: "2026-08-29T23:59:00Z",
        completedByUserId: 1,
        createdByUserId: 1,
        createdAt: "2026-08-29T00:00:00Z",
        updatedAt: "2026-08-29T23:59:00Z",
        currentSnapshot: {
          healthStatus: "Reconciled",
          inventoryValue: 1250,
          sales: { netSales: 340, orders: 12, refunds: 0, cancelledOrders: 0 },
          usage: {
            period: { startAt: "2026-08-28T00:00:00Z", endAt: "2026-08-29T00:00:00Z" },
            coverage: {},
            totals: { theoreticalUsage: 16, actualUsage: 16, discrepancy: 0, discrepancyPercent: 0 },
            contributingMenuItems: [],
            unmappedVariations: [],
            ingredientUsage: [],
          },
          variance: { quantity: 0, percent: 0, value: 0 },
          square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
          readyToFinalize: true,
        },
      },
      snapshot: {
        healthStatus: "Reconciled",
        inventoryValue: 1250,
        sales: { netSales: 340, orders: 12, refunds: 0, cancelledOrders: 0 },
        usage: {
          period: { startAt: "2026-08-28T00:00:00Z", endAt: "2026-08-29T00:00:00Z" },
          coverage: {},
          totals: { theoreticalUsage: 16, actualUsage: 16, discrepancy: 0, discrepancyPercent: 0 },
          contributingMenuItems: [],
          unmappedVariations: [],
          ingredientUsage: [],
        },
        variance: { quantity: 0, percent: 0, value: 0 },
        square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
        readyToFinalize: true,
      },
      usage: {
        period: { startAt: "2026-08-28T00:00:00Z", endAt: "2026-08-29T00:00:00Z" },
        coverage: {},
        totals: { theoreticalUsage: 16, actualUsage: 16, discrepancy: 0, discrepancyPercent: 0 },
        contributingMenuItems: [],
        unmappedVariations: [],
        ingredientUsage: [],
      },
      exceptions: [],
      history: [],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-08-29",
      square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    });

    render(
      <MemoryRouter>
        <PilotDailyClosePage />
      </MemoryRouter>,
    );

    expect(await screen.findByText("Closed yesterday")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /^Open (Aug|Sep|Oct|Nov|Dec|Jan|Feb|Mar|Apr|May|Jun|Jul)/ }));
    await waitFor(() => expect(pilotApiMocks.fetchPilotDailyClose).toHaveBeenLastCalledWith(7, "2026-08-29"));
    expect(await screen.findByText("Completed daily close")).toBeVisible();
    expect(screen.getByLabelText("Business date")).toHaveValue("2026-08-29");
    expect(screen.getAllByText("Read only").length).toBeGreaterThan(0);
  });

  it("places actionable exceptions before notes and links known issues", async () => {
    pilotApiMocks.fetchPilotDailyClose.mockResolvedValueOnce({
      session: { id: 4, organizationId: 42, locationId: 7, businessDate: "2026-08-30", status: "DRAFT", notes: "", currentSnapshot: { healthStatus: "Ready with warnings", sales: {}, usage: { totals: {}, ingredientUsage: [] }, reconciliation: {}, square: {} } },
      snapshot: { healthStatus: "Ready with warnings", sales: {}, usage: { totals: {}, ingredientUsage: [] }, reconciliation: {}, square: {} },
      usage: { totals: {}, ingredientUsage: [] },
      exceptions: ["Square variation unmapped."],
      history: [], location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" }, businessDate: "2026-08-30", square: {},
    });
    render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);
    expect(await screen.findByText("Needs attention")).toBeVisible();    expect(screen.getByRole("link", { name: "Review mappings →" })).toHaveAttribute("href", "/app/square");
    expect(screen.getByText("Notes")).toBeVisible();
  });
  it("keeps cash reconciliation focused and calculates an over/short amount", async () => {
    pilotApiMocks.fetchPilotDailyClose.mockResolvedValue({
      session: { id: 18, organizationId: 42, locationId: 7, businessDate: "2026-08-30", status: "DRAFT", notes: "", currentSnapshot: null },
      snapshot: {
        healthStatus: "Ready",
        sales: { netSales: 240, orders: 8, refunds: 0, cancelledOrders: 0 },
        cashReconciliation: { status: "available", mode: "payments", expectedCash: null, expectedCashTakings: 120, reconnectRequired: true },
        usage: { totals: {}, ingredientUsage: [] },
        reconciliation: {},
        square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
        readyToFinalize: true,
      },
      usage: { totals: {}, ingredientUsage: [] },
      exceptions: [],
      history: [],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-08-30",
      square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    });

    render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);

    expect(await screen.findByText("Cash takings")).toBeVisible();
    expect(screen.getByText("Square cash takings: $120.00")).toBeVisible();
    expect(screen.getByText("Full drawer reconciliation requires Square Cash Drawer access.")).toBeVisible();
    expect(screen.queryByLabelText("Counted cash")).not.toBeInTheDocument();
  });

  describe("owner cash policy (#206)", () => {
    const closeResponse = (cash: Record<string, unknown>, status = "DRAFT") => ({
      session: { id: 31, organizationId: 42, locationId: 7, businessDate: "2026-08-30", status, notes: "", completedAt: status === "COMPLETED" ? "2026-08-31T02:00:00Z" : null, currentSnapshot: null },
      snapshot: {
        healthStatus: "Ready",
        sales: { netSales: 910, orders: 42, refunds: 0, cancelledOrders: 0 },
        cashReconciliation: { status: "available", mode: "drawer_shift", openingFloat: 100, cashPayments: 450, cashRefunds: 20, paidIn: 0, paidOut: 30, ...cash },
        usage: { totals: {}, ingredientUsage: [] },
        reconciliation: {},
        square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
        readyToFinalize: true,
      },
      usage: { totals: {}, ingredientUsage: [] },
      exceptions: [],
      history: [],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-08-30",
      square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    });

    it("keeps Square's drawer count separate, editable staff count, and flags the disagreement", async () => {
      pilotApiMocks.fetchPilotDailyClose.mockResolvedValue(closeResponse({ expectedCash: 500, closedCash: 495, providerClosedCash: 495, unreconciledShiftCount: 0 }));
      render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);

      const input = await screen.findByLabelText("Counted cash");
      expect(input).toBeEnabled();
      expect(input).toHaveValue(null); // Square's 495 is not copied into the staff count
      expect(screen.getByTestId("square-drawer-count")).toHaveTextContent("Square drawer count (provider-reported): $495.00");
      expect(screen.getByText("Variance unavailable")).toBeVisible();
      expect(screen.getByTestId("variance-unavailable")).toHaveTextContent("Enter the physically counted cash");

      fireEvent.change(input, { target: { value: "490" } });
      expect(screen.getByText("$10.00 short")).toBeVisible(); // 490 - 500 expected
      expect(screen.getByTestId("count-disagreement")).toHaveTextContent("You counted $490.00; Square reported $495.00 (-$5.00)");

      fireEvent.change(input, { target: { value: "495" } });
      expect(screen.getByText("$5.00 short")).toBeVisible();
      expect(screen.queryByTestId("count-disagreement")).not.toBeInTheDocument();
    });

    it("shows Variance unavailable with the reason when expected cash cannot be verified, and still accepts a count", async () => {
      pilotApiMocks.fetchPilotDailyClose.mockResolvedValue(closeResponse({ status: "unavailable", mode: null, expectedCash: null, varianceUnavailableReason: "Expected cash could not be verified from Square for this business date." }));
      render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);

      const input = await screen.findByLabelText("Counted cash");
      expect(input).toBeEnabled();
      fireEvent.change(input, { target: { value: "480" } });
      expect(screen.getByText("Variance unavailable")).toBeVisible();
      expect(screen.getByTestId("variance-unavailable")).toHaveTextContent("could not be verified from Square");
      expect(screen.queryByText("Balanced")).not.toBeInTheDocument();
    });

    it("shows no variance while a Square drawer is open, with the partial figure labelled as unverified", async () => {
      pilotApiMocks.fetchPilotDailyClose.mockResolvedValue(closeResponse({
        expectedCash: null, partialExpectedCash: 500, expectedCashComplete: false, openShiftCount: 1,
        varianceUnavailableReason: "A Square cash drawer is still open for this business date. Expected cash can be verified once every drawer is closed.",
      }));
      render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);

      const input = await screen.findByLabelText("Counted cash");
      fireEvent.change(input, { target: { value: "480" } });
      expect(screen.getByText("Variance unavailable")).toBeVisible();
      expect(screen.queryByText("$20.00 short")).not.toBeInTheDocument();
      expect(screen.getByTestId("variance-unavailable")).toHaveTextContent("still open");
      expect(screen.getByTestId("partial-expected-cash")).toHaveTextContent("Observed so far in Square: $500.00");
      expect(screen.getByTestId("partial-expected-cash")).toHaveTextContent("not a verified expected cash");
    });

    it("sends the staff count, not Square's, when completing the close", async () => {
      pilotApiMocks.fetchPilotDailyClose.mockResolvedValue(closeResponse({ expectedCash: 500, closedCash: 495, providerClosedCash: 495, unreconciledShiftCount: 0 }));
      pilotApiMocks.updatePilotDailyClose.mockResolvedValue(closeResponse({ expectedCash: 500, closedCash: 495, countedCash: 490, overShort: -10, unreconciledShiftCount: 0 }));
      pilotApiMocks.finalizePilotDailyClose.mockResolvedValue(closeResponse({ expectedCash: 500, closedCash: 495, countedCash: 490, overShort: -10, unreconciledShiftCount: 0 }, "COMPLETED"));
      render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);

      fireEvent.change(await screen.findByLabelText("Counted cash"), { target: { value: "490" } });
      fireEvent.click(screen.getByRole("button", { name: "Complete close" }));
      fireEvent.click(await screen.findByRole("button", { name: "Confirm and complete" }));
      await waitFor(() => expect(pilotApiMocks.updatePilotDailyClose).toHaveBeenCalledWith(31, { notes: "", reconciliation: { countedCash: 490 } }));
      await waitFor(() => expect(pilotApiMocks.finalizePilotDailyClose).toHaveBeenCalledWith(31));
    });

    it("shows the frozen count and variance on a completed close and keeps the count read-only", async () => {
      pilotApiMocks.fetchPilotDailyClose.mockResolvedValue(closeResponse({ expectedCash: 500, closedCash: 495, providerClosedCash: 495, countedCash: 490, overShort: -10, unreconciledShiftCount: 0 }, "COMPLETED"));
      render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);

      const input = await screen.findByLabelText("Counted cash");
      expect(input).toHaveValue(490);
      expect(input).toBeDisabled();
      expect(screen.getByText("$10.00 short")).toBeVisible();
      expect(screen.getByTestId("count-disagreement")).toHaveTextContent("-$5.00");
    });
  });

  describe("completed close CSV download (frozen snapshot)", () => {
    const frozen = {
      healthStatus: "Ready with warnings",
      sales: { grossSales: 1000, discounts: 50, tax: 123.5, tips: 80, refunds: 40, netSales: 910, orders: 42, cancelledOrders: 2, salesStatus: "available" },
      cashReconciliation: { status: "available", mode: "drawer_shift", expectedCash: 500, countedCash: 490, overShort: -10, varianceStatus: "available", providerClosedCash: 495, closedCash: 495, providerCountDifference: -5, unreconciledShiftCount: 0 },
      usage: { totals: {}, ingredientUsage: [] },
      reconciliation: {},
      square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
      readyToFinalize: true,
    };
    const response = (status: string, summarySnapshot: Record<string, unknown>, live: Record<string, unknown> = frozen) => ({
      session: { id: 31, organizationId: 42, locationId: 7, businessDate: "2026-08-30", status, summarySnapshot, usageSnapshot: {}, exceptionsSnapshot: [], notes: "Short by $10, rechecked", completedAt: status === "COMPLETED" ? "2026-08-31T02:00:00+00:00" : null, currentSnapshot: live },
      snapshot: live,
      usage: { totals: {}, ingredientUsage: [] },
      exceptions: [],
      history: [],
      location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" },
      businessDate: "2026-08-30",
      square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    });

    // The real downloadCsvFile runs; only the browser primitives it calls are captured.
    async function captureDownload(click: () => void) {
      let blob: Blob | null = null;
      let filename = "";
      const originalCreate = URL.createObjectURL;
      const originalRevoke = URL.revokeObjectURL;
      URL.createObjectURL = vi.fn((b: Blob) => { blob = b; return "blob:daily-close"; });
      URL.revokeObjectURL = vi.fn();
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { filename = this.download; });
      try {
        click();
        const captured = blob as Blob | null;
        const text = captured ? await new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = reject; reader.readAsText(captured); }) : null;
        return { text, filename, type: captured?.type ?? "" };
      } finally {
        clickSpy.mockRestore();
        URL.createObjectURL = originalCreate;
        URL.revokeObjectURL = originalRevoke;
      }
    }

    const HEADER = "businessDate,location,status,completedAt,salesStatus,salesStatusReason,grossSales,discounts,tax,tips,refunds,netSales,orders,cancelledOrders,expectedCash,countedCash,cashVariance,cashVarianceStatus,cashVarianceUnavailableReason,squareClosedDrawerCash,squareCountDifference,observedExpectedCashUnverified,notes";

    it("downloads the exact frozen figures, ignoring later live POS data on the same response", async () => {
      const live = { ...frozen, sales: { ...frozen.sales, netSales: 1234, orders: 99, refunds: 0 }, cashReconciliation: { ...frozen.cashReconciliation, expectedCash: 999, overShort: -509 } };
      pilotApiMocks.fetchPilotDailyClose.mockResolvedValue(response("COMPLETED", frozen, live));
      render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);

      const button = await screen.findByRole("button", { name: "Download close CSV" });
      const result = await captureDownload(() => fireEvent.click(button));
      expect(result.filename).toBe("flowtally-daily-close-line-kitchen-2026-08-30.csv");
      expect(result.type).toContain("text/csv");
      expect(result.text).toBe([
        HEADER,
        '2026-08-30,Line Kitchen,COMPLETED,2026-08-31T02:00:00+00:00,available,,1000.00,50.00,123.50,80.00,40.00,910.00,42,2,500.00,490.00,-10.00,available,,495.00,-5.00,,"Short by $10, rechecked"',
      ].join("\n"));
    });

    it("downloads unavailable amounts as empty cells with a status and reason, never zeros", async () => {
      const partial = {
        ...frozen,
        cashReconciliation: { status: "available", mode: "drawer_shift", expectedCash: null, partialExpectedCash: 500, countedCash: 480, overShort: null, varianceStatus: "unavailable", varianceUnavailableReason: "A Square cash drawer is still open.", openShiftCount: 1 },
      };
      pilotApiMocks.fetchPilotDailyClose.mockResolvedValue(response("COMPLETED", partial));
      render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);

      const button = await screen.findByRole("button", { name: "Download close CSV" });
      const result = await captureDownload(() => fireEvent.click(button));
      expect(result.text?.split("\n")[1]).toBe(
        '2026-08-30,Line Kitchen,COMPLETED,2026-08-31T02:00:00+00:00,available,,1000.00,50.00,123.50,80.00,40.00,910.00,42,2,,480.00,,unavailable,A Square cash drawer is still open.,,,500.00,"Short by $10, rechecked"',
      );
    });

    it("offers no frozen download for a draft close", async () => {
      pilotApiMocks.fetchPilotDailyClose.mockResolvedValue(response("DRAFT", {}));
      render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);
      await screen.findByLabelText("Counted cash");
      expect(screen.queryByRole("button", { name: "Download close CSV" })).not.toBeInTheDocument();
    });
  });

});
