import { expect, test, type Page, type Route } from "@playwright/test";

/**
 * Follow-up browser acceptance for the single-save recipe editor (#428/#429): the live draft total walks the owner-reported
 * Harbour Burger example $2.37 -> $2.54 -> $2.78 -> $2.54, nothing is sent while editing, exactly one atomic save request
 * is made, and the sticky footer (with the only Update action) stays reachable at phone, tablet and desktop widths.
 * Mocked API only: this is not Showcase or live acceptance.
 */

const ORG = { id: 42, name: "Harbour Kitchen", lifecycleStatus: "ACTIVE", setupStatus: "COMPLETE", subscriptionStatus: "ACTIVE", setupTemplateKey: "GENERIC_RESTAURANT", setupFeeStatus: "confirmed", isProspect: false, activeAt: "2026-01-01T00:00:00Z", setupCompletedAt: "2026-01-01T00:00:00Z" };
const LOCATIONS = [{ id: 7, name: "Line Kitchen", city: "Toronto", region: "ON" }];
const MODULES = ["MENU_COSTING"];
const VIEWPORTS = [{ width: 390, height: 844 }, { width: 768, height: 1024 }, { width: 1280, height: 800 }];
const json = (route: Route, payload: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(payload) });

const inventoryItem = (id: number, name: string, stockUnit: string, averageUnitCost: number) => ({
  id, organizationId: 42, locationId: 7, supplierId: null, name, normalizedName: name.toLowerCase(), category: "Food", stockUnit, currentOnHand: 10, minQuantity: 0, parLevel: 0,
  preferredSupplierName: "", latestPurchasePrice: averageUnitCost, averageUnitCost, lastPurchaseUnit: stockUnit, lastPurchaseConversionFactor: 1, lastReceivedAt: null, lastCountedAt: null,
  averageDailyUsage: null, estimatedCostMethod: "weighted_average", active: true, notes: "", createdByUserId: null, updatedByUserId: null, createdAt: null, updatedAt: null,
});
const ITEMS = [inventoryItem(1, "Chicken", "kg", 8.45), inventoryItem(2, "Bun", "pack", 2), inventoryItem(3, "Lettuce", "head", 2.9), inventoryItem(4, "Onion", "kg", 2.4)];
const RECIPE_LINES = [{ item: ITEMS[0], qty: 0.18 }, { item: ITEMS[1], qty: 0.25 }, { item: ITEMS[2], qty: 0.12 }];

const recipePayload = () => ({
  id: 1, organizationId: 42, locationId: 7, name: "Harbour Burger", normalizedName: "harbour burger", description: "", yieldQuantity: 1, yieldUnit: "serving", active: true, notes: "",
  ingredientCount: 3, totalCost: 2.37, costPerYield: 2.37, costAvailable: true, warnings: [], createdByUserId: null, updatedByUserId: null, createdAt: null, updatedAt: null,
  ingredients: RECIPE_LINES.map(({ item, qty }, index) => ({
    id: 10 + index, organizationId: 42, recipeId: 1, inventoryItemId: item.id, quantityRequired: qty, unit: item.stockUnit, notes: "", sortOrder: index + 1, inventoryItem: item,
    inventoryItemCostPerStockUnit: item.averageUnitCost, lineCost: Math.round(qty * item.averageUnitCost * 100) / 100, warnings: [], createdAt: null, updatedAt: null,
  })),
});

type World = { saves: any[]; reads: number };

async function install(page: Page, world: World) {
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const method = request.method();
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
      return json(route, { organizations: [{ organization: ORG, membershipRole: "owner", selected: true }], currentOrganizationId: ORG.id, currentMembershipId: 1, currentLocationId: 7, currentOrganization: bundle, ...bundle });
    }
    if (pathname === "/api/pilot/attention") return json(route, { reorder: { count: 0 } });
    if (pathname === "/api/pilot/inventory" && method === "GET") return json(route, { items: ITEMS, movements: [], countSessions: [], reorderPlan: { suggestions: [], groupedBySupplier: [] }, summary: {} });
    if (pathname === "/api/pilot/menu-costing" && method === "GET") {
      world.reads += 1;
      return json(route, { organizationId: 42, locationId: 7, recipes: [recipePayload()], menuItems: [] });
    }
    if (pathname.startsWith("/api/pilot/menu-costing/recipes") && method !== "GET") {
      world.saves.push({ method, pathname, body: JSON.parse(request.postData() ?? "{}") });
      return json(route, recipePayload());
    }
    return json(route, { error: `Unhandled ${method} ${pathname}` }, 404);
  });
}

for (const viewport of VIEWPORTS) {
  test.describe(`Recipe editor draft costing at ${viewport.width}px`, () => {
    test.use({ viewport });

    test(`draft total walks $2.37 -> $2.54 -> $2.78 -> $2.54, sends nothing while editing, and the footer stays reachable at ${viewport.width}px`, async ({ page }) => {
      const world: World = { saves: [], reads: 0 };
      await install(page, world);
      await page.goto("/app/menu-costing", { waitUntil: "domcontentloaded" });
      await page.getByRole("tab", { name: "Recipes" }).click();
      await page.getByRole("button", { name: /Harbour Burger/ }).first().click();
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("heading", { name: "Edit recipe" })).toBeVisible();

      const footer = dialog.getByTestId("recipe-save-footer");
      await expect(footer).toContainText("Recipe cost");
      await expect(footer).toContainText("$2.37");
      // One primary save action, inside the footer, reachable without scrolling the page behind the dialog.
      await expect(dialog.getByRole("button", { name: "Update recipe" })).toHaveCount(1);
      await expect(footer.getByRole("button", { name: "Update recipe" })).toBeInViewport();

      await dialog.getByLabel("Quantity for ingredient 1").fill("0.20");
      await expect(footer).toContainText("Draft preview, not saved");
      await expect(footer).toContainText("$2.54");

      await dialog.getByRole("button", { name: "Add ingredient" }).click();
      await dialog.getByRole("combobox", { name: "Inventory item" }).last().click();
      await page.getByRole("option", { name: /Onion/ }).click();
      await dialog.getByLabel("Quantity for ingredient 4").fill("0.1");
      await expect(footer).toContainText("$2.78");

      await dialog.getByRole("button", { name: "Remove ingredient 4" }).click();
      await expect(footer).toContainText("$2.54");

      // The footer remains visible and enabled while the body scrolls; nothing has been sent yet.
      await dialog.getByLabel("Quantity for ingredient 1").scrollIntoViewIfNeeded();
      await expect(footer.getByRole("button", { name: "Update recipe" })).toBeInViewport();
      expect(world.saves).toHaveLength(0);

      await footer.getByRole("button", { name: "Update recipe" }).dblclick();
      await expect.poll(() => world.saves.length).toBeGreaterThanOrEqual(1);
      expect(world.saves).toHaveLength(1);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(1);
    });
  });
}
