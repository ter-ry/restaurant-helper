import { expect, test, type Page, type Route } from "@playwright/test";

/**
 * Browser acceptance for provider-neutral Usage & Variance (#439, W2 frontend).
 * Mocked API only against the reviewed #440 contract (docs/USAGE_VARIANCE_CONTRACT.md); no Flask/PostgreSQL, no Square or Clover.
 * NOT live provider acceptance.
 */

const ORG = { id: 42, name: "Showcase Cafe", lifecycleStatus: "ACTIVE", setupStatus: "COMPLETE", subscriptionStatus: "ACTIVE", setupTemplateKey: "GENERIC_RESTAURANT", setupFeeStatus: "confirmed", isProspect: false, activeAt: "2026-01-01T00:00:00Z", setupCompletedAt: "2026-01-01T00:00:00Z" };
const LOCATIONS = [
  { id: 7, name: "Queen St Cafe", city: "Toronto", region: "ON", timezone: "America/Toronto" },
  { id: 9, name: "King St Kiosk", city: "Toronto", region: "ON", timezone: "America/Toronto" },
];
const VIEWPORTS = [{ width: 390, height: 844 }, { width: 768, height: 1024 }, { width: 1280, height: 900 }];
const json = (route: Route, payload: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(payload) });

type Mode = "ok-square" | "ok-clover" | "unconnected" | "conflict" | "forbidden" | "fail-once" | "undeployed";
type World = { modes: Record<number, Mode>; role: string; modules: string[]; calls: { locationId: number; startDate: string; endDate: string }[]; legacyCalls: number; failing: boolean; delayLocation?: number; mutations: string[]; extraRow?: boolean; extraRowName?: string };

const mode0 = (modes: Record<number, Mode>) => Object.values(modes).includes("fail-once");
const newWorld = (modes: Record<number, Mode>, extra: Partial<World> = {}): World => ({ modes, role: "owner", modules: ["INVENTORY", "MENU_COSTING", "SQUARE_INTEGRATION"], calls: [], legacyCalls: 0, failing: mode0(modes), mutations: [], ...extra });

function reportFor(mode: Mode, locationId: number, startDate: string, endDate: string) {
  const base = { locationId, activeProviders: [] as string[], provider: null as string | null, status: "ok", reason: null as string | null, period: { startDate, endDate, timezone: "America/Toronto" }, coverage: { state: "unavailable" }, freshness: null, rows: [] as unknown[], totalsByUnit: [] as unknown[], mixedUnits: false };
  if (mode === "unconnected") return { ...base, status: "unconnected", reason: "no_active_provider" };
  if (mode === "conflict") return { ...base, status: "conflict", reason: "multiple_active_providers", activeProviders: ["square", "clover"] };
  const provider = mode === "ok-clover" ? "clover" : "square";
  return {
    ...base, provider, activeProviders: [provider],
    coverage: { state: "partial", soldUnits: "40.0000", calculableSoldUnits: "30.0000", excludedUnits: "10.0000", exceptions: [] },
    freshness: { lastSyncAt: "2026-12-16T10:00:00Z", syncStatus: "ok", source: provider },
    rows: [
      { inventoryItemId: 1, name: "Ground beef", unit: "kg", theoreticalUsage: "8.0000", actualUsage: "8.5000", variance: "0.5000", variancePercent: "6.2500", varianceUnavailableReason: null, countBasis: { openingCountCompletedAt: "2026-12-09T05:00:00Z", closingCountCompletedAt: "2026-12-16T04:00:00Z" }, warnings: [] },
      { inventoryItemId: 2, name: "Whole milk", unit: "L", theoreticalUsage: "20.0000", actualUsage: "31.0000", variance: null, variancePercent: null, varianceUnavailableReason: "count_interval_differs_from_window", countBasis: { openingCountCompletedAt: "2026-12-01T05:00:00Z", closingCountCompletedAt: "2026-12-16T04:00:00Z" }, warnings: [] },
    ],
    totalsByUnit: [{ unit: "kg", theoreticalUsage: "8.0000", actualUsage: "8.5000", variance: "0.5000" }, { unit: "L", theoreticalUsage: "20.0000", actualUsage: "31.0000", variance: null }],
    mixedUnits: true,
  };
}

