import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PilotReportsPage } from "../../src/pilot/PilotReportsPage";
import { calendarWeekRange } from "../../src/pilot/reports/reportDateRange";
import { locationDateKey } from "../../src/pilot/workspace/timezone";

const mockFetch = vi.hoisted(() => vi.fn());
vi.mock("../../src/pilot/pilotApi", async () => {
  const actual = await vi.importActual<typeof import("../../src/pilot/pilotApi")>("../../src/pilot/pilotApi");
  return { ...actual, fetchPilotReport: mockFetch };
});
vi.mock("../../src/pilot/PilotSessionProvider", () => ({
  usePilotSession: () => ({ currentLocation: { id: 1, timezone: "America/Toronto" }, membershipRole: "owner" }),
}));

const reportRange = calendarWeekRange(locationDateKey(new Date().toISOString(), "America/Toronto"));
const report: any = {
  scope: { organizationId: 1, locationId: 1, locationName: "Harbour Kitchen", timezone: "America/Toronto" },
  period: { view: "weekly", startDate: reportRange.startDate, endDate: reportRange.endDate, priorStartDate: "2026-09-28", priorEndDate: "2026-10-04" },
  sales: { currency: "CAD", status: "available", available: true, coverage: { status: "verified", confirmedZero: false, coveredDays: 7, periodDays: 7 }, grossItemSales: 180, discounts: 2.7, tax: 0, tips: 4.5, refunds: 0, totalCollected: 181.8, orderCount: 8, unitsSold: 10, source: "square_daily_sales_summaries", byMenuItem: [{ menuItemId: 1, name: "Harbour Burger", category: "Burgers", quantity: 10, grossAmount: 180, netAmount: 177.3, costAvailable: true }], unmappedLines: [] },
  purchasing: { spend: 240, invoiceCount: 3, pendingSpend: 30 }, inventory: { summary: { inventoryValue: 99.4 } }, costing: { estimatedFoodCostPercent: 12.3, costCoveragePercent: 100, costReadySalesAmount: 177.3, totalMappedMenuSalesAmount: 177.3, unmappedNetSalesAfterRefundsAmount: 0, unmappedRefundStatus: "none" }, variance: {}, usageVariance: { valid: false, message: "Physical variance unavailable", rows: [] }, changes: { sales: { current: 181.8, prior: 171.8, delta: 10, percent: 5.8 }, orders: null, purchaseSpend: null, menuMovers: [] }, exceptions: [], generatedAt: "2026-10-07T14:00:00Z",
};

function renderPage(value = report) {
  mockFetch.mockResolvedValueOnce(value);
  render(<MemoryRouter><PilotReportsPage /></MemoryRouter>);
}

async function openSales() {
  await screen.findByRole("heading", { name: "Overview" });
  fireEvent.click(screen.getByRole("button", { name: "Sales" }));
  await screen.findByText("Sales by item");
}

