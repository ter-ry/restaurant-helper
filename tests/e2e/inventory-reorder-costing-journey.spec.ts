import { expect, test, type Page, type Route } from "@playwright/test";

/**
 * Milestone C (#351): one operator journey across Inventory > Stock, Counts, Reorder and Menu Costing against a single
 * stateful fake, so a change made on one screen must show up on the next one without a manual reload, and saved work
 * must still be there after a reload. The per-screen specs cover failures, retry and duplicate taps; this one covers
 * the hand-offs between screens. No live data and no external services; the figures are the fake's, not backend rules.
 */

const ORG = { id: 42, name: "Showcase Cafe", lifecycleStatus: "ACTIVE", setupStatus: "COMPLETE", subscriptionStatus: "ACTIVE", setupTemplateKey: "GENERIC_RESTAURANT", setupFeeStatus: "confirmed", isProspect: false, activeAt: "2026-01-01T00:00:00Z", setupCompletedAt: "2026-01-01T00:00:00Z" };
const LOCATIONS = [{ id: 7, name: "Queen St Cafe", city: "Toronto", region: "ON", timezone: "America/Toronto" }];
const MODULES = ["PURCHASES", "INVENTORY", "REORDER_PLANS", "STOCK_COUNTS", "MENU_COSTING"];
const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1280, height: 800 },
];
const PAR = 24;
const MINIMUM = 8;

type Line = { id: number; inventoryItemId: number; orderQuantity: number; excluded: boolean; notes: string };
type World = {
  onHand: number;
  count: null | { status: "Draft" | "Completed"; expected: number; counted: number | null; note: string };
  plan: null | { lines: Line[]; notes: string; name: string };
  menuItems: { id: number; name: string; category: string; sellingPrice: number }[];
};

const json = (route: Route, payload: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(payload) });

const itemPayload = (world: World) => ({
  id: 31, organizationId: 42, locationId: 7, supplierId: 3, name: "Whole Milk", normalizedName: "whole milk", category: "Dairy", stockUnit: "L",
  currentOnHand: world.onHand, minQuantity: MINIMUM, parLevel: PAR, preferredSupplierName: "Ontario Dairy", latestPurchasePrice: 4, averageUnitCost: 4,
  lastPurchaseUnit: "L", lastPurchaseConversionFactor: 1, lastReceivedAt: null, lastCountedAt: null, averageDailyUsage: 2,
  estimatedCostMethod: "weighted_average", active: true, notes: "", createdByUserId: 1, updatedByUserId: 1, createdAt: null, updatedAt: null,
});

const needsReorder = (world: World) => world.onHand <= MINIMUM;

const suggestionPayload = (world: World) => ({
  id: 1, inventoryItemId: 31, inventoryItemName: "Whole Milk", category: "Dairy", supplier: "Ontario Dairy", currentQuantity: world.onHand, unit: "L",
  minimumQuantity: MINIMUM, parLevel: PAR, suggestedQuantity: PAR - world.onHand, adjustedQuantity: PAR - world.onHand, latestPurchasePrice: 4,
  purchaseUnit: "L", conversionFactor: 1, suggestedPurchaseQuantity: PAR - world.onHand, estimateStatus: "complete",
  estimatedCost: (PAR - world.onHand) * 4, stockStatus: "Reorder now", status: "Reorder now", daysRemaining: 1,
});

function planPayload(world: World) {
  const plan = world.plan!;
  const lines = plan.lines.map((line, index) => ({
    id: line.id, planId: 1, inventoryItemId: line.inventoryItemId, supplierId: 3, lineIndex: index, inventoryItemName: "Whole Milk", supplierName: "Ontario Dairy",
    category: "Dairy", purchaseUnit: "L", inventoryUnit: "L", conversionFactor: 1, currentOnHand: world.onHand, minimumQuantity: MINIMUM, parLevel: PAR,
    suggestedQuantity: PAR - world.onHand, orderQuantity: line.orderQuantity, excluded: line.excluded, estimatedUnitCost: 4, estimatedLineCost: line.orderQuantity * 4,
    notes: line.notes, createdAt: null, updatedAt: null,
  }));
  const cost = lines.filter((line) => !line.excluded).reduce((sum, line) => sum + line.estimatedLineCost, 0);
  return {
    id: 1, organizationId: 42, locationId: 7, name: plan.name, status: "Draft", notes: plan.notes, createdByUserId: 1, preparedByUserId: null, completedByUserId: null,
    preparedAt: null, completedAt: null, lineCount: lines.length, supplierCount: lines.length ? 1 : 0, estimatedCost: cost, includedCost: cost,
    estimateStatus: "complete", excludedCount: lines.filter((line) => line.excluded).length, lines, createdAt: null, updatedAt: null,
  };
}