async function install(page: Page, world: World) {
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const { pathname } = url;
    const method = request.method();
    if (method !== "GET") world.mutations.push(`${method} ${pathname}`);
    const bundle = { organization: ORG, restaurantLocations: LOCATIONS, currentLocation: LOCATIONS[0], membershipRole: world.role, enabledModuleKeys: world.modules };
    if (pathname === "/api/auth/me") return json(route, { user: { id: 1, email: "owner@example.com", isActive: true, createdAt: null, updatedAt: null }, platformRole: null, membershipRole: world.role, currentOrganizationId: ORG.id, currentLocationId: 7, csrfToken: "csrf-token", enabledModuleKeys: world.modules, organizations: [{ organization: ORG, membershipRole: world.role, selected: true }] });
    if (pathname === "/api/auth/csrf") return json(route, { csrfToken: "csrf-token" });
    if (pathname.startsWith("/api/organizations")) return json(route, { organizations: [{ organization: ORG, membershipRole: world.role, selected: true }], currentOrganizationId: ORG.id, currentMembershipId: 1, currentLocationId: 7, currentOrganization: bundle, ...bundle });
    if (pathname === "/api/pilot/usage-variance") {
      const locationId = Number(url.searchParams.get("locationId"));
      const startDate = url.searchParams.get("startDate") ?? "";
      const endDate = url.searchParams.get("endDate") ?? "";
      world.calls.push({ locationId, startDate, endDate });
      const mode = world.modes[locationId];
      if (world.delayLocation === locationId) await new Promise((r) => setTimeout(r, 700));
      if (mode === "undeployed") return json(route, { error: "Not found" }, 404);
      if (mode === "forbidden") return json(route, { error: "You do not have permission." }, 403);
      if (mode === "fail-once" && world.failing) return json(route, { error: "Usage service is temporarily down." }, 503);
      const report = reportFor(mode === "fail-once" ? "ok-square" : mode, locationId, startDate, endDate);
      if (world.extraRow) (report.rows as unknown[]).push({ inventoryItemId: 3, name: world.extraRowName ?? "Lettuce", unit: "head", theoreticalUsage: "1.2000", actualUsage: null, variance: null, variancePercent: null, varianceUnavailableReason: "needs_two_completed_counts", countBasis: null, warnings: [] });
      return json(route, report);
    }
    if (pathname === "/api/integrations/square/usage") { world.legacyCalls += 1; return json(route, { error: "legacy usage not mocked" }, 500); }
    return json(route, { error: `Unmocked ${method} ${pathname}` }, 404);
  });
}

async function expectNoOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
}

for (const viewport of VIEWPORTS) {
  test.describe(`Usage & Variance at ${viewport.width}px`, () => {
    test.use({ viewport });
    const open = (page: Page) => page.goto("/app/inventory?view=usage", { waitUntil: "domcontentloaded" });

    test("Square location: partial coverage, unavailable variance with reason, per-unit totals, read-only", async ({ page }) => {
      const world = newWorld({ 7: "ok-square", 9: "ok-clover" });
      await install(page, world);
      await open(page);
      await expect(page.getByTestId("usage-provider")).toHaveText("Square");
      await expect(page.getByText(/30 of 40 sold units are included; 10 excluded/)).toBeVisible();
      await expect(page.getByTestId("usage-row-1")).toContainText("+0.5 kg");
      await expect(page.getByTestId("usage-row-2")).toContainText("Unavailable");
      await expect(page.getByTestId("usage-row-2")).toContainText(/cover a different span/i);
      await expect(page.getByTestId("usage-total-kg")).toBeVisible();
      await expect(page.getByTestId("usage-total-L")).toBeVisible();
      // Dev StrictMode may double-run the mount effect; every request must still be for the selected location and period.
      expect(world.calls.length).toBeGreaterThan(0);
      expect(new Set(world.calls.map((c) => `${c.locationId}|${c.startDate}|${c.endDate}`)).size).toBe(1);
      expect(world.calls[0].locationId).toBe(7);
      expect(world.calls[0].startDate <= world.calls[0].endDate).toBe(true);
      expect(world.mutations).toEqual([]);
      await expectNoOverflow(page);
    });

    test("switching to a Clover location re-requests with that location and shows Clover", async ({ page }) => {
      const world = newWorld({ 7: "ok-square", 9: "ok-clover" });
      await install(page, world);
      await open(page);
      await expect(page.getByTestId("usage-provider")).toHaveText("Square");
      await page.locator(".pilot-usage-layout").getByLabel("Location").selectOption("9");
      await expect(page.getByTestId("usage-provider")).toHaveText("Clover");
      expect([...new Set(world.calls.map((c) => c.locationId))]).toEqual([7, 9]);
      await expectNoOverflow(page);
    });

    test("a slow response for the previous location never overwrites the selected location", async ({ page }) => {
      const world = newWorld({ 7: "ok-square", 9: "ok-clover" }, { delayLocation: 7 });
      await install(page, world);
      await open(page);
      await page.locator(".pilot-usage-layout").getByLabel("Location").selectOption("9");
      await expect(page.getByTestId("usage-provider")).toHaveText("Clover");
      await page.waitForTimeout(1000);
      await expect(page.getByTestId("usage-provider")).toHaveText("Clover");
    });

    test("unconnected and conflict locations show guidance and no figures", async ({ page }) => {
      const world = newWorld({ 7: "unconnected", 9: "conflict" });
      await install(page, world);
      await open(page);
      await expect(page.getByText("No POS is connected for this location")).toBeVisible();
      await expect(page.getByRole("link", { name: /Open POS setup/ })).toHaveAttribute("href", "/app/pos");
      await page.locator(".pilot-usage-layout").getByLabel("Location").selectOption("9");
      await expect(page.getByText("More than one POS provider is connected to this location")).toBeVisible();
      await expect(page.getByTestId("usage-provider")).toHaveCount(0);
      await expect(page.getByText("Items", { exact: true })).toHaveCount(0);
      await expectNoOverflow(page);
    });

    test("Daily Close alert deep link opens the alerted location and period", async ({ page }) => {
      const world = newWorld({ 7: "ok-square", 9: "ok-clover" });
      await install(page, world);
      await page.goto("/app/inventory?view=usage&locationId=9&startAt=2026-12-04T05:00:00Z&endAt=2026-12-05T05:00:00Z", { waitUntil: "domcontentloaded" });
      await expect(page.getByTestId("usage-provider")).toHaveText("Clover");
      expect(world.calls.every((c) => c.locationId === 9 && c.startDate === "2026-12-04" && c.endDate === "2026-12-04")).toBe(true);
    });

    test("failure shows Retry that recovers", async ({ page }) => {
      const world = newWorld({ 7: "fail-once" });
      await install(page, world);
      await open(page);
      await expect(page.getByText("Usage service is temporarily down.")).toBeVisible();
      world.failing = false;
      await page.getByRole("button", { name: "Retry" }).click();
      await expect(page.getByTestId("usage-provider")).toHaveText("Square");
      await expect(page.getByText("Usage service is temporarily down.")).toHaveCount(0);
    });

    test("role without access sees an explanation and no Retry", async ({ page }) => {
      const world = newWorld({ 7: "forbidden" }, { role: "staff" });
      await install(page, world);
      await open(page);
      await expect(page.getByText("Usage & Variance is for owners and managers")).toBeVisible();
      await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0);
    });

    test("backend without the new route falls back to the legacy Square report (release ordering)", async ({ page }) => {
      const world = newWorld({ 7: "undeployed" });
      await install(page, world);
      await open(page);
      await expect.poll(() => world.legacyCalls).toBeGreaterThan(0);
      await expect(page.getByTestId("usage-provider")).toHaveCount(0);
    });
  });
}

