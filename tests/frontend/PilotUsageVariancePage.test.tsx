import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PilotUsageVariancePage } from "../../src/pilot/PilotUsageVariancePage";

const api = vi.hoisted(() => ({ fetchPilotUsageVariance: vi.fn(), fetchSquareUsage: vi.fn() }));
const session = vi.hoisted(() => ({ modules: ["MENU_COSTING"] as string[] }));

vi.mock("../../src/pilot/PilotSessionProvider", () => ({
  usePilotSession: () => ({
    organization: { id: 42, name: "Cafe" },
    currentLocation: { id: 7, name: "Queen St", timezone: "America/Toronto" },
    locations: [{ id: 7, name: "Queen St", timezone: "America/Toronto" }, { id: 9, name: "King St", timezone: "America/Toronto" }],
    enabledModuleKeys: session.modules,
  }),
}));
vi.mock("../../src/pilot/pilotApi", async () => {
  const actual = (await vi.importActual("../../src/pilot/pilotApi")) as any;
  return { ...actual, fetchPilotUsageVariance: api.fetchPilotUsageVariance };
});
vi.mock("../../src/lib/squareIntegration", async () => {
  const actual = (await vi.importActual("../../src/lib/squareIntegration")) as any;
  return { ...actual, fetchSquareUsage: api.fetchSquareUsage };
});

const { PilotApiError } = await import("../../src/pilot/pilotApi");

function report(overrides: Record<string, unknown> = {}, locationId = 7) {
  return {
    locationId, provider: "clover", activeProviders: ["clover"], status: "ok", reason: null,
    period: { startDate: "2026-12-09", endDate: "2026-12-15", timezone: "America/Toronto" },
    coverage: { state: "verified", soldUnits: "40.0000", calculableSoldUnits: "40.0000", excludedUnits: "0.0000", exceptions: [] },
    freshness: { lastSyncAt: "2026-12-16T10:00:00Z", syncStatus: "ok", source: "clover" },
    rows: [
      { inventoryItemId: 1, name: "Beef", unit: "kg", theoreticalUsage: "8.0000", actualUsage: "8.5000", variance: "0.5000", variancePercent: "6.2500", varianceUnavailableReason: null, countBasis: { openingCountCompletedAt: "2026-12-09T05:00:00Z", closingCountCompletedAt: "2026-12-16T04:00:00Z" }, warnings: [] },
      { inventoryItemId: 2, name: "Milk", unit: "L", theoreticalUsage: "20.0000", actualUsage: "30.0000", variance: null, variancePercent: null, varianceUnavailableReason: "count_interval_differs_from_window", countBasis: { openingCountCompletedAt: "2026-12-01T05:00:00Z", closingCountCompletedAt: "2026-12-16T04:00:00Z" }, warnings: [] },
    ],
    totalsByUnit: [{ unit: "kg", theoreticalUsage: "8.0000", actualUsage: "8.5000", variance: "0.5000" }, { unit: "L", theoreticalUsage: "20.0000", actualUsage: "30.0000", variance: null }],
    mixedUnits: true,
    ...overrides,
  };
}

const renderPage = (url = "/") => render(<MemoryRouter initialEntries={[url]}><PilotUsageVariancePage /></MemoryRouter>);

