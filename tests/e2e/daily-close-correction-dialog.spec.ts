import { expect, test, type Page, type Route } from "@playwright/test";

/**
 * The audited correction form for a completed close opens in a bounded dialog (#431): Save and Cancel stay
 * visible without scrolling the document. Mocked API; no live data.
 */

const ORG = { id: 42, name: "Showcase Cafe", lifecycleStatus: "ACTIVE", setupStatus: "COMPLETE", subscriptionStatus: "ACTIVE", setupTemplateKey: "GENERIC_RESTAURANT", setupFeeStatus: "confirmed", isProspect: false, activeAt: "2026-01-01T00:00:00Z", setupCompletedAt: "2026-01-01T00:00:00Z" };
const LOCATION = { id: 7, name: "Queen St Cafe", city: "Toronto", region: "ON", timezone: "America/Toronto" };
const DATE = "2026-11-15";
const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 390, height: 480 }, // phone with the keyboard open
  { width: 768, height: 1024 },
  { width: 1280, height: 720 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
];

const json = (route: Route, payload: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(payload) });

/** Holds each correction request until the test releases it, then rejects it. */
async function installWorld(page: Page) {
  const world = { corrections: 0, release: () => {} };
  const cash = { status: "available", mode: "drawer_shift", expectedCash: 250, openingFloat: 100, cashPayments: 150, cashRefunds: 0, paidIn: 0, paidOut: 0, closedCash: null, countedCash: 240, overShort: -10, openShiftCount: 0, unreconciledShiftCount: 0 };
  const snapshot = {
    healthStatus: "Ready", inventoryValue: 1200, readyToFinalize: true,
    sales: { netSales: 1840.5, orders: 96, refunds: 0, cancelledOrders: 0 },
    usage: { period: null, coverage: {}, totals: { theoreticalUsage: 0, actualUsage: null, discrepancy: null, discrepancyPercent: null }, contributingMenuItems: [], unmappedVariations: [], ingredientUsage: [] },
    variance: { quantity: null, percent: null, value: null },
    cashReconciliation: cash, attentionItems: [],
    square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
  };
  const session = { id: 5, organizationId: 42, locationId: 7, businessDate: DATE, status: "COMPLETED", summarySnapshot: {}, usageSnapshot: {}, exceptionsSnapshot: [], notes: "Short by ten", completedAt: "2026-11-16T03:00:00Z", completedByUserId: null, createdByUserId: 1, createdAt: null, updatedAt: null, currentSnapshot: snapshot };

  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const membership = { organization: ORG, membershipRole: "owner", selected: true };
    if (pathname === "/api/auth/me") {
      return json(route, { user: { id: 1, email: "owner@example.com", isActive: true, createdAt: null, updatedAt: null }, platformRole: null, membershipRole: "owner", currentOrganizationId: ORG.id, currentLocationId: 7, csrfToken: "csrf-token", enabledModuleKeys: ["DAILY_CLOSE"], organizations: [membership] });
    }
    if (pathname === "/api/auth/csrf") return json(route, { csrfToken: "csrf-token" });
    if (pathname.startsWith("/api/organizations")) {
      const bundle = { organization: ORG, restaurantLocations: [LOCATION], currentLocation: LOCATION, membershipRole: "owner", enabledModuleKeys: ["DAILY_CLOSE"] };
      return json(route, { organizations: [membership], currentOrganizationId: ORG.id, currentMembershipId: 1, currentLocationId: 7, currentOrganization: bundle, ...bundle });
    }
    if (pathname === "/api/pilot/daily-close" && route.request().method() === "GET") {
      return json(route, { session, snapshot, usage: snapshot.usage, exceptions: [], businessDate: DATE, location: LOCATION, history: [session], square: null });
    }
    if (pathname === "/api/pilot/daily-close/5/corrections") {
      world.corrections += 1;
      await new Promise<void>((resolve) => { world.release = resolve; });
      return json(route, { error: "The correction could not be saved. Your earlier close is unchanged." }, 500);
    }
    return json(route, { error: `Unmocked ${pathname}` }, 404);
  });
  return world;
}