function countPayload(world: World) {
  const count = world.count!;
  const counted = count.counted !== null;
  return {
    id: 11, organizationId: 42, locationId: 7, status: count.status, startedAt: "2026-11-16T09:00:00Z",
    completedAt: count.status === "Completed" ? "2026-11-16T11:00:00Z" : null, countedBy: "Floor lead", notes: "", itemCount: 1,
    countedLineCount: counted ? 1 : 0, uncountedLineCount: counted ? 0 : 1, varianceTotal: counted ? count.counted! - count.expected : 0,
    movementCountSinceStart: 0, hasMovementSinceStart: false, createdByUserId: 1, finalizedByUserId: count.status === "Completed" ? 1 : null,
    createdAt: "2026-11-16T09:00:00Z", updatedAt: "2026-11-16T09:00:00Z",
    lines: [{
      id: 100, sessionId: 11, inventoryItemId: 31, lineIndex: 0, itemNameSnapshot: "Whole Milk", stockUnitSnapshot: "L", expectedQuantity: count.expected,
      countedQuantity: count.counted, variance: counted ? count.counted! - count.expected : null, resultingQuantity: count.status === "Completed" ? count.counted : null,
      note: count.note, status: counted ? "Counted" : "Pending", movementCountSinceStart: 0, hasMovementSinceStart: false, createdAt: null, updatedAt: null,
    }],
  };
}

const menuItemPayload = (item: World["menuItems"][number]) => ({
  id: item.id, organizationId: 42, locationId: 7, recipeId: null, name: item.name, normalizedName: item.name.toLowerCase(), category: item.category,
  sellingPrice: item.sellingPrice, active: true, notes: "", recipe: null, recipeCostPerYield: null, grossProfit: null, foodCostPercent: null,
  grossMarginPercent: null, costAvailable: false, warnings: ["No recipe linked"], createdByUserId: null, updatedByUserId: null, createdAt: null, updatedAt: null,
});