describe("PilotReportsPage", () => {
  beforeEach(() => mockFetch.mockReset());

  it("mounts the consolidated workspace and preserves authoritative item availability", async () => {
    renderPage();
    await openSales();
    expect(screen.getByText("Harbour Burger")).toBeInTheDocument();
    expect(screen.getByText("$177.30")).toBeInTheDocument();
    expect(screen.getByText("Requested range:")).toBeInTheDocument();
    expect(screen.queryByText("5.8%")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Purchases" }));
    expect((await screen.findAllByText("$240.00")).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Inventory" }));
    expect(await screen.findByText("$99.40")).toBeInTheDocument();
  });

  it("shows a verified sales comparison only with a verified prior period", async () => {
    renderPage({ ...report, period: { ...report.period, priorCoverage: { status: "verified" } } });
    await screen.findByRole("heading", { name: "Overview" });
    expect(screen.getByText("5.8%")).toBeInTheDocument();

    cleanup();
    mockFetch.mockReset();
    renderPage({ ...report, period: { ...report.period, priorCoverage: { status: "partial" } } });
    await screen.findAllByRole("heading", { name: "Overview" });
    expect(screen.queryByText("5.8%")).not.toBeInTheDocument();
  });

  it("does not call fully refunded activity confirmed zero", async () => {
    renderPage({ ...report, sales: { ...report.sales, totalCollected: 0, orderCount: 1, unitsSold: 1, coverage: { status: "verified", confirmedZero: false, coveredDays: 7, periodDays: 7 } } });
    await screen.findByRole("heading", { name: "Overview" });
    expect(screen.queryByText("Confirmed zero.")).not.toBeInTheDocument();
    expect(screen.getByText("$0.00")).toBeInTheDocument();
    expect(screen.getAllByText("1").length).toBeGreaterThan(0);
  });

  it("does not claim net unmapped sales when sales coverage is unavailable or partial", async () => {
    renderPage({ ...report, sales: { ...report.sales, status: "unavailable", available: false, totalCollected: null, coverage: { status: "unavailable", reason: "No completed import covers this period." } }, costing: { ...report.costing, unmappedNetSalesAfterRefundsAmount: 0 } });
    await openSales();
    const unavailableMetric = screen.getByText("Net unmapped sales").closest("article") as HTMLElement;
    expect(unavailableMetric).toHaveTextContent("Unavailable");
    expect(unavailableMetric).not.toHaveTextContent("Confirmed zero");

    cleanup();
    mockFetch.mockReset();
    renderPage({ ...report, sales: { ...report.sales, status: "partial", available: false, coverage: { status: "partial", reason: "Sales are verified for 5 of 7 days." } }, costing: { ...report.costing, unmappedNetSalesAfterRefundsAmount: 0 } });
    await openSales();
    const partialMetric = screen.getByText("Net unmapped sales").closest("article") as HTMLElement;
    expect(partialMetric).toHaveTextContent("Unavailable");
    expect(partialMetric).toHaveTextContent("Partially verified");
  });

  it("rejects a response whose period does not match the requested range", async () => {
    mockFetch.mockResolvedValueOnce({ ...report, period: { ...report.period, startDate: "2020-01-01" } });
    render(<MemoryRouter><PilotReportsPage /></MemoryRouter>);
    expect(await screen.findByText("The report service returned a different date range than requested.")).toBeInTheDocument();
    expect(screen.queryByText("The authoritative report does not provide a daily sales series for this range.")).not.toBeInTheDocument();
  });

  it("does not present item rankings as a time-series trend", async () => {
    renderPage();
    await screen.findByRole("heading", { name: "Overview" });
    expect(screen.queryByRole("img", { name: /sales trend/i })).not.toBeInTheDocument();
    expect(screen.getByText("The authoritative report does not provide a daily sales series for this range.")).toBeInTheDocument();
  });

  it("shows verified, partial, unavailable and confirmed-zero coverage distinctly", async () => {
    renderPage({ ...report, sales: { ...report.sales, coverage: { status: "partial", reason: "Sales are verified for 5 of 7 days.", coveredDays: 5, periodDays: 7 } } });
    expect(await screen.findByText("Partially verified data.")).toBeInTheDocument();

    mockFetch.mockReset();
    renderPage({ ...report, sales: { ...report.sales, totalCollected: null, orderCount: 0, unitsSold: null, available: false, status: "unavailable", coverage: { status: "unavailable", reason: "No completed import covers this period." } } });
    expect(await screen.findByText("Data unavailable.")).toBeInTheDocument();
    expect(screen.queryByText("$0.00")).not.toBeInTheDocument();

    mockFetch.mockReset();
    renderPage({ ...report, sales: { ...report.sales, totalCollected: 0, orderCount: 0, unitsSold: 0, coverage: { status: "verified", confirmedZero: true, coveredDays: 7, periodDays: 7 } } });
    expect(await screen.findByText("Confirmed zero.")).toBeInTheDocument();
    expect(screen.getByText("$0.00")).toBeInTheDocument();
  });

  it("never allocates a partial refund into net unmapped sales", async () => {
    renderPage({ ...report, costing: { ...report.costing, unmappedNetSalesAfterRefundsAmount: 12, unmappedRefundStatus: "partial_unallocated" } });
    await openSales();
    const metric = screen.getByText("Net unmapped sales").closest("article") as HTMLElement;
    expect(within(metric).getAllByText("Unavailable")[0]).toBeInTheDocument();
    expect(metric).toHaveTextContent("Partial refunds cannot be allocated");
  });

  it("keeps item sales unavailable when the authoritative report says so", async () => {
    renderPage({ ...report, sales: { ...report.sales, byMenuItem: [], byMenuItemUnavailableReason: "Item sales require complete verified coverage." } });
    await openSales();
    expect(screen.getByText("Item sales require complete verified coverage.")).toBeInTheDocument();
  });

  it("drops stale data on a failed retry and recovers", async () => {
    mockFetch.mockRejectedValueOnce(new Error("Report service unavailable")).mockResolvedValueOnce(report);
    render(<MemoryRouter><PilotReportsPage /></MemoryRouter>);
    expect(await screen.findByText("Report service unavailable")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Overview" })).toBeInTheDocument());
    expect(screen.queryByText("Report service unavailable")).not.toBeInTheDocument();
  });
});
