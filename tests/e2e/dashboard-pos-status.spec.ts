import { expect, test, type Page, type Route } from "@playwright/test";

/**
 * Browser acceptance (#351) for the Dashboard's POS tile: it names the provider the server reports for the
 * current location and never claims "Ready" for a Clover, unconnected or unknown location. Also covers the
 * Today card: a day with no recorded sales is not shown as $0. Mocked API only.
 */

const ORG = { id: 42, name: "Showcase Cafe", lifecycleStatus: "ACTIVE", setupStatus: "COMPLETE", subscriptionStatus: "ACTIVE", setupTemplateKey: "GENERIC_RESTAURANT", setupFeeStatus: "confirmed", isProspect: false, activeAt: "2026-01-01T00:00:00Z", setupCompletedAt: "2026-01-01T00:00:00Z" };
const LOCATION = { id: 7, name: "Queen St Cafe", city: "Toronto", region: "ON", timezone: "America/Toronto" };
const MODULES = ["PURCHASES", "INVENTORY", "SQUARE_INTEGRATION", "DAILY_CLOSE"];
const json = (route: Route, payload: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(payload) });

type World = { provider: "square" | "clover" | "unconnected" | "conflict"; syncErrorCount: number; failLocationStatus: boolean; insights?: unknown };

async function install(page: Page, world: World) {
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/auth/me") {
      return json(route, { user: { id: 1, email: "owner@example.com", isActive: true, createdAt: null, updatedAt: null }, platformRole: null, membershipRole: "owner", currentOrganizationId: ORG.id, currentLocationId: LOCATION.id, csrfToken: "csrf-token", enabledModuleKeys: MODULES, organizations: [{ organization: ORG, membershipRole: "owner", selected: true }] });
    }
    if (pathname === "/api/auth/csrf") return json(route, { csrfToken: "csrf-token" });
    if (pathname.startsWith("/api/organizations")) {
      const bundle = { organization: ORG, restaurantLocations: [LOCATION], currentLocation: LOCATION, membershipRole: "owner", enabledModuleKeys: MODULES };
      return json(route, { organizations: [{ organization: ORG, membershipRole: "owner", selected: true }], currentOrganizationId: ORG.id, currentMembershipId: 1, currentLocationId: LOCATION.id, currentOrganization: bundle, ...bundle });
    }
    if (pathname === "/api/pilot/dashboard") {
      return json(route, {
        summary: { inventoryValue: 9000, inventoryItemCount: 45 },
        recentInvoices: [], recentMovements: [], recentPriceChanges: [],
        pendingDraftInvoices: [], pendingDraftCountSessions: [], pendingDraftDailyCloseSessions: [], pendingDraftReorderPlans: [],
        supplierSpend: [], reorderSuggestions: [],
        workflow: { inventory: "Updated", reorder: "Done", close: "Open", purchase: "Done" },
        operationalAttention: { reorder: { count: 0, severity: "none" }, square: { syncErrorCount: world.syncErrorCount, unmappedVariationCount: 0, severity: "none" }, dailyClose: { count: 0, severity: "none" } },
        insights: world.insights,
      });
    }
    if (pathname === "/api/pilot/pos/location-status") {
      if (world.failLocationStatus) return json(route, { error: "POS status is unavailable." }, 503);
      const activeProviders = world.provider === "conflict" ? ["square", "clover"] : world.provider === "unconnected" ? [] : [world.provider];
      return json(route, { locationId: LOCATION.id, activeProviders, status: world.provider, canManage: true });
    }
    return json(route, { error: "not mocked" }, 503);
  });
}

const tile = (page: Page) => page.locator(".pilot-dashboard-operations a[href='/app/pos']");

const CASES: Array<[string, Partial<World>, string]> = [
  ["a Square location", { provider: "square" }, "Square"],
  ["a Square location with a sync error", { provider: "square", syncErrorCount: 1 }, "Needs review"],
  ["a Clover location", { provider: "clover" }, "Clover"],
  ["a location with no POS", { provider: "unconnected" }, "Not connected"],
  ["a location with two providers", { provider: "conflict" }, "Needs review"],
  ["an unreadable POS status", { failLocationStatus: true }, "Unavailable"],
];

for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 1024 }, { width: 1280, height: 900 }]) {
  test.describe(`dashboard POS tile at ${viewport.width}px`, () => {
    test.use({ viewport });
    for (const [name, overrides, expected] of CASES) {
      test(`shows "${expected}" for ${name}`, async ({ page }) => {
        await install(page, { provider: "square", syncErrorCount: 0, failLocationStatus: false, ...overrides });
        await page.goto("/app/dashboard", { waitUntil: "domcontentloaded" });
        await expect(tile(page)).toContainText("POS");
        await expect(tile(page).getByText(expected, { exact: true })).toBeVisible();
        await expect(tile(page)).not.toContainText("Ready");
        expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      });
    }

    test("does not show $0 or 0% for a day with no recorded sales", async ({ page }) => {
      const insights = { today: { totalCollected: 0, orderCount: 0 }, estimatedFoodCost: { estimatedFoodCostPercent: null, costCoveragePercent: 0, totalMappedMenuSalesAmount: 0 } };
      await install(page, { provider: "square", syncErrorCount: 0, failLocationStatus: false, insights });
      await page.goto("/app/dashboard", { waitUntil: "domcontentloaded" });
      const today = page.locator(".pilot-dashboard-today");
      await expect(today).toContainText("No sales recorded for today yet. This is not a confirmed $0.");
      await expect(today).not.toContainText("$0.00");
      await expect(today).not.toContainText("0%");
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    });
  });
}