describe("PilotUsageVariancePage", () => {
  // Freeze only Date so the page's default period (previous 7 business days) matches the fixed fixtures on any day.
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-16T15:00:00Z") }); });
  afterEach(() => { vi.useRealTimers(); });
  beforeEach(() => { vi.clearAllMocks(); session.modules = ["MENU_COSTING"]; api.fetchPilotUsageVariance.mockResolvedValue(report()); });

  it("renders a valid comparison, null variance as unavailable with reason, and per-unit totals", async () => {
    renderPage();
    expect(await screen.findByTestId("usage-provider")).toHaveTextContent("Clover");
    expect(screen.getByTestId("usage-row-1")).toHaveTextContent("+0.5 kg");
    const milk = screen.getByTestId("usage-row-2");
    expect(milk).toHaveTextContent("Unavailable");
    expect(milk).toHaveTextContent(/cover a different span/i);
    expect(milk).toHaveTextContent("30 L");
    expect(screen.getByTestId("usage-total-kg")).toBeInTheDocument();
    expect(screen.getByTestId("usage-total-L")).toBeInTheDocument();
    expect(screen.getByText(/never added together/i)).toBeInTheDocument();
    expect(api.fetchPilotUsageVariance).toHaveBeenCalledTimes(1);
    expect(api.fetchPilotUsageVariance.mock.calls[0][0].locationId).toBe(7);
  });

  it("honours Daily Close deep-link location and period (end instant is exclusive)", async () => {
    api.fetchPilotUsageVariance.mockImplementation(async ({ locationId, startDate, endDate }: any) => report({ period: { startDate, endDate, timezone: "America/Toronto" } }, locationId));
    renderPage("/?locationId=9&startAt=2026-12-04T05:00:00Z&endAt=2026-12-05T05:00:00Z");
    await screen.findByTestId("usage-provider");
    expect(api.fetchPilotUsageVariance).toHaveBeenCalledWith({ locationId: 9, startDate: "2026-12-04", endDate: "2026-12-04" });
    expect(screen.getByLabelText("Location")).toHaveValue("9");
  });

  it("ignores a deep link for an unknown location or invalid period", async () => {
    renderPage("/?locationId=999&startAt=nope&endAt=nope");
    await screen.findByTestId("usage-provider");
    expect(api.fetchPilotUsageVariance).toHaveBeenCalledWith({ locationId: 7, startDate: "2026-12-09", endDate: "2026-12-15" });
  });

  it("never presents no_sales_recorded as a confirmed zero", async () => {
    api.fetchPilotUsageVariance.mockResolvedValue(report({ coverage: { state: "no_sales_recorded", soldUnits: "0.0000", calculableSoldUnits: "0.0000", excludedUnits: "0.0000", exceptions: [] }, totalsByUnit: [{ unit: "kg", theoreticalUsage: "0.0000", actualUsage: null, variance: null }], rows: [{ inventoryItemId: 1, name: "Beef", unit: "kg", theoreticalUsage: "0.0000", actualUsage: null, variance: null, variancePercent: null, varianceUnavailableReason: "needs_two_completed_counts", countBasis: null, warnings: [] }] }));
    renderPage();
    expect(await screen.findByText(/not a confirmed zero/i)).toBeInTheDocument();
    expect(screen.getByTestId("usage-row-1")).toHaveTextContent("Not confirmed");
    expect(screen.getByTestId("usage-total-kg")).toHaveTextContent("Not confirmed");
    expect(screen.getByTestId("usage-row-1")).not.toHaveTextContent(/\b0 kg/);
  });

  it("shows partial coverage", async () => {
    api.fetchPilotUsageVariance.mockResolvedValue(report({ coverage: { state: "partial", soldUnits: "40.0000", calculableSoldUnits: "30.0000", excludedUnits: "10.0000", exceptions: [{ reason: "unmapped_items", units: "10.0000" }] } }));
    renderPage();
    expect(await screen.findByText(/30 of 40 sold units are included; 10 excluded/)).toBeInTheDocument();
  });

  it.each([
    [{ status: "unconnected", provider: null, activeProviders: [], reason: "no_active_provider", rows: [], totalsByUnit: [] }, /No POS is connected/i],
    [{ status: "conflict", provider: null, activeProviders: ["square", "clover"], reason: "multiple_active_providers", rows: [], totalsByUnit: [] }, /More than one POS provider/i],
    [{ status: "unavailable", provider: "square", reason: "module_disabled:SQUARE_INTEGRATION", rows: [], totalsByUnit: [] }, /square integration module is not enabled/i],
  ])("shows %# state without figures", async (override, text) => {
    api.fetchPilotUsageVariance.mockResolvedValue(report(override));
    renderPage();
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByText("Items")).not.toBeInTheDocument();
    expect(screen.queryByTestId("usage-provider")).not.toBeInTheDocument();
  });

  it("shows role-restricted message without Retry on 403", async () => {
    api.fetchPilotUsageVariance.mockRejectedValue(new PilotApiError("Forbidden", 403));
    renderPage();
    expect(await screen.findByText(/owners and managers/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("shows failure with Retry that recovers", async () => {
    api.fetchPilotUsageVariance.mockRejectedValueOnce(new PilotApiError("Server exploded", 500));
    renderPage();
    expect(await screen.findByText("Server exploded")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("usage-provider")).toBeInTheDocument();
    expect(screen.queryByText("Server exploded")).not.toBeInTheDocument();
  });

  it("fails closed when the response is for another location or period", async () => {
    api.fetchPilotUsageVariance.mockResolvedValue(report({}, 9));
    renderPage();
    expect(await screen.findByText(/different location or period/i)).toBeInTheDocument();
    expect(screen.queryByTestId("usage-provider")).not.toBeInTheDocument();
  });

  it("ignores a stale slower response after switching location", async () => {
    let resolveFirst: (v: unknown) => void = () => undefined;
    api.fetchPilotUsageVariance
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockResolvedValueOnce(report({ provider: "square", activeProviders: ["square"] }, 9));
    renderPage();
    fireEvent.change(screen.getByLabelText("Location"), { target: { value: "9" } });
    expect(await screen.findByTestId("usage-provider")).toHaveTextContent("Square");
    resolveFirst(report({ provider: "clover" }, 7));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId("usage-provider")).toHaveTextContent("Square");
  });

  it("validates the period client-side and sends inclusive dates", async () => {
    renderPage();
    await screen.findByTestId("usage-provider");
    fireEvent.change(screen.getByLabelText("Start date"), { target: { value: "2026-12-10" } });
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2026-12-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/on or after the start date/i);
    fireEvent.change(screen.getByLabelText("Start date"), { target: { value: "2026-09-01" } });
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2026-12-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/62 days or fewer/i);
    expect(api.fetchPilotUsageVariance).toHaveBeenCalledTimes(1);
  });

  it("falls back to the legacy Square report only when the new route is not deployed (404) and Square module is on", async () => {
    session.modules = ["MENU_COSTING", "SQUARE_INTEGRATION"];
    api.fetchPilotUsageVariance.mockRejectedValue(new PilotApiError("Not found", 404));
    api.fetchSquareUsage.mockRejectedValue(new Error("legacy called"));
    renderPage();
    await waitFor(() => expect(api.fetchSquareUsage).toHaveBeenCalled());
  });

  it("legacy fallback stays module-gated", async () => {
    api.fetchPilotUsageVariance.mockRejectedValue(new PilotApiError("Not found", 404));
    renderPage();
    expect(await screen.findByText(/not available for this organization/i)).toBeInTheDocument();
    expect(api.fetchSquareUsage).not.toHaveBeenCalled();
  });
  it("a 404 for a location after the route has answered is a location error, not the legacy fallback (F1)", async () => {
    session.modules = ["MENU_COSTING", "SQUARE_INTEGRATION"];
    api.fetchPilotUsageVariance.mockImplementation(async ({ locationId }: { locationId: number }) => {
      if (locationId === 9) throw new PilotApiError("Location not found", 404);
      return report({}, locationId);
    });
    renderPage();
    expect(await screen.findByTestId("usage-provider")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Location"), { target: { value: "9" } });
    expect(await screen.findByRole("alert")).toHaveTextContent(/location not found/i);
    expect(api.fetchSquareUsage).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Location"), { target: { value: "7" } });
    expect(await screen.findByTestId("usage-provider")).toBeInTheDocument();
  });

  it("says which period the figures belong to while the date fields hold unapplied dates", async () => {
    renderPage();
    await screen.findByTestId("usage-provider");
    expect(screen.queryByTestId("usage-dates-pending")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Start date"), { target: { value: "2026-12-20" } });
    expect(screen.getByTestId("usage-dates-pending")).toHaveTextContent("Showing 2026-12-09 to 2026-12-15");
    fireEvent.change(screen.getByLabelText("Start date"), { target: { value: "2026-12-09" } });
    expect(screen.queryByTestId("usage-dates-pending")).not.toBeInTheDocument();
  });

  it("keeps item warnings visible in the compact rows", async () => {
    const base = report();
    api.fetchPilotUsageVariance.mockResolvedValue(report({ rows: [{ ...base.rows[0], warnings: ["Count includes an open case."] }] }));
    renderPage();
    expect(await screen.findByText("Count includes an open case.")).toBeInTheDocument();
  });
});