for (const viewport of VIEWPORTS) {
  test.describe(`Daily Close correction dialog at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test("keeps Save and Cancel on screen, survives a failed save and returns focus on close", async ({ page }) => {
      const world = await installWorld(page);
      await page.goto(`/app/daily-close?locationId=7&businessDate=${DATE}`, { waitUntil: "domcontentloaded" });
      const trigger = page.getByRole("button", { name: "Correct counted cash or notes" });
      await trigger.scrollIntoViewIfNeeded();
      const scrollBefore = await page.evaluate(() => window.scrollY);
      await trigger.click();

      const dialog = page.getByRole("dialog", { name: "Correct completed close" });
      const save = dialog.getByRole("button", { name: /Save correction|Retry correction|Saving correction/ });
      const cancel = dialog.getByRole("button", { name: "Cancel" });
      await expect(save).toBeInViewport({ ratio: 1 });
      await expect(cancel).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);

      await dialog.getByLabel("Counted cash").fill("250");
      await expect(save).toBeDisabled(); // reason still required
      await dialog.getByLabel(/Reason for correction/).fill("Float drawer was miscounted");
      await save.click();

      // While saving, the dialog cannot be dismissed, so the outcome is never lost.
      await expect(cancel).toBeDisabled();
      // The disabled submit button drops focus; Tab must not carry it to the page behind the dialog.
      await page.keyboard.press("Tab");
      expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
      await page.keyboard.press("Escape");
      await dialog.getByRole("button", { name: "Close Correct completed close" }).click();
      await expect(dialog).toBeVisible();
      await expect.poll(() => world.corrections).toBe(1);
      world.release();

      await expect(dialog.getByRole("alert")).toBeInViewport();
      await expect(save).toHaveText("Retry correction");
      await expect(save).toBeInViewport({ ratio: 1 });
      await expect(dialog.getByLabel(/Reason for correction/)).toHaveValue("Float drawer was miscounted");
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();
    });
  });
}

/** Short screens (landscape phone, zoomed desktop, keyboard open): the pinned footer must not cover the field in use. */
for (const viewport of [{ width: 390, height: 480 }, { width: 844, height: 390 }, { width: 640, height: 360 }, { width: 320, height: 568 }]) {
  test(`tabbing through the correction dialog keeps each field visible at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const world = await installWorld(page);
    await page.goto(`/app/daily-close?locationId=7&businessDate=${DATE}`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Correct counted cash or notes" }).click();
    const dialog = page.getByRole("dialog", { name: "Correct completed close" });
    const cash = dialog.getByLabel("Counted cash");
    const notes = dialog.getByRole("textbox", { name: "Notes" });
    const reason = dialog.getByLabel(/Reason for correction/);
    const uncovered = (field: typeof cash) =>
      expect.poll(() => field.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return [box.top + 2, box.bottom - 2].every((y) => document.elementFromPoint(box.left + box.width / 2, y) === element);
      })).toBe(true);
    const tabThrough = async () => {
      await dialog.getByRole("button", { name: "Close Correct completed close" }).focus();
      for (const field of [cash, notes, reason]) {
        await page.keyboard.press("Tab");
        await expect(field).toBeFocused();
        await uncovered(field);
      }
    };

    await tabThrough();
    // A failed save makes the footer taller.
    await cash.fill("250");
    await reason.fill("Float drawer was miscounted");
    await dialog.getByRole("button", { name: "Save correction" }).click();
    await expect.poll(() => world.corrections).toBe(1);
    world.release();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await dialog.locator(".pilot-modal-body").evaluate((element) => { element.closest("section")!.scrollTop = 0; });
    await tabThrough();
  });
}
