import { expect, test, type Page, type Route } from "@playwright/test";

/**
 * A completed close's CSV must agree with what the page shows (#432): sales recorded unavailable are never written
 * as figures, a verified zero stays 0.00. The API is mocked and the frozen snapshot is what the page also renders.
 */

const ORG = { id: 42, name: "Showcase Cafe", lifecycleStatus: "ACTIVE", setupStatus: "COMPLETE", subscriptionStatus: "ACTIVE", setupTemplateKey: "GENERIC_RESTAURANT", setupFeeStatus: "confirmed", isProspect: false, activeAt: "2026-01-01T00:00:00Z", setupCompletedAt: "2026-01-01T00:00:00Z" };
const LOCATION = { id: 7, name: "Queen St Cafe", city: "Toronto", region: "ON", timezone: "America/Toronto" };
const MODULES = ["PURCHASES", "INVENTORY", "REORDER_PLANS", "DAILY_CLOSE"];
const REASON = "Orders for this business date have not been imported from Square yet, so sales cannot be confirmed.";
const UNAVAILABLE = { grossSales: 180, discounts: 2.7, tax: 0, tips: 4.5, refunds: 0, netSales: 181.8, orders: 8, cancelledOrders: 0, salesStatus: "unavailable", salesUnavailableReason: REASON };
const VERIFIED_ZERO = { grossSales: 0, discounts: 0, tax: 0, tips: 0, refunds: 0, netSales: 0, orders: 0, cancelledOrders: 0, salesStatus: "available", salesUnavailableReason: null };

const json = (route: Route, payload: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(payload) });

async function open(page: Page, sales: Record<string, unknown>) {
  const snapshot = {
    healthStatus: "Ready", inventoryValue: 1200, readyToFinalize: true, sales,
    usage: { period: null, coverage: {}, totals: { theoreticalUsage: 0, actualUsage: null, discrepancy: null, discrepancyPercent: null }, contributingMenuItems: [], unmappedVariations: [], ingredientUsage: [] },
    variance: { quantity: null, percent: null, value: null },
    cashReconciliation: { status: "unavailable", mode: "payments", expectedCash: null, overShort: null, expectedCashTakings: 181.8 },
    attentionItems: [], square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
  };
  const session = {
    id: 5, organizationId: 42, locationId: 7, businessDate: "2026-11-15", status: "COMPLETED", summarySnapshot: snapshot, usageSnapshot: {}, exceptionsSnapshot: [],
    notes: "", completedAt: "2026-11-16T03:00:00Z", completedByUserId: 1, createdByUserId: 1, createdAt: null, updatedAt: null, currentSnapshot: snapshot,
  };
  await page.route("**/api/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/auth/me") {
      return json(route, { user: { id: 1, email: "owner@example.com", isActive: true, createdAt: null, updatedAt: null }, platformRole: null, membershipRole: "owner", currentOrganizationId: 42, currentLocationId: 7, csrfToken: "t", enabledModuleKeys: MODULES, organizations: [{ organization: ORG, membershipRole: "owner", selected: true }] });
    }
    if (pathname.startsWith("/api/organizations")) {
      const bundle = { organization: ORG, restaurantLocations: [LOCATION], currentLocation: LOCATION, membershipRole: "owner", enabledModuleKeys: MODULES };
      return json(route, { organizations: [{ organization: ORG, membershipRole: "owner", selected: true }], currentOrganizationId: 42, currentMembershipId: 1, currentLocationId: 7, currentOrganization: bundle, ...bundle });
    }
    if (pathname === "/api/pilot/daily-close") return json(route, { session, snapshot, usage: snapshot.usage, exceptions: [], businessDate: "2026-11-15", location: LOCATION, history: [session], square: null });
    return json(route, {});
  });
  // Keep the Blob the page hands to the browser, so the file content can be read in the test.
  await page.addInitScript(() => {
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => {
      (window as unknown as { exportedBlob: Blob }).exportedBlob = blob as Blob;
      return create(blob);
    };
  });
  await page.goto("/app/daily-close");
  await expect(page.getByRole("button", { name: "Download close CSV" })).toBeVisible();
}

async function downloadRow(page: Page) {
  await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download close CSV" }).click()]);
  const text = await page.evaluate(() => (window as unknown as { exportedBlob: Blob }).exportedBlob.text());
  const [header, line] = text.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  // Only the sales reason can contain commas here, and it is quoted.
  const cells = line.match(/("(?:[^"]|"")*"|[^,]*)(,|$)/g)!.map((cell) => cell.replace(/,$/, "").replace(/^"|"$/g, ""));
  return Object.fromEntries(header.split(",").map((key, index) => [key, cells[index] ?? ""]));
}

for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 1024 }, { width: 1280, height: 900 }]) {
  test.describe(`${viewport.width}px`, () => {
    test.use({ viewport });

    test("sales shown as unavailable are exported with the same reason and no figures", async ({ page }) => {
      await open(page, UNAVAILABLE);
      await expect(page.getByTestId("square-sales-unavailable-reason")).toHaveText(REASON);
      expect(await downloadRow(page)).toMatchObject({ salesStatus: "unavailable", salesStatusReason: REASON, grossSales: "", discounts: "", tax: "", tips: "", refunds: "", netSales: "", orders: "", cancelledOrders: "" });
    });

    test("a verified zero-sales day is exported as zero", async ({ page }) => {
      await open(page, VERIFIED_ZERO);
      await expect(page.getByTestId("square-sales-unavailable")).toHaveCount(0);
      expect(await downloadRow(page)).toMatchObject({ salesStatus: "available", salesStatusReason: "", netSales: "0.00", orders: "0" });
    });
  });
}
