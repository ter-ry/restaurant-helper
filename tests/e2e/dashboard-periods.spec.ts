import { expect, test, type Page } from "@playwright/test";

// Mocked API only: the browser clock is Friday Jan 1 2027 in Toronto (already Saturday in UTC).
const organization = { id: 71, name: "Harbour Kitchen", lifecycleStatus: "ACTIVE", setupStatus: "COMPLETE", subscriptionStatus: "ACTIVE", isProspect: false, activeAt: "2026-01-01T00:00:00Z", setupCompletedAt: "2026-01-01T00:00:00Z", locations: [{ id: 9, organizationId: 71, name: "Harbour Kitchen", timezone: "America/Toronto", status: "active" }] };

async function world(page: Page) {
  const requests: string[] = [];
  await page.clock.setFixedTime(new Date("2027-01-02T02:30:00Z"));
  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (url.pathname === "/api/auth/me") return json({
      user: { id: 1, email: "owner@example.test", isActive: true }, membershipRole: "owner", csrfToken: "token", currentOrganizationId: 71, currentLocationId: 9,
      enabledModuleKeys: ["INVENTORY", "REPORTING", "DAILY_CLOSE"], organizations: [{ organization, membershipRole: "owner", selected: true }],
    });
    if (url.pathname === "/api/pilot/reports") {
      expect(route.request().method()).toBe("GET");
      const startDate = url.searchParams.get("startDate")!;
      const endDate = url.searchParams.get("endDate")!;
      requests.push(`${startDate}..${endDate}`);
      return json({
        period: { startDate, endDate }, scope: {}, generatedAt: "2027-01-01T12:00:00Z", exceptions: [], variance: {}, changes: null,
        purchasing: { spend: 49, invoiceCount: 2 }, inventory: { summary: { inventoryValue: 1443.05 } }, usageVariance: { valid: true, rows: [] },
        costing: { estimatedFoodCostPercent: 13.4, unmappedNetSalesAfterRefundsAmount: 0 },
        sales: { totalCollected: 181.8, orderCount: 8, unitsSold: 10, unmappedLines: [], byMenuItem: [{ name: "Harbour Burger", netAmount: 177.3, costAvailable: true }], coverage: { status: "verified", confirmedZero: false } },
      });
    }
    if (url.pathname === "/api/auth/csrf") return json({ csrfToken: "token" });
    if (url.pathname === "/api/organizations") return json({ organizations: [{ organization, membershipRole: "owner", selected: true }] });
    if (url.pathname === "/api/organizations/current") return json({ organization, membershipRole: "owner", currentLocation: organization.locations[0], locations: organization.locations, enabledModuleKeys: ["INVENTORY", "REPORTING", "DAILY_CLOSE"] });
    return json({});
  });
  return requests;
}

const overflow = (page: Page) => page.evaluate(() => {
  const main = document.querySelector("main")!;
  return { width: document.documentElement.scrollWidth - window.innerWidth, height: main.scrollHeight - main.clientHeight };
});

for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 720 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }]) {
  test(`Daily is one business date and Weekly one week at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    const requests = await world(page);
    await page.goto("/app/dashboard?view=daily", { waitUntil: "domcontentloaded" });
    const date = page.getByLabel("Business date");
    await expect(date).toHaveValue("2027-01-01");
    await expect(page.getByRole("button", { name: "Next day" })).toBeDisabled();
    await expect(page.getByLabel("Report date range")).toHaveCount(0);
    await expect(page.locator('input[type="date"]')).toHaveCount(1);

    await date.fill("2026-10-07");
    await expect(page.getByText("$181.80")).toBeVisible();
    await expect(page.getByTestId("report-period")).toContainText("Oct 7, 2026");
    const size = await overflow(page);
    expect(size.width).toBeLessThanOrEqual(0);
    if (viewport.width >= 1280) expect(size.height).toBeLessThanOrEqual(0);
    await testInfo.attach(`daily-${viewport.width}`, { body: await page.screenshot(), contentType: "image/png" });

    await page.getByRole("button", { name: "Sales", exact: true }).click();
    await expect(page.getByText("$177.30")).toBeVisible();
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByText("$177.30")).toBeVisible();
    await expect(date).toHaveValue("2026-10-07");
    await page.getByRole("tab", { name: "Weekly" }).click();
    await expect(page.getByTestId("report-period")).toContainText("Oct 5, 2026");
    await expect.poll(() => requests.at(-1)).toBe("2026-10-05..2026-10-11");
    await page.goBack();
    await expect(date).toHaveValue("2026-10-07");
    expect(new Set(requests)).toEqual(new Set(["2027-01-01..2027-01-01", "2026-10-07..2026-10-07", "2026-10-05..2026-10-11"]));
  });
}

test("the Reports address keeps its date range controls", async ({ page }) => {
  await world(page);
  await page.goto("/app/reports", { waitUntil: "domcontentloaded" });
  await expect(page.getByLabel("Report date range")).toBeVisible();
  await expect(page).toHaveURL(/\/app\/reports$/);
});

test("a date typed segment by segment loads that day, even when a partly typed value is in the future", async ({ page }) => {
  const requests = await world(page);
  await page.clock.setFixedTime(new Date("2027-05-10T16:00:00Z"));
  await page.goto("/app/dashboard?view=daily&date=2027-03-03", { waitUntil: "domcontentloaded" });
  const date = page.getByLabel("Business date");
  await expect(date).toHaveValue("2027-03-03");
  await date.click({ position: { x: 16, y: 20 } }); // the month segment
  await page.keyboard.type("11202026", { delay: 50 });
  await expect(date).toHaveValue("2026-11-20");
  await expect(page.getByTestId("report-period")).toContainText("Nov 20, 2026");
  await expect.poll(() => requests.at(-1)).toBe("2026-11-20..2026-11-20");
});
