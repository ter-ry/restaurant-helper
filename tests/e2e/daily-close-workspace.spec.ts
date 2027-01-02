import { expect, test, type Page, type Route } from "@playwright/test";

/**
 * Viewport-first desktop workspace for Daily Close (#431, Dec 21 live acceptance): the page itself does not
 * scroll at common desktop sizes, long content scrolls inside its own panel, and the actions for the selected
 * close sit beside its date and status. Mocked API; no live data.
 */

const ORG = { id: 42, name: "Showcase Cafe", lifecycleStatus: "ACTIVE", setupStatus: "COMPLETE", subscriptionStatus: "ACTIVE", setupTemplateKey: "GENERIC_RESTAURANT", setupFeeStatus: "confirmed", isProspect: false, activeAt: "2026-01-01T00:00:00Z", setupCompletedAt: "2026-01-01T00:00:00Z" };
const LOCATION = { id: 7, name: "Queen St Cafe", city: "Toronto", region: "ON", timezone: "America/Toronto" };
const DATE = "2026-08-15";
const DESKTOPS = [
  { width: 1280, height: 720 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
];
const STATES = ["loading", "no close", "draft", "completed"] as const;
type State = (typeof STATES)[number];

const json = (route: Route, payload: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(payload) });

async function installWorld(page: Page, state: State) {
  const cash = { status: "available", mode: "drawer_shift", expectedCash: 250, openingFloat: 100, cashPayments: 150, cashRefunds: 0, paidIn: 0, paidOut: 0, closedCash: 244, countedCash: state === "completed" ? 240 : null, overShort: state === "completed" ? -10 : null, openShiftCount: 0, unreconciledShiftCount: 0 };
  const snapshot = {
    healthStatus: "Ready", inventoryValue: 1200, readyToFinalize: true,
    sales: { netSales: 1840.5, orders: 96, refunds: 12.25, cancelledOrders: 2 },
    usage: { period: null, coverage: {}, totals: { theoreticalUsage: 0, actualUsage: null, discrepancy: null, discrepancyPercent: null }, contributingMenuItems: [], unmappedVariations: [], ingredientUsage: [] },
    variance: { quantity: null, percent: null, value: null },
    cashReconciliation: cash,
    attentionItems: Array.from({ length: 8 }, (_, index) => ({ type: "legacy", title: `Attention item ${index + 1}`, severity: "warning", detail: "Check this before completing the close." })),
    square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
  };
  const completed = state === "completed";
  const session = state === "no close" ? null : { id: 5, organizationId: 42, locationId: 7, businessDate: DATE, status: completed ? "COMPLETED" : "DRAFT", summarySnapshot: {}, usageSnapshot: {}, exceptionsSnapshot: [], notes: "Long note about the day. ".repeat(20), completedAt: completed ? "2026-08-16T03:00:00Z" : null, completedByUserId: null, createdByUserId: 1, createdAt: null, updatedAt: null, currentSnapshot: snapshot };
  const history = Array.from({ length: 12 }, (_, index) => ({ ...(session ?? { locationId: 7, organizationId: 42, completedAt: "2026-08-02T03:00:00Z", currentSnapshot: snapshot }), id: 100 + index, businessDate: `2026-08-${String(14 - index).padStart(2, "0")}`, status: "COMPLETED", notes: "Closed without issues." }));
  const patches: unknown[] = [];

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const membership = { organization: ORG, membershipRole: "owner", selected: true };
    if (pathname === "/api/auth/me") {
      return json(route, { user: { id: 1, email: "owner@example.com", isActive: true, createdAt: null, updatedAt: null }, platformRole: null, membershipRole: "owner", currentOrganizationId: ORG.id, currentLocationId: 7, csrfToken: "csrf-token", enabledModuleKeys: ["DAILY_CLOSE"], organizations: [membership] });
    }
    if (pathname === "/api/auth/csrf") return json(route, { csrfToken: "csrf-token" });
    if (pathname.startsWith("/api/organizations")) {
      const bundle = { organization: ORG, restaurantLocations: [LOCATION], currentLocation: LOCATION, membershipRole: "owner", enabledModuleKeys: ["DAILY_CLOSE"] };
      return json(route, { organizations: [membership], currentOrganizationId: ORG.id, currentMembershipId: 1, currentLocationId: 7, currentOrganization: bundle, ...bundle });
    }
    const payload = { session, snapshot, usage: snapshot.usage, exceptions: [], businessDate: DATE, location: LOCATION, history, square: null };
    if (pathname === "/api/pilot/daily-close" && request.method() === "GET") {
      if (state === "loading") return; // never answered
      return json(route, payload);
    }
    if (pathname === "/api/pilot/daily-close/5" && request.method() === "PATCH") {
      patches.push(JSON.parse(request.postData() ?? "{}"));
      return json(route, payload);
    }
    return json(route, { error: `Unmocked ${pathname}` }, 404);
  });
  return { patches };
}

