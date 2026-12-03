import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PilotDailyClosePage } from "../../src/pilot/PilotDailyClosePage";

const sessionMock = vi.hoisted(() => ({ usePilotSession: vi.fn() }));
const api = vi.hoisted(() => ({
  fetchPilotDailyClose: vi.fn(),
  openPilotDailyClose: vi.fn(),
  updatePilotDailyClose: vi.fn(),
  finalizePilotDailyClose: vi.fn(),
  correctPilotDailyClose: vi.fn(),
}));

vi.mock("../../src/pilot/PilotSessionProvider", () => ({ usePilotSession: sessionMock.usePilotSession }));
vi.mock("../../src/pilot/pilotApi", async (importOriginal) => ({ ...((await importOriginal()) as any), ...api }));

// The page derives "today" from the clock; freeze Date so fixtures never age into the future (or fall on a month boundary).
const NOW = "2026-11-20T15:00:00Z";
const TODAY = "2026-11-20";

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    healthStatus: "Ready",
    inventoryValue: 1000,
    sales: { netSales: 500, orders: 20, refunds: 0, cancelledOrders: 0, salesStatus: "available" },
    usage: { period: null, coverage: {}, totals: { theoreticalUsage: 1, actualUsage: 1, discrepancy: 0, discrepancyPercent: 0 }, contributingMenuItems: [], unmappedVariations: [], ingredientUsage: [] },
    variance: { quantity: 0, percent: 0, value: 0 },
    cashReconciliation: { status: "available", mode: "drawer_shift", expectedCash: 200, countedCash: null, overShort: null, openingFloat: 100, cashPayments: 100, cashRefunds: 0, paidIn: 0, paidOut: 0, closedCash: null },
    square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    readyToFinalize: true,
    completion: { eligible: true, blockers: [] },
    ...overrides,
  };
}

function session(id: number, businessDate: string, status: "DRAFT" | "COMPLETED", snap = snapshot(), notes = "") {
  return { id, organizationId: 1, locationId: 7, businessDate, status, summarySnapshot: {}, usageSnapshot: {}, exceptionsSnapshot: [], notes, completedAt: status === "COMPLETED" ? `${businessDate}T23:00:00Z` : null, completedByUserId: null, createdByUserId: 1, createdAt: null, updatedAt: null, currentSnapshot: snap };
}