// Viewport-first desktop standard (#431, owner Showcase feedback 2026-12-23): a typical three-item report needs no scrolling.
for (const viewport of [{ width: 1280, height: 720 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }]) {
  test.describe(`Usage & Variance compact report at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test("filters, coverage, totals and every item fit without scrolling", async ({ page }) => {
      await install(page, newWorld({ 7: "ok-square", 9: "ok-clover" }, { extraRow: true }));
      await page.goto("/app/inventory?view=usage", { waitUntil: "domcontentloaded" });
      for (const id of [1, 2, 3]) await expect(page.getByTestId(`usage-row-${id}`)).toBeInViewport({ ratio: 1 });
      await expect(page.locator(".pilot-usage-layout").getByLabel("Location")).toBeInViewport({ ratio: 1 });
      await expect(page.getByText(/30 of 40 sold units are included/)).toBeInViewport({ ratio: 1 });
      await expect(page.getByTestId("usage-total-kg")).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole("heading", { level: 1, name: "Usage & Variance" })).toHaveCount(1);
      const scroll = await page.evaluate(() => {
        const main = document.querySelector(".pilot-main")!;
        return { page: document.documentElement.scrollHeight - window.innerHeight, main: main.scrollHeight - main.clientHeight };
      });
      expect(scroll.page).toBeLessThanOrEqual(0);
      expect(scroll.main, "workspace scroll overflow in px").toBeLessThanOrEqual(0);
      await expectNoOverflow(page);
    });
  });
}

test("1024px shows the column layout without horizontal overflow", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await install(page, newWorld({ 7: "ok-square" }, { extraRow: true }));
  await page.goto("/app/inventory?view=usage", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("usage-row-3")).toContainText("Unavailable");
  await expectNoOverflow(page);
});

test("a long unbroken item name wraps inside its column", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  const world = newWorld({ 7: "ok-square" }, { extraRow: true, extraRowName: "Organic_Mozzarella_Shredded_2kg" });
  await install(page, world);
  await page.goto("/app/inventory?view=usage", { waitUntil: "domcontentloaded" });
  const row = page.getByTestId("usage-row-3");
  const name = (await row.getByRole("heading").boundingBox())!;
  const figure = (await row.locator("dl > div").first().boundingBox())!;
  expect(name.x + name.width).toBeLessThanOrEqual(figure.x);
});
