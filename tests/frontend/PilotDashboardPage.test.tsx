import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PilotDashboardPage } from "../../src/pilot/PilotDashboardPage";

const pilotApiMocks = vi.hoisted(() => ({
  fetchPilotDashboard: vi.fn(),
  fetchPilotPosLocationStatus: vi.fn(),
}));

vi.mock("../../src/pilot/PilotSessionProvider", () => ({
  usePilotSession: () => ({ currentLocation: { id: 4, name: "Queen St Cafe" } }),
}));

vi.mock("../../src/pilot/pilotApi", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    fetchPilotDashboard: pilotApiMocks.fetchPilotDashboard,
    fetchPilotPosLocationStatus: pilotApiMocks.fetchPilotPosLocationStatus,
  };
});

describe("PilotDashboardPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pilotApiMocks.fetchPilotPosLocationStatus.mockResolvedValue({ locationId: 4, activeProviders: ["square"], status: "square", canManage: true });
    pilotApiMocks.fetchPilotDashboard.mockResolvedValue({
      insights: { today: { totalCollected: 181.8, orderCount: 8 }, estimatedFoodCost: { estimatedFoodCostPercent: 12.3, costCoveragePercent: 100 } },
      summary: {
        weeklyInvoiceSpend: 1200,
        weeklyInvoiceCount: 4,
        monthlyInvoiceSpend: 3400,
        monthlyInvoiceCount: 12,
        inventoryValue: 9000,
        inventoryItemCount: 45,
        inventoryReorderNowCount: 2,
        inventoryLowStockCount: 5,
        invoiceReviewQueueCount: 3,
        inventoryCountNeededCount: 1,
        recentPriceChangeCount: 2,
        inventoryUrgentReorderCount: 2,
        inventoryRunningLowCount: 5,
        weeklyWindow: { label: "This week", startDate: "2026-11-16", endDate: "2026-11-22" },
      },
      recentInvoices: [],
      recentMovements: [
        {
          id: 1,
          inventoryItemName: "Chicken Breast",
          reason: "Count finalized",
          quantityDelta: -2,
          unit: "kg",
          createdAt: "2026-08-25T10:00:00.000Z",
        },
      ],
      recentPriceChanges: [
        {
          id: 1,
          itemName: "Milk",
          supplier: "Dairy Co",
          changePercent: 8,
          invoiceDate: "2026-08-24",
        },
      ],
      pendingDraftInvoices: [
        {
          id: 2,
          invoiceNumber: "FD-1002",
          invoiceDate: "2026-08-19",
          supplier: { id: 21, name: "Fresh Dairy Toronto" },
          status: "Draft",
        },
      ],
      pendingDraftCountSessions: [
        {
          id: 7,
          countedLineCount: 0,
          itemCount: 10,
          varianceTotal: 0,
          status: "Draft",
        },
      ],
      pendingDraftDailyCloseSessions: [
        {
          id: 9,
          organizationId: 1,
          locationId: 4,
          businessDate: "2026-08-28",
          status: "DRAFT",
          summarySnapshot: {},
          usageSnapshot: {},
          exceptionsSnapshot: [],
          notes: "Late deliveries",
          completedAt: null,
          completedByUserId: null,
          createdByUserId: 1,
          createdAt: "2026-08-28T22:00:00.000Z",
          updatedAt: "2026-08-28T22:00:00.000Z",
        },
      ],
      pendingDraftReorderPlans: [
        {
          id: 5,
          name: "Weekly Reorder",
          lineCount: 4,
          supplierCount: 2,
          status: "Draft",
        },
      ],
      supplierSpend: [
        {
          supplier: "Dairy Co",
          invoiceCount: 4,
          spend: 1200,
          change: 5,
        },
      ],
      reorderSuggestions: [
        {
          id: 1,
          inventoryItemId: 30,
          inventoryItemName: "Butter",
          category: "Dairy",
          supplier: "Dairy Co",
          currentQuantity: 2,
          unit: "kg",
          minimumQuantity: 5,
          parLevel: 8,
          suggestedQuantity: 6,
          adjustedQuantity: 6,
          latestPurchasePrice: 8,
          estimatedCost: 48,
          stockStatus: "Reorder now",
          status: "Urgent",
          daysRemaining: 1,
        },
      ],
      workflow: {
        purchase: "Needs review",
        review: "Needs review",
        inventory: "Not ready",
        reorder: "Alert",
        close: "Open",
        export: "Not ready",
      },
      operationalAttention: {
        reorder: { count: 2, severity: "urgent" },
        square: { syncErrorCount: 1, unmappedVariationCount: 2, severity: "urgent" },
        dailyClose: { count: 1, severity: "attention" },
      },
    });
  });

  it("prioritizes urgent metrics and keeps unfinished work clear", async () => {
    render(
      <MemoryRouter>
        <PilotDashboardPage />
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: "Dashboard" })).toBeVisible();
    const todayHeading = screen.getByRole("heading", { name: "Today" });
    expect(todayHeading).toHaveClass("text-2xl");
    expect(todayHeading.closest(".rounded-2xl")?.querySelector('[aria-label="Refresh dashboard"]')).not.toBeNull();
    expect(screen.getByRole("heading", { name: "Operations" })).toBeVisible();
    expect(screen.getByText("Reorder now")).toBeVisible();
    expect(screen.getByText("Review reorder")).toBeVisible();
    expect(screen.getByText("Square sync needs attention")).toBeVisible();
    expect(screen.getByText("Square variations need mapping")).toBeVisible();
    expect(screen.getByText("Daily Close is outstanding")).toBeVisible();
    expect(screen.getByText("2 item(s) are out of stock or below their minimum. 5 more running low.")).toBeVisible();
    expect(screen.getByText("2 urgent")).toBeVisible();
    expect(screen.getByText(/5 running low \(below PAR, above minimum\)/)).toBeVisible();
    expect(screen.getByText(/4 invoices · Nov 16 – Nov 22/)).toBeVisible();
    expect(screen.queryByText("These are unfinished records, not history. Reopen the exact invoice, count, daily close, or reorder draft you last touched.")).not.toBeInTheDocument();
    expect(screen.queryByText("The items that need attention now, from low stock through urgent reorder.")).not.toBeInTheDocument();
    expect(screen.getByText("Close")).toBeVisible();
    expect(screen.getByText(/areas need attention/)).toBeVisible();
    expect(screen.getByText("Drafts in progress")).toBeVisible();
    expect(screen.queryByText("How are we doing?")).not.toBeInTheDocument();
    expect(screen.queryByText("What should you do next?")).not.toBeInTheDocument();
    expect(screen.getByText("Purchase draft")).toBeVisible();
    expect(screen.getByText("Stock count draft")).toBeVisible();
    expect(screen.getByText("Daily Close draft")).toBeVisible();
    expect(screen.getByText("Reorder plan draft")).toBeVisible();
    expect(screen.getByText("Purchase draft").closest("a")).toHaveAttribute("href", "/app/purchases?invoiceId=2");
    expect(screen.getByText("Stock count draft").closest("a")).toHaveAttribute("href", "/app/inventory?view=counts&sessionId=7");
    expect(screen.getByText("Daily Close draft").closest("a")).toHaveAttribute("href", "/app/daily-close?locationId=4&businessDate=2026-08-28");
    expect(screen.getByText("Reorder plan draft").closest("a")).toHaveAttribute("href", "/app/inventory?view=reorder&planId=5");

    expect(screen.getByRole("link", { name: /Review reorder/ })).toHaveAttribute("href", "/app/inventory?view=reorder");
  });

  it("does not present a day with no recorded sales as a confirmed zero", async () => {
    const base = await pilotApiMocks.fetchPilotDashboard();
    pilotApiMocks.fetchPilotDashboard.mockResolvedValue({
      ...base,
      insights: { today: { totalCollected: 0, orderCount: 0 }, estimatedFoodCost: { estimatedFoodCostPercent: null, costCoveragePercent: 0, totalMappedMenuSalesAmount: 0 } },
    });
    render(<MemoryRouter><PilotDashboardPage /></MemoryRouter>);

    const card = (await screen.findByRole("heading", { name: "Today" })).closest(".pilot-dashboard-today") as HTMLElement;
    expect(card).toHaveTextContent("No sales recorded for today yet. This is not a confirmed $0.");
    for (const label of ["Total collected", "Orders", "Estimated food cost", "Cost coverage"]) {
      expect(within(card).getByText(label).nextElementSibling).toHaveTextContent(/^—$/);
    }
    expect(card).not.toHaveTextContent("$0.00");
    expect(card).not.toHaveTextContent("0%");
  });

  it("shows recorded sales and coverage as reported", async () => {
    render(<MemoryRouter><PilotDashboardPage /></MemoryRouter>);

    const card = (await screen.findByRole("heading", { name: "Today" })).closest(".pilot-dashboard-today") as HTMLElement;
    expect(within(card).getByText("Total collected").nextElementSibling).toHaveTextContent("$181.80");
    expect(within(card).getByText("Orders").nextElementSibling).toHaveTextContent("8");
    expect(within(card).getByText("Cost coverage").nextElementSibling).toHaveTextContent("100%");
    expect(card).not.toHaveTextContent("No sales recorded");
  });

  it("shows an error with Try again, not zeros or an all-clear, when the first load fails", async () => {
    pilotApiMocks.fetchPilotDashboard.mockReset();
    pilotApiMocks.fetchPilotDashboard.mockRejectedValueOnce(new Error("Dashboard service unavailable."));
    pilotApiMocks.fetchPilotDashboard.mockResolvedValueOnce({
      summary: { inventoryValue: 9000, inventoryItemCount: 45, weeklyInvoiceSpend: 1200, weeklyInvoiceCount: 4, monthlyInvoiceSpend: 3400, monthlyInvoiceCount: 12 },
      recentMovements: [], recentPriceChanges: [],
      workflow: { inventory: "Ready", reorder: "Clear", close: "Done", purchase: "Clear" },
    });
    render(<MemoryRouter><PilotDashboardPage /></MemoryRouter>);
    expect(await screen.findByRole("alert")).toHaveTextContent("Dashboard service unavailable.");
    expect(screen.queryByText("No current operational alerts.")).not.toBeInTheDocument();
    expect(screen.queryByText("$0.00")).not.toBeInTheDocument();
    expect(screen.queryByText("Needs attention")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(pilotApiMocks.fetchPilotDashboard).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Needs attention")).toBeVisible();
    expect(screen.getByText("$9,000.00")).toBeVisible();
  });

  const posTile = () => screen.getByText("POS").closest("a") as HTMLElement;

  it("does not show a POS answer for another location as this location's provider", async () => {
    pilotApiMocks.fetchPilotPosLocationStatus.mockResolvedValue({ locationId: 99, activeProviders: ["clover"], status: "clover", canManage: true });
    pilotApiMocks.fetchPilotDashboard.mockResolvedValue({ summary: {}, recentMovements: [], recentPriceChanges: [], workflow: {} });
    render(<MemoryRouter><PilotDashboardPage /></MemoryRouter>);
    await waitFor(() => expect(posTile()).toHaveTextContent("Unavailable"));
    expect(posTile()).toHaveAttribute("href", "/app/pos");
  });

  it("re-reads the POS status on Refresh", async () => {
    render(<MemoryRouter><PilotDashboardPage /></MemoryRouter>);
    await screen.findByRole("heading", { name: "Today" });
    pilotApiMocks.fetchPilotPosLocationStatus.mockResolvedValue({ locationId: 4, activeProviders: ["clover"], status: "clover", canManage: true });
    fireEvent.click(screen.getByRole("button", { name: "Refresh dashboard" }));
    await waitFor(() => expect(posTile()).toHaveTextContent("Clover"));
    expect(pilotApiMocks.fetchPilotPosLocationStatus).toHaveBeenCalledTimes(2);
    expect(pilotApiMocks.fetchPilotPosLocationStatus).toHaveBeenLastCalledWith(4);
  });
});