function response(sess: any, history: any[] = [], extra: Record<string, unknown> = {}) {
  const snap = sess?.currentSnapshot ?? snapshot();
  return { session: sess, snapshot: snap, usage: snap.usage, exceptions: [], history, location: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" }, businessDate: sess?.businessDate ?? TODAY, ...extra };
}

function renderPage(role: string | null = "owner") {
  sessionMock.usePilotSession.mockReturnValue({ organization: { id: 1, name: "Cafe" }, currentLocation: { id: 7, name: "Line Kitchen", timezone: "America/Toronto" }, locations: [{ id: 7, name: "Line Kitchen", timezone: "America/Toronto" }], membershipRole: role });
  return render(<MemoryRouter><PilotDailyClosePage /></MemoryRouter>);
}

const cashField = () => within(screen.getByRole("form", { name: "Correct completed close" })).getByRole("spinbutton");

describe("Daily Close journey", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
  });
  afterEach(() => vi.useRealTimers());

  describe("calendar", () => {
    it("shows completed, draft and not-started days from saved closes and opens a chosen date", async () => {
      const [y, m] = TODAY.split("-");
      const day = (n: number) => `${y}-${m}-${String(n).padStart(2, "0")}`;
      const history = [session(1, day(1), "COMPLETED"), session(2, day(2), "DRAFT")];
      api.fetchPilotDailyClose.mockResolvedValue(response(null, history, { businessDate: TODAY }));
      renderPage();
      const calendar = await screen.findByTestId("daily-close-calendar");
      expect(within(calendar).getByRole("button", { name: /: Completed$/ })).toHaveAttribute("data-date", day(1));
      expect(within(calendar).getByRole("button", { name: /: Draft in progress$/ })).toHaveAttribute("data-date", day(2));
      const notStarted = calendar.querySelector(`[data-date="${day(3)}"]`) as HTMLElement | null;
      expect(notStarted).toHaveAttribute("data-status", "none");
      api.fetchPilotDailyClose.mockResolvedValue(response(history[0], history, { businessDate: day(1) }));
      fireEvent.click(within(calendar).getByRole("button", { name: /: Completed$/ }));
      await waitFor(() => expect(api.fetchPilotDailyClose).toHaveBeenLastCalledWith(7, day(1)));
      expect(await screen.findByText("Completed daily close")).toBeVisible();
    });

    it("cannot open a future date or navigate past the current month", async () => {
      api.fetchPilotDailyClose.mockResolvedValue(response(null, [], { businessDate: TODAY }));
      renderPage();
      const calendar = await screen.findByTestId("daily-close-calendar");
      expect(within(calendar).getByRole("button", { name: "Next month" })).toBeDisabled();
      fireEvent.click(within(calendar).getByRole("button", { name: "Previous month" }));
      expect(within(calendar).getByRole("button", { name: "Next month" })).toBeEnabled();
      // Changing month is local; it never fetches or invents a status.
      expect(api.fetchPilotDailyClose).toHaveBeenCalledTimes(1);
    });
  });

  describe("finalization protection and confirmation", () => {
    const draft = () => session(5, TODAY, "DRAFT");

    it("blocks completion with the backend reason while sales are unverified", async () => {
      const blocked = snapshot({ readyToFinalize: false, sales: { salesStatus: "unavailable", salesUnavailableReason: "Square sales are not verified." }, completion: { eligible: false, blockers: [{ code: "sales_unverified", message: "Sales not verified: Square sales are not verified." }] } });
      api.fetchPilotDailyClose.mockResolvedValue(response(session(5, TODAY, "DRAFT", blocked)));
      renderPage();
      expect(await screen.findByTestId("finalize-blocked")).toHaveTextContent("Sales not verified");
      expect(screen.getByRole("button", { name: "Complete close" })).toBeDisabled();
      expect(api.finalizePilotDailyClose).not.toHaveBeenCalled();
    });

    it("requires explicit confirmation, and Cancel changes nothing", async () => {
      api.fetchPilotDailyClose.mockResolvedValue(response(draft()));
      renderPage();
      fireEvent.click(await screen.findByRole("button", { name: "Complete close" }));
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveTextContent("Net sales");
      expect(dialog).toHaveTextContent("only counted cash and notes can change");
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(api.updatePilotDailyClose).not.toHaveBeenCalled();
      expect(api.finalizePilotDailyClose).not.toHaveBeenCalled();
    });

    it("shows failure in the dialog, allows retry, and submits only once per attempt", async () => {
      api.fetchPilotDailyClose.mockResolvedValue(response(draft()));
      api.updatePilotDailyClose.mockResolvedValue(response(draft()));
      let release: (value: unknown) => void = () => {};
      api.finalizePilotDailyClose
        .mockRejectedValueOnce(new Error("Sales not verified: Square is unreachable."))
        .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
      renderPage();
      fireEvent.click(await screen.findByRole("button", { name: "Complete close" }));
      fireEvent.click(await screen.findByRole("button", { name: "Confirm and complete" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Square is unreachable");
      expect(screen.getByRole("dialog")).toBeVisible();
      const retry = screen.getByRole("button", { name: "Retry complete close" });
      fireEvent.click(retry);
      fireEvent.click(retry); // double click while in flight
      await waitFor(() => expect(api.finalizePilotDailyClose).toHaveBeenCalledTimes(2));
      expect(screen.getByRole("button", { name: "Completing…" })).toBeDisabled();
      release(response(session(5, TODAY, "COMPLETED")));
      expect(await screen.findByText("Completed daily close")).toBeVisible();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(api.finalizePilotDailyClose).toHaveBeenCalledTimes(2);
    });
  });

  describe("audited corrections", () => {
    const completedSnap = snapshot({ cashReconciliation: { status: "available", mode: "drawer_shift", expectedCash: 200, countedCash: 190, overShort: -10, openingFloat: 100, cashPayments: 100, cashRefunds: 0, paidIn: 0, paidOut: 0, closedCash: null } });
    const completed = () => session(9, TODAY, "COMPLETED", completedSnap, "Short by ten");
    const corrected = () => response(completed(), [], {
      corrections: [{ id: 1, sequence: 1, createdAt: `${TODAY}T12:00:00Z`, actorUserId: 1, reason: "Miscounted the float drawer", before: { countedCash: 190, notes: "Short by ten" }, after: { countedCash: 200, notes: "Short by ten" } }],
      effectiveSnapshot: { ...completedSnap, corrected: true, cashReconciliation: { ...completedSnap.cashReconciliation, countedCash: 200, overShort: 0 } },
    });

    it("hides the correction form from staff and shows nothing when never corrected", async () => {
      api.fetchPilotDailyClose.mockResolvedValue(response(completed()));
      renderPage("staff");
      await screen.findByText("Completed daily close");
      expect(screen.queryByTestId("daily-close-corrections")).not.toBeInTheDocument();
    });

    it("requires a reason and a real change before saving", async () => {
      api.fetchPilotDailyClose.mockResolvedValue(response(completed()));
      renderPage("manager");
      fireEvent.click(await screen.findByRole("button", { name: "Correct counted cash or notes" }));
      const save = screen.getByRole("button", { name: "Save correction" });
      expect(save).toBeDisabled();
      fireEvent.change(cashField(), { target: { value: "200" } });
      expect(save).toBeDisabled();
      fireEvent.change(screen.getByLabelText(/Reason for correction/), { target: { value: "short" } });
      expect(save).toBeDisabled();
      fireEvent.change(screen.getByLabelText(/Reason for correction/), { target: { value: "Miscounted the float drawer" } });
      expect(save).toBeEnabled();
      fireEvent.change(cashField(), { target: { value: "-5" } });
      expect(save).toBeDisabled();
    });

    it("retries with the same idempotency key, then refreshes and shows original vs corrected", async () => {
      api.fetchPilotDailyClose.mockResolvedValueOnce(response(completed()));
      renderPage("owner");
      fireEvent.click(await screen.findByRole("button", { name: "Correct counted cash or notes" }));
      fireEvent.change(cashField(), { target: { value: "200" } });
      fireEvent.change(screen.getByLabelText(/Reason for correction/), { target: { value: "Miscounted the float drawer" } });
      api.correctPilotDailyClose.mockRejectedValueOnce(new Error("Network error")).mockResolvedValueOnce({ ...corrected(), replayed: true });
      api.fetchPilotDailyClose.mockResolvedValue(corrected());
      fireEvent.click(screen.getByRole("button", { name: "Save correction" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Network error");
      fireEvent.click(screen.getByRole("button", { name: "Retry correction" }));
      await waitFor(() => expect(api.correctPilotDailyClose).toHaveBeenCalledTimes(2));
      const [first, second] = api.correctPilotDailyClose.mock.calls;
      expect(first[0]).toBe(9);
      expect(first[1]).toEqual({ reason: "Miscounted the float drawer", countedCash: 200, idempotencyKey: expect.any(String) });
      expect(second[1].idempotencyKey).toBe(first[1].idempotencyKey);
      const table = await screen.findByTestId("original-vs-corrected");
      expect(within(table).getByText("$190.00")).toBeVisible();
      expect(within(table).getByText("$200.00")).toBeVisible();
      expect(within(table).getByText("Balanced")).toBeVisible();
      expect(within(table).getByText("$10.00 short")).toBeVisible();
      expect(screen.getByTestId("correction-audit-trail")).toHaveTextContent("Miscounted the float drawer");
      expect(screen.getByText(/Correction saved/)).toBeVisible();
      // Authoritative state was re-fetched after success.
      expect(api.fetchPilotDailyClose).toHaveBeenLastCalledWith(7, TODAY);
    });

    it("uses a new idempotency key when the values change after a failed attempt", async () => {
      api.fetchPilotDailyClose.mockResolvedValue(response(completed()));
      renderPage("owner");
      fireEvent.click(await screen.findByRole("button", { name: "Correct counted cash or notes" }));
      fireEvent.change(cashField(), { target: { value: "200" } });
      fireEvent.change(screen.getByLabelText(/Reason for correction/), { target: { value: "Miscounted the float drawer" } });
      api.correctPilotDailyClose.mockRejectedValue(new Error("Boom"));
      fireEvent.click(screen.getByRole("button", { name: "Save correction" }));
      await screen.findByRole("alert");
      fireEvent.change(cashField(), { target: { value: "195" } });
      fireEvent.click(screen.getByRole("button", { name: "Save correction" }));
      await waitFor(() => expect(api.correctPilotDailyClose).toHaveBeenCalledTimes(2));
      const [a, b] = api.correctPilotDailyClose.mock.calls;
      expect(a[1].idempotencyKey).not.toBe(b[1].idempotencyKey);
    });

    it("does not let a slow correction for one close overwrite another close the operator opened", async () => {
      const [y, m] = TODAY.split("-");
      const other = `${y}-${m}-01`;
      const closeA = completed();
      const closeB = session(10, other, "COMPLETED", completedSnap, "Other day note");
      api.fetchPilotDailyClose.mockResolvedValueOnce(response(closeA, [closeA, closeB]));
      renderPage("owner");
      fireEvent.click(await screen.findByRole("button", { name: "Correct counted cash or notes" }));
      fireEvent.change(cashField(), { target: { value: "200" } });
      fireEvent.change(screen.getByLabelText(/Reason for correction/), { target: { value: "Miscounted the float drawer" } });
      let release: (value: unknown) => void = () => {};
      api.correctPilotDailyClose.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
      fireEvent.click(screen.getByRole("button", { name: "Save correction" }));
      await waitFor(() => expect(api.correctPilotDailyClose).toHaveBeenCalled());
      // Operator navigates to another date while the correction is in flight.
      api.fetchPilotDailyClose.mockResolvedValueOnce(response(closeB, [closeA, closeB], { businessDate: other }));
      const calendar = screen.getByTestId("daily-close-calendar");
      fireEvent.click(calendar.querySelector(`[data-date="${other}"]`) as HTMLElement);
      await waitFor(() => expect(api.fetchPilotDailyClose).toHaveBeenCalledTimes(2));
      await screen.findAllByText("Other day note");
      release(corrected());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.queryByTestId("original-vs-corrected")).not.toBeInTheDocument();
      expect(api.fetchPilotDailyClose).toHaveBeenCalledTimes(2); // no stale refresh for close A
    });
  });
});
