import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PilotReportsPage } from "../../src/pilot/PilotReportsPage";

const mockFetch = vi.hoisted(() => vi.fn());
vi.mock("../../src/pilot/pilotApi", async () => ({ ...(await vi.importActual<typeof import("../../src/pilot/pilotApi")>("../../src/pilot/pilotApi")), fetchPilotReport: mockFetch }));
vi.mock("../../src/pilot/PilotSessionProvider", () => ({ usePilotSession: () => ({ currentLocation: { id: 1, timezone: "America/Toronto" }, membershipRole: "owner" }) }));

const response = (startDate: string, endDate: string, total: number) => ({
  period: { startDate, endDate }, scope: {}, generatedAt: "", exceptions: [], variance: {}, purchasing: { spend: 49, invoiceCount: 2 }, inventory: {},
  sales: { totalCollected: total, orderCount: 8, unitsSold: 10, byMenuItem: [], unmappedLines: [], coverage: { status: "partial", reason: "Sales are verified for 1 of 2 days." } },
  costing: { estimatedFoodCostPercent: null }, usageVariance: { valid: true, rows: [] }, changes: { purchaseSpend: { delta: 10, percent: 25 } },
});
const echo = (_view: string, range: { startDate: string; endDate: string }) => Promise.resolve(response(range.startDate, range.endDate, 181.8));

let search = "";
let goBack: () => void = () => {};
function Probe() { search = useLocation().search; const navigate = useNavigate(); goBack = () => navigate(-1); return null; }
const renderAt = (view: "daily" | "weekly", url: string) => render(<MemoryRouter initialEntries={[url]}><PilotReportsPage initialView={view} /><Probe /></MemoryRouter>);
const requested = () => mockFetch.mock.calls.map((call) => `${call[1].startDate}..${call[1].endDate}`);

describe("Dashboard Daily and Weekly periods", () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockFetch.mockImplementation(echo);
    // 02:30 UTC on Saturday Jan 2 is still Friday Jan 1 in Toronto.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-02T02:30:00Z"));
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it("defaults to today in the location timezone as a one-day request with no range controls", async () => {
    renderAt("daily", "/app/dashboard?view=daily");
    await screen.findByText("$181.80");
    expect(requested()).toEqual(["2027-01-01..2027-01-01"]);
    expect(screen.getByLabelText("Business date")).toHaveValue("2027-01-01");
    expect(screen.getByLabelText("Business date")).toHaveAttribute("max", "2027-01-01");
    expect(screen.getByRole("button", { name: "Next day" })).toBeDisabled();
    for (const name of ["Report date range", "Report start date", "Report end date"]) expect(screen.queryByLabelText(name)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Apply" })).not.toBeInTheDocument();
    expect(screen.queryByText("Reports")).not.toBeInTheDocument();
    expect(screen.queryByText("Sales trend")).not.toBeInTheDocument();
  });

  it("loads a picked date at once, keeps it across sections and restores it on back", async () => {
    renderAt("daily", "/app/dashboard?view=daily");
    await screen.findByText("$181.80");
    fireEvent.change(screen.getByLabelText("Business date"), { target: { value: "2026-10-07" } });
    await screen.findByText("$181.80");
    expect(requested().at(-1)).toBe("2026-10-07..2026-10-07");
    fireEvent.click(screen.getByRole("button", { name: "Purchases" }));
    expect(search).toContain("date=2026-10-07");
    expect(search).toContain("section=purchases");
    expect(mockFetch).toHaveBeenCalledTimes(2);
    await act(async () => goBack());
    await screen.findByText("$181.80");
    expect(requested().at(-1)).toBe("2027-01-01..2027-01-01");
  });

  it("deep links to a date, steps by day and ignores half-typed years", async () => {
    renderAt("daily", "/app/dashboard?view=daily&date=2026-10-07&section=sales");
    await screen.findByText("Sales by item");
    fireEvent.click(screen.getByRole("button", { name: "Previous day" }));
    await screen.findByText("Sales by item");
    expect(requested()).toEqual(["2026-10-07..2026-10-07", "2026-10-06..2026-10-06"]);
    fireEvent.change(screen.getByLabelText("Business date"), { target: { value: "0002-10-07" } });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("clamps a future or unreadable date to today", async () => {
    renderAt("daily", "/app/dashboard?view=daily&date=2027-10-07");
    await screen.findByText("$181.80");
    cleanup();
    renderAt("daily", "/app/dashboard?view=daily&date=2026-02-31");
    await screen.findByText("$181.80");
    expect(requested()).toEqual(["2027-01-01..2027-01-01", "2027-01-01..2027-01-01"]);
  });

  it("shows each purchase figure once and no sales warning over purchases", async () => {
    renderAt("daily", "/app/dashboard?view=daily&date=2026-10-07");
    expect(await screen.findByTestId("sales-unavailable")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Purchases" }));
    expect(screen.queryByTestId("sales-unavailable")).not.toBeInTheDocument();
    for (const label of ["Received spend", "Pending review", "Purchase history"]) expect(screen.getAllByText(label)).toHaveLength(1);
    expect(screen.getByText("$49.00")).toBeInTheDocument();
  });

  it("requests exactly one Monday to Sunday week", async () => {
    renderAt("weekly", "/app/dashboard?view=weekly&date=2026-10-07");
    await screen.findByText("$181.80");
    expect(requested()).toEqual(["2026-10-05..2026-10-11"]);
    expect(screen.getByTestId("report-period")).toHaveTextContent("Week of Oct 5, 2026 – Oct 11, 2026");
    fireEvent.click(screen.getByRole("button", { name: "Next week" }));
    await screen.findByText("$181.80");
    expect(requested().at(-1)).toBe("2026-10-12..2026-10-18");
  });

  it("stops the current week at today and shows no part-week comparison", async () => {
    renderAt("weekly", "/app/dashboard?view=weekly");
    await screen.findByText("$181.80");
    expect(requested()).toEqual(["2026-12-28..2027-01-01"]);
    expect(screen.getByText(/Week in progress/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next week" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Purchases" }));
    expect(screen.queryByText("25.0%")).not.toBeInTheDocument();
  });

  it("never shows a slower earlier day over the selected one", async () => {
    let finishFirst: (value: unknown) => void = () => {};
    mockFetch.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; })).mockImplementationOnce(() => Promise.resolve(response("2026-12-31", "2026-12-31", 20)));
    renderAt("daily", "/app/dashboard?view=daily");
    expect(screen.getByRole("status")).toHaveTextContent("Loading the selected day");
    fireEvent.click(screen.getByRole("button", { name: "Previous day" }));
    await screen.findByText("$20.00");
    await act(async () => finishFirst(response("2027-01-01", "2027-01-01", 999)));
    expect(screen.getByText("$20.00")).toBeInTheDocument();
    expect(screen.queryByText("$999.00")).not.toBeInTheDocument();
  });
});