async function installWorld(page: Page, world: World) {
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const method = request.method();
    let body: any = {};
    try { body = JSON.parse(request.postData() ?? "{}"); } catch { /* no body */ }

    if (pathname === "/api/auth/me") {
      return json(route, {
        user: { id: 1, email: "owner@example.com", isActive: true, createdAt: null, updatedAt: null }, platformRole: null, membershipRole: "owner",
        currentOrganizationId: ORG.id, currentLocationId: 7, csrfToken: "csrf-token", enabledModuleKeys: MODULES,
        organizations: [{ organization: ORG, membershipRole: "owner", selected: true }],
      });
    }
    if (pathname === "/api/auth/csrf") return json(route, { csrfToken: "csrf-token" });
    if (pathname.startsWith("/api/organizations")) {
      const bundle = { organization: ORG, restaurantLocations: LOCATIONS, currentLocation: LOCATIONS[0], membershipRole: "owner", enabledModuleKeys: MODULES };
      return json(route, {
        organizations: [{ organization: ORG, membershipRole: "owner", selected: true }], currentOrganizationId: ORG.id, currentMembershipId: 1,
        currentLocationId: 7, currentOrganization: bundle, ...bundle,
      });
    }
    if (pathname === "/api/pilot/attention") return json(route, { reorder: { count: needsReorder(world) ? 1 : 0 } });
    if (pathname === "/api/pilot/suppliers") return json(route, { suppliers: [{ id: 3, name: "Ontario Dairy", isActive: true }] });
    if (pathname === "/api/pilot/inventory/negative-stock") return json(route, { count: 0, posCausedCount: 0, items: [] });
    if (pathname === "/api/pilot/inventory" && method === "GET") {
      return json(route, {
        items: [itemPayload(world)], movements: [], countSessions: [], reorderPlan: { suggestions: [], groupedBySupplier: [] },
        summary: { inventoryItemCount: 1, inventoryOutOfStockCount: 0, inventoryReorderNowCount: needsReorder(world) ? 1 : 0, inventoryLowStockCount: 0, inventoryValue: world.onHand * 4 },
      });
    }
    if (pathname === "/api/pilot/inventory/items/31" && method === "GET") return json(route, { item: itemPayload(world), purchaseHistory: [], movementHistory: [], supplierMappings: [] });
    if (pathname === "/api/pilot/inventory/items/31/cost-verifications") return json(route, { itemId: 31, verifications: [] });
    if (pathname === "/api/pilot/inventory/waste-events" && method === "POST") {
      world.onHand -= Number(body.quantity);
      return json(route, { id: 1, inventoryItemId: 31, quantity: Number(body.quantity), unit: body.unit, reason: body.reason, note: "", totalCost: Number(body.quantity) * 4 }, 201);
    }

    if (pathname === "/api/pilot/inventory/count-sessions" && method === "GET") return json(route, { countSessions: world.count ? [countPayload(world)] : [] });
    if (pathname === "/api/pilot/inventory/count-sessions" && method === "POST") {
      world.count = { status: "Draft", expected: world.onHand, counted: null, note: "" };
      return json(route, countPayload(world), 201);
    }
    if (pathname === "/api/pilot/inventory/count-sessions/11" && method === "GET") return json(route, countPayload(world));
    if (pathname === "/api/pilot/inventory/count-sessions/11" && method === "PATCH") {
      for (const patch of body.lines ?? []) {
        world.count!.counted = patch.countedQuantity;
        world.count!.note = patch.note ?? "";
      }
      return json(route, countPayload(world));
    }
    if (pathname === "/api/pilot/inventory/count-sessions/11/finalize" && method === "POST") {
      world.count!.status = "Completed";
      world.onHand = world.count!.counted!;
      return json(route, countPayload(world));
    }

    if (pathname === "/api/pilot/reorder-plan") {
      const suggestions = needsReorder(world) ? [suggestionPayload(world)] : [];
      return json(route, {
        suggestions, groupedBySupplier: [], activeInventoryItemCount: 1, refreshedAt: "2026-11-16T12:00:00Z",
        inventoryItems: [{ id: 31, name: "Whole Milk", currentOnHand: world.onHand, stockUnit: "L", parLevel: PAR, preferredSupplierName: "Ontario Dairy" }],
      });
    }
    if (pathname === "/api/pilot/reorder-plans") {
      if (method === "GET") return json(route, { plans: world.plan ? [planPayload(world)] : [], activeDraftPlanId: world.plan ? 1 : null });
      world.plan ??= { lines: [], notes: "", name: "Reorder plan 1" };
      return json(route, planPayload(world), 201);
    }
    if (pathname === "/api/pilot/reorder-plans/1") {
      if (method === "GET") return json(route, planPayload(world));
      if (typeof body.name === "string") world.plan!.name = body.name;
      if (typeof body.notes === "string") world.plan!.notes = body.notes;
      world.plan!.lines = (body.lines ?? []).map((entry: any, index: number) => ({
        id: entry.id ?? 101 + index, inventoryItemId: entry.inventoryItemId ?? 31, orderQuantity: Number(entry.orderQuantity), excluded: Boolean(entry.excluded), notes: String(entry.notes ?? ""),
      }));
      return json(route, planPayload(world));
    }

    if (pathname === "/api/pilot/menu-costing" && method === "GET") return json(route, { organizationId: 42, locationId: 7, recipes: [], menuItems: world.menuItems.map(menuItemPayload) });
    if (pathname === "/api/pilot/menu-costing/menu-items" && method === "POST") {
      const created = { id: 21, name: body.name, category: body.category, sellingPrice: body.sellingPrice };
      world.menuItems.push(created);
      return json(route, menuItemPayload(created), 201);
    }
    return json(route, { error: `Unmocked ${method} ${pathname}` }, 404);
  });
}

async function expectNoOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
}

/** The Stock list's row for the item carries the server's on-hand figure. */
async function expectStockOnHand(page: Page, quantity: string) {
  await expect(page.getByRole("row", { name: /Whole Milk/ }).getByRole("cell", { name: quantity, exact: true })).toBeVisible();
}

