import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PilotWorkspaceLayout } from "../../src/pilot/PilotWorkspaceLayout";

const mockSession = vi.hoisted(() => ({
  organization: { id: 42, name: "Pilot Cafe" },
  organizations: [{ organization: { id: 42, name: "Pilot Cafe" }, membershipRole: "owner" }],
  currentLocation: { id: 7, name: "Line Kitchen" },
  locations: [{ id: 7, name: "Line Kitchen" }],
  enabledModuleKeys: ["MENU_COSTING", "SQUARE_INTEGRATION", "DAILY_CLOSE"],
  membershipRole: "owner" as string | null,
  user: { email: "pilot@example.com" },
  error: null,
  signOut: vi.fn(),
  switchLocation: vi.fn(),
  switchOrganization: vi.fn(),
  refreshSession: vi.fn(),
}));
const mockAttention = vi.hoisted(() => ({ fetchPilotAttention: vi.fn() }));

vi.mock("../../src/pilot/PilotSessionProvider", () => ({
  usePilotSession: () => mockSession,
}));

vi.mock("../../src/pilot/pilotApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/pilot/pilotApi")>()),
  fetchPilotAttention: mockAttention.fetchPilotAttention,
}));

function RouteChanger() {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate("/app/inventory")}>Go inventory</button>;
}

function renderLayout(initialPath = "/app/dashboard") {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/app" element={<PilotWorkspaceLayout />}>
          <Route path="dashboard" element={<><div>Dashboard outlet</div><RouteChanger /></>} />
          <Route path="*" element={<div>Workspace outlet</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe("PilotWorkspaceLayout", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mockSession.membershipRole = "owner";
    mockSession.enabledModuleKeys = ["MENU_COSTING", "SQUARE_INTEGRATION", "DAILY_CLOSE"];
    mockAttention.fetchPilotAttention.mockReset();
    mockAttention.fetchPilotAttention.mockResolvedValue({ reorder: { count: 1 } });
    mockSession.signOut.mockReset();
    mockSession.switchLocation.mockReset();
    mockSession.switchOrganization.mockReset();
    mockSession.refreshSession.mockReset();
  });

  it("keeps POS in the navigation for a Clover-only owner (no Square module) and for Square-only staff, hides it for non-owners without Square", () => {
    mockSession.enabledModuleKeys = ["DAILY_CLOSE"];
    const view = renderLayout();
    expect(screen.getAllByRole("link", { name: "POS" })[0]).toHaveAttribute("href", "/app/pos");
    view.unmount();

    mockSession.membershipRole = "manager";
    const staffNoSquare = renderLayout();
    expect(screen.queryByRole("link", { name: "POS" })).not.toBeInTheDocument();
    staffNoSquare.unmount();

    mockSession.enabledModuleKeys = ["DAILY_CLOSE", "SQUARE_INTEGRATION"];
    renderLayout();
    expect(screen.getAllByRole("link", { name: "POS" })[0]).toHaveAttribute("href", "/app/pos");
  });

  it("shows the POS and Daily Close routes in the pilot shell navigation", () => {
    renderLayout();

    expect(screen.getByRole("link", { name: "POS" })).toHaveAttribute("href", "/app/pos");
    expect(screen.getByRole("link", { name: "Daily Close" })).toHaveAttribute("href", "/app/daily-close");
    expect(screen.getByText("Dashboard outlet")).toBeVisible();
  });

  it("keeps secondary workflows inside their parent workspaces", () => {
    renderLayout();
    expect(screen.queryByRole("link", { name: "Stock Counts" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Reorder Plan" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Usage / Variance" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Inventory" })).toHaveAttribute("href", "/app/inventory");
  });

  it("organizes workspace navigation into the operational groups", () => {
    renderLayout();

    expect(screen.getByText("Overview")).toBeVisible();
    expect(screen.getByText("Operations")).toBeVisible();
    expect(screen.getByText("Menu & Cost")).toBeVisible();
    expect(screen.getByText("Sales & Close")).toBeVisible();
  });

  it("defaults to dark theme and persists an accessible light-theme toggle", () => {
    renderLayout();

    const toggle = screen.getByRole("button", { name: "Switch to light theme" });
    expect(document.documentElement.dataset.flowtallyTheme).toBe("dark");
    fireEvent.click(toggle);

    expect(document.documentElement.dataset.flowtallyTheme).toBe("light");
    expect(window.localStorage.getItem("flowtally:pilot-theme")).toBe("light");
    expect(screen.getByRole("button", { name: "Switch to dark theme" })).toBeVisible();
  });

  it("shows an actionable reorder badge and omits it when pressure is clear", async () => {
    const firstRender = renderLayout("/app/inventory");

    const badge = await screen.findByLabelText("1 needs attention");
    expect(badge).toBeVisible();
    expect(badge).toHaveClass("pilot-reorder-badge");

    mockAttention.fetchPilotAttention.mockResolvedValueOnce({ reorder: { count: 0 } });
    firstRender.unmount();
    renderLayout("/app/inventory");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByLabelText("1 needs attention")).not.toBeInTheDocument();
  });

  it("does not duplicate the dashboard snapshot request", async () => {
    renderLayout();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockAttention.fetchPilotAttention).toHaveBeenCalledTimes(1);
  });

  it("does not refetch attention when navigating between workspace routes", async () => {
    renderLayout();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fireEvent.click(screen.getByRole("button", { name: "Go inventory" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockAttention.fetchPilotAttention).toHaveBeenCalledTimes(1);
  });

  it("shows Reports for owners, pointing at the authenticated Reports workspace", () => {
    renderLayout();
    expect(screen.getByRole("link", { name: "Reports" })).toHaveAttribute("href", "/app/reports");
    expect(screen.getByText("Sales & Close")).toBeVisible();
  });

  it.each(["manager", "staff", null])("hides Reports for role %s", (role) => {
    mockSession.membershipRole = role;
    renderLayout();
    expect(screen.queryByRole("link", { name: "Reports" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Purchases" })).toBeVisible();
  });

  it("includes Reports in the mobile navigation drawer for owners only", () => {
    const view = renderLayout();
    fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
    expect(screen.getAllByRole("link", { name: "Reports" }).length).toBeGreaterThan(0);
    view.unmount();
    mockSession.membershipRole = "manager";
    renderLayout();
    fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
    expect(screen.queryByRole("link", { name: "Reports" })).not.toBeInTheDocument();
  });
});