/** Neither the document nor the app's main area scrolls. */
async function expectNoPageScroll(page: Page) {
  const extra = await page.evaluate(() => {
    const main = document.querySelector("main")!;
    const root = document.documentElement;
    return [root.scrollHeight - root.clientHeight, main.scrollHeight - main.clientHeight, main.scrollWidth - main.clientWidth];
  });
  expect(extra).toEqual([0, 0, 0]);
}

async function open(page: Page, state: State) {
  await page.clock.setFixedTime(new Date("2026-08-31T16:00:00Z"));
  const world = await installWorld(page, state);
  await page.goto(`/app/daily-close?locationId=7&businessDate=${DATE}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("daily-close-toolbar")).toBeVisible();
  if (state === "loading") await expect(page.getByText("Loading daily close…")).toBeVisible();
  else await expect(page.getByTestId("daily-close-history-list").getByRole("listitem")).toHaveCount(6);
  return world;
}

for (const viewport of DESKTOPS) {
  test.describe(`Daily Close workspace at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    for (const state of STATES) {
      test(`the page does not scroll: ${state}`, async ({ page }) => {
        await open(page, state);
        await expect(page.getByTestId("daily-close-calendar").getByRole("button", { name: "Previous month" })).toBeInViewport({ ratio: 1 });
        if (state !== "loading") {
          await expect(page.getByTestId("daily-close-calendar").getByRole("button", { name: /\b31, 2026:/ })).toBeInViewport({ ratio: 1 });
        }
        await expectNoPageScroll(page);
      });
    }

    test("a draft offers Complete and Save beside the date, and long details scroll inside their panel", async ({ page }) => {
      const world = await open(page, "draft");
      const toolbar = page.getByTestId("daily-close-toolbar");
      await expect(toolbar.getByRole("button", { name: "Complete close" })).toBeInViewport({ ratio: 1 });
      await expect(toolbar.getByRole("button", { name: "Save notes" })).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole("button", { name: "Save notes" })).toHaveCount(1);
      await expect(page.getByRole("button", { name: "Download close CSV" })).toHaveCount(0);

      const panel = page.getByRole("region", { name: "Close details" });
      const notes = panel.getByPlaceholder(/Add context/);
      await expect(notes).not.toBeInViewport();
      await notes.fill("Ice delivery paid from the drawer.");
      await expect(notes).toBeInViewport();
      await expectNoPageScroll(page);
      await toolbar.getByRole("button", { name: "Save notes" }).click();
      await expect.poll(() => world.patches).toEqual([{ notes: "Ice delivery paid from the drawer.", reconciliation: { countedCash: null } }]);

      // The panel is reachable and scrollable from the keyboard.
      await panel.evaluate((element) => { element.scrollTop = 0; });
      await panel.focus();
      await page.keyboard.press("PageDown");
      await expect.poll(() => panel.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    });

    test("a completed close shows Download and Correct without scrolling, and no disabled Save", async ({ page }) => {
      await open(page, "completed");
      await expect(page.getByTestId("daily-close-toolbar").getByRole("button", { name: "Download close CSV" })).toBeInViewport({ ratio: 1 });
      const correct = page.getByRole("button", { name: "Correct counted cash or notes" });
      await expect(correct).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole("button", { name: "Save notes" })).toHaveCount(0);

      await correct.click();
      await page.getByLabel(/Reason for correction/).fill("Float drawer was miscounted");
      await expect(page.getByRole("button", { name: "Save correction" })).toBeVisible();
      await expectNoPageScroll(page);
    });

    test("history scrolls inside the side panel", async ({ page }) => {
      await open(page, "completed");
      const last = page.getByTestId("daily-close-history-list").getByRole("listitem").last();
      await last.scrollIntoViewIfNeeded();
      await expect(last).toBeInViewport();
      await expectNoPageScroll(page);
    });
  });
}

// Below the desktop breakpoint the page keeps its natural scroll, with one Save button next to the notes.
for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 1024 }]) {
  test(`at ${viewport.width}px the page scrolls normally and Save sits with the notes`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await open(page, "draft");
    await expect(page.getByRole("button", { name: "Save notes" })).toHaveCount(1);
    await expect(page.getByTestId("daily-close-panel").getByRole("button", { name: "Save notes" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Close details" })).toHaveCount(0);
    expect(await page.getByTestId("daily-close-panel").evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

    // Widening the window moves Save to the toolbar.
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.getByTestId("daily-close-toolbar").getByRole("button", { name: "Save notes" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save notes" })).toHaveCount(1);
  });
}