/** Client-side section switch: deliberately not a page load, so a stale client cache would show here. */
async function openSection(page: Page, name: "Stock" | "Counts" | "Reorder") {
  await page.getByRole("tab", { name, exact: true }).first().click();
}

for (const viewport of VIEWPORTS) {
  test.describe(`Inventory to Costing journey at ${viewport.width}px`, () => {
    test.use({ viewport });

    test("waste and a finalized count reach Stock and Reorder without a reload, and saved work survives one", async ({ page }) => {
      const world: World = { onHand: 20, count: null, plan: null, menuItems: [] };
      await installWorld(page, world);

      // Visit Reorder first so its "nothing to buy" answer is cached before any stock changes.
      await page.goto("/app/inventory?view=reorder", { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("heading", { name: "What to buy" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Add to draft" })).toHaveCount(0);

      await openSection(page, "Stock");
      await page.getByText("Whole Milk").first().click();
      await page.getByRole("button", { name: "Record waste" }).click();
      await page.getByLabel("Quantity (L)").fill("13");
      await page.getByRole("button", { name: "Record waste", exact: true }).last().click();
      await expect(page.getByText(/Waste recorded: 13 L/)).toBeVisible();
      await expect(page.getByText("7 L", { exact: true }).first()).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);

      await openSection(page, "Reorder");
      await expect(page.getByRole("button", { name: "Add to draft" })).toHaveCount(1);
      await expectNoOverflow(page);

      await openSection(page, "Counts");
      await page.getByRole("button", { name: "New count" }).first().click();
      await page.getByRole("button", { name: "Start count" }).click();
      const count = page.getByRole("dialog");
      await count.getByLabel("Counted quantity for Whole Milk").fill("5");
      await count.getByLabel("Variance note for Whole Milk").fill("Two cartons missing");
      await count.getByRole("button", { name: "Save draft" }).click();
      await count.getByRole("button", { name: "Continue / review" }).click();
      await expect(count.getByText("7 → 5 L")).toBeVisible();
      await count.getByRole("button", { name: "Complete count" }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);

      await openSection(page, "Stock");
      await expectStockOnHand(page, "5");

      await openSection(page, "Reorder");
      await page.getByRole("button", { name: "Add to draft" }).click();
      await expect(page.getByText("Item added to the working order plan.")).toBeVisible();
      // The suggestion is for the counted quantity (24 - 5), not for the figure before the count.
      await expect(page.getByRole("spinbutton").first()).toHaveValue("19");
      await page.getByRole("spinbutton").first().fill("21");
      await page.getByRole("button", { name: "Save draft" }).click();
      await expect(page.getByText(/Saved draft Reorder plan 1/)).toBeVisible();
      await expectNoOverflow(page);

      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.getByRole("heading", { name: "What to buy" })).toBeVisible();
      await page.getByRole("button", { name: "Start / reopen draft" }).click();
      const reopened = page.getByRole("dialog");
      await expect(reopened.getByRole("spinbutton").first()).toHaveValue("21");
      await page.getByTestId("reorder-plan-footer").getByRole("button", { name: "Close" }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      expect(world.plan!.lines.map((line) => line.orderQuantity)).toEqual([21]);

      await openSection(page, "Stock");
      await expectStockOnHand(page, "5");

      await openSection(page, "Counts");
      await expect(page.getByRole("tab", { name: /History/ })).toBeVisible();

      await page.goto("/app/menu-costing", { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "New menu item" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("Name").fill("Flat White");
      await dialog.getByLabel("Category").fill("Coffee");
      await dialog.getByLabel("Selling price").fill("5");
      await dialog.getByRole("button", { name: "Create menu item" }).click();
      await expect(dialog.getByText("Menu item Flat White saved.")).toBeVisible();

      await page.reload({ waitUntil: "domcontentloaded" });
      const row = page.getByRole("row", { name: /Flat White/ });
      await expect(row).toBeVisible();
      // No recipe is linked, so the cost is unavailable rather than $0 or 0%.
      await expect(row.getByRole("cell", { name: "Cost unavailable", exact: true })).toBeVisible();
      await expect(row.getByRole("cell", { name: "Food cost Unavailable" })).toBeVisible();
      await expectNoOverflow(page);
    });
  });
}
