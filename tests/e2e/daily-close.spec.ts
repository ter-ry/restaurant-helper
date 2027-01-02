import { expect, test, type Page, type Route } from "@playwright/test";

/**
 * Browser acceptance for the Square Daily Close workflow at phone and tablet widths.
 * The API is a small stateful fake that mirrors the documented server rules (one session per location/date,
 * draft -> completed, completed is read-only). It exercises the real React page: in-progress states,
 * duplicate-submit prevention, server refresh after success, failure feedback and the owner cash-variance policy
 * (variance only against verified expected cash; never invented). No live data and no external services.
 */

type World = {
  session: null | { id: number; status: "DRAFT" | "COMPLETED"; notes: string; countedCash: number | null; completedAt: string | null };
  expectedCash: number | null;
  calls: { method: string; path: string; body: any }[];
  delayMs: number;
  failFinalize: boolean;
  /** Audited corrections to a completed close (server-side truth; survives reloads). */
  corrections: { id: number; sequence: number; reason: string; key: string; before: any; after: any }[];
  failCorrectionOnce: boolean;
  /** Business date the fake server answers with; defaults to the fixture DATE. */
  businessDate?: string;
  locations?: typeof LOCATIONS;
};

const ORG = { id: 42, name: "Showcase Cafe", lifecycleStatus: "ACTIVE", setupStatus: "COMPLETE", subscriptionStatus: "ACTIVE", setupTemplateKey: "GENERIC_RESTAURANT", setupFeeStatus: "confirmed", isProspect: false, activeAt: "2026-01-01T00:00:00Z", setupCompletedAt: "2026-01-01T00:00:00Z" };
const LOCATIONS = [{ id: 7, name: "Queen St Cafe", city: "Toronto", region: "ON", timezone: "America/Toronto" }];
const MODULES = ["PURCHASES", "INVENTORY", "REORDER_PLANS", "DAILY_CLOSE"];
const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1280, height: 900 },
];
const DATE = "2026-11-15";

const json = (route: Route, payload: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(payload) });

function newWorld(expectedCash: number | null = 250): World {
  return { session: null, expectedCash, calls: [], delayMs: 0, failFinalize: false, corrections: [], failCorrectionOnce: false };
}

function closePayload(world: World) {
  const s = world.session;
  const completed = s?.status === "COMPLETED";
  const cash = {
    status: world.expectedCash == null ? "unavailable" : "available", mode: "drawer_shift", expectedCash: world.expectedCash,
    openingFloat: 100, cashPayments: 150, cashRefunds: 0, paidIn: 0, paidOut: 0, closedCash: null,
    countedCash: s?.countedCash ?? null,
    overShort: s?.countedCash != null && world.expectedCash != null ? Math.round((s.countedCash - world.expectedCash) * 100) / 100 : null,
    varianceUnavailableReason: world.expectedCash == null ? "A cash drawer shift is still open, so expected cash cannot be verified for this date." : undefined,
    openShiftCount: world.expectedCash == null ? 1 : 0, unreconciledShiftCount: 0,
  };
  const snapshot = {
    healthStatus: "Ready", inventoryValue: 1200, readyToFinalize: true,
    sales: { netSales: 1840.5, orders: 96, refunds: 12.25, cancelledOrders: 2 },
    usage: { period: null, coverage: {}, totals: { theoreticalUsage: 10, actualUsage: null, discrepancy: null, discrepancyPercent: null }, contributingMenuItems: [], unmappedVariations: [], ingredientUsage: [] },
    variance: { quantity: null, percent: null, value: null },
    cashReconciliation: cash, attentionItems: [],
    square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
  };
  const session = s && {
    id: s.id, organizationId: 42, locationId: 7, businessDate: world.businessDate ?? DATE, status: s.status, summarySnapshot: {}, usageSnapshot: {}, exceptionsSnapshot: [],
    notes: s.notes, completedAt: s.completedAt, completedByUserId: null, createdByUserId: 1, createdAt: null, updatedAt: null, currentSnapshot: snapshot,
  };
  const last = world.corrections[world.corrections.length - 1];
  const effective = last && completed
    ? { ...snapshot, corrected: true, cashReconciliation: { ...cash, countedCash: last.after.countedCash, overShort: last.after.countedCash != null && world.expectedCash != null ? Math.round((last.after.countedCash - world.expectedCash) * 100) / 100 : null } }
    : null;
  return {
    ...(world.corrections.length ? { corrections: world.corrections.map((c) => ({ id: c.id, sequence: c.sequence, createdAt: "2026-11-16T12:00:00Z", actorUserId: 1, reason: c.reason, before: c.before, after: c.after })), effectiveSnapshot: effective } : {}),
    session, snapshot, usage: snapshot.usage, exceptions: [], businessDate: world.businessDate ?? DATE, location: { id: 7, name: "Queen St Cafe", timezone: "America/Toronto" },
    history: session ? [session] : [], square: null,
  };
}

async function installWorld(page: Page, world: World) {
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const method = request.method();
    let body: any = {};
    try {
      body = JSON.parse(request.postData() ?? "{}");
    } catch {
      body = {};
    }
    if (method !== "GET") world.calls.push({ method, path: pathname, body });

    if (pathname === "/api/auth/me") {
      return json(route, {
        user: { id: 1, email: "owner@example.com", isActive: true, createdAt: null, updatedAt: null }, platformRole: null, membershipRole: "owner",
        currentOrganizationId: ORG.id, currentLocationId: 7, csrfToken: "csrf-token", enabledModuleKeys: MODULES,
        organizations: [{ organization: ORG, membershipRole: "owner", selected: true }],
      });
    }
    if (pathname === "/api/auth/csrf") return json(route, { csrfToken: "csrf-token" });
    if (pathname.startsWith("/api/organizations")) {
      const locations = world.locations ?? LOCATIONS;
      const bundle = { organization: ORG, restaurantLocations: locations, currentLocation: locations[0], membershipRole: "owner", enabledModuleKeys: MODULES };
      return json(route, {
        organizations: [{ organization: ORG, membershipRole: "owner", selected: true }], currentOrganizationId: ORG.id, currentMembershipId: 1,
        currentLocationId: 7, currentOrganization: bundle, ...bundle,
      });
    }

    if (pathname === "/api/pilot/daily-close" && method === "GET") return json(route, closePayload(world));
    if (world.delayMs && method !== "GET") await new Promise((resolve) => setTimeout(resolve, world.delayMs));

    if (pathname === "/api/pilot/daily-close" && method === "POST") {
      world.session ??= { id: 5, status: "DRAFT", notes: "", countedCash: null, completedAt: null };
      return json(route, closePayload(world), 201);
    }
    const patch = pathname.match(/^\/api\/pilot\/daily-close\/(\d+)$/);
    if (patch && method === "PATCH" && world.session) {
      if (world.session.status === "COMPLETED") return json(route, { error: "A completed close is read-only." }, 409);
      world.session.notes = String(body.notes ?? "");
      world.session.countedCash = body.reconciliation?.countedCash ?? null;
      return json(route, closePayload(world));
    }
    if (/^\/api\/pilot\/daily-close\/\d+\/finalize$/.test(pathname) && method === "POST" && world.session) {
      if (world.failFinalize) {
        world.failFinalize = false;
        return json(route, { error: "Square sales are still syncing. Try again in a minute." }, 409);
      }
      world.session.status = "COMPLETED";
      world.session.completedAt = "2026-11-16T03:00:00Z";
      return json(route, closePayload(world));
    }
    const correction = pathname.match(/^\/api\/pilot\/daily-close\/(\d+)\/corrections$/);
    if (correction && method === "POST" && world.session) {
      if (world.session.status !== "COMPLETED") return json(route, { error: "Only a completed daily close can be corrected." }, 409);
      const prior = world.corrections.find((c) => c.key === body.idempotencyKey);
      if (prior) return json(route, { ...closePayload(world), replayed: true });
      const before = { countedCash: world.corrections.at(-1)?.after.countedCash ?? world.session.countedCash, notes: world.session.notes };
      // Commit first, then (optionally) lose the response: the client must retry safely with the same key.
      world.corrections.push({ id: world.corrections.length + 1, sequence: world.corrections.length + 1, reason: body.reason, key: body.idempotencyKey, before, after: { ...before, ...("countedCash" in body ? { countedCash: body.countedCash } : {}), ...("notes" in body ? { notes: body.notes } : {}) } });
      if (world.failCorrectionOnce) {
        world.failCorrectionOnce = false;
        return route.abort("failed");
      }
      return json(route, closePayload(world));
    }
    return json(route, { error: `Unmocked ${method} ${pathname}` }, 404);
  });
}

async function expectNoOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
}

async function openPage(page: Page) {
  await page.goto(`/app/daily-close?locationId=7&businessDate=${DATE}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Daily Close" }).first()).toBeVisible();
}

for (const viewport of VIEWPORTS) {
  test.describe(`Daily Close at ${viewport.width}px`, () => {
    test.use({ viewport });

    test("Start close shows progress, sends one request on a double tap and refreshes to the active close", async ({ page }) => {
      const world = newWorld();
      world.delayMs = 400;
      await installWorld(page, world);
      await openPage(page);
      await expect(page.getByRole("heading", { name: "Start a daily close" })).toBeVisible();
      const start = page.getByRole("button", { name: "Start close" });
      await start.dblclick();
      await expect(start).toBeDisabled();
      await expect(page.getByRole("heading", { name: "Active daily close" })).toBeVisible();
      expect(world.calls.filter((call) => call.method === "POST" && call.path === "/api/pilot/daily-close")).toHaveLength(1);
      await expect(page.getByText("$1,840.50").first()).toBeVisible();
      await expectNoOverflow(page);
    });

    test("counted cash shows live over/short against verified expected cash and saves with the notes", async ({ page }) => {
      const world = newWorld(250);
      world.session = { id: 5, status: "DRAFT", notes: "", countedCash: null, completedAt: null };
      await installWorld(page, world);
      await openPage(page);
      await expect(page.getByText("Enter the physically counted cash to calculate the variance.")).toBeVisible();
      await page.getByLabel("Counted cash").fill("245.5");
      await expect(page.getByText("$4.50 short")).toBeVisible();
      await page.getByLabel("Counted cash").fill("250");
      await expect(page.getByText("Balanced")).toBeVisible();
      await page.getByLabel("Counted cash").fill("245.5");
      await page.getByPlaceholder(/Add context/).fill("Paid out $4.50 for ice, no receipt.");
      await page.getByRole("button", { name: "Save notes" }).click();
      await expect.poll(() => world.calls.find((call) => call.method === "PATCH")?.body).toEqual({ notes: "Paid out $4.50 for ice, no receipt.", reconciliation: { countedCash: 245.5 } });
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.getByLabel("Counted cash")).toHaveValue("245.5");
      await expect(page.getByPlaceholder(/Add context/)).toHaveValue("Paid out $4.50 for ice, no receipt.");
      await expectNoOverflow(page);
    });

    test("variance is unavailable, with the reason, when expected cash cannot be verified", async ({ page }) => {
      const world = newWorld(null);
      world.session = { id: 5, status: "DRAFT", notes: "", countedCash: null, completedAt: null };
      await installWorld(page, world);
      await openPage(page);
      await page.getByLabel("Counted cash").fill("180");
      await expect(page.getByText("Variance unavailable")).toBeVisible();
      await expect(page.getByTestId("variance-unavailable")).toContainText("still open");
      await expect(page.getByText(/^\$[\d.,]+ (over|short)$/)).toHaveCount(0);
      await expectNoOverflow(page);
    });

    test("a failed completion shows the server's reason, keeps the draft editable and can be retried", async ({ page }) => {
      const world = newWorld(250);
      world.session = { id: 5, status: "DRAFT", notes: "", countedCash: null, completedAt: null };
      world.failFinalize = true;
      await installWorld(page, world);
      await openPage(page);
      await page.getByLabel("Counted cash").fill("250");
      const complete = page.getByRole("button", { name: "Complete close" });
      await complete.click();
      await page.getByRole("button", { name: "Confirm and complete" }).click();
      await expect(page.getByRole("dialog").getByText("Square sales are still syncing. Try again in a minute.")).toBeVisible();
      expect(world.session!.status).toBe("DRAFT");
      await page.getByRole("button", { name: "Retry complete close" }).click();
      await expect(page.getByRole("heading", { name: "Completed daily close" })).toBeVisible();
      await expect(page.getByText("Square sales are still syncing. Try again in a minute.")).toHaveCount(0);
      await expectNoOverflow(page);
    });

    test("completing sends one finalize on a double tap, then the close is read-only with a CSV download", async ({ page }) => {
      const world = newWorld(250);
      world.session = { id: 5, status: "DRAFT", notes: "", countedCash: null, completedAt: null };
      world.delayMs = 400;
      await installWorld(page, world);
      await openPage(page);
      await page.getByLabel("Counted cash").fill("250");
      const complete = page.getByRole("button", { name: "Complete close" });
      await complete.click();
      await expect(page.getByRole("dialog")).toContainText("only counted cash and notes can change");
      const confirm = page.getByRole("button", { name: "Confirm and complete" });
      await confirm.dblclick();
      await expect(page.getByRole("heading", { name: "Completed daily close" })).toBeVisible();
      expect(world.calls.filter((call) => call.path.endsWith("/finalize"))).toHaveLength(1);
      await expect(page.getByLabel("Counted cash")).toBeDisabled();
      await expect(page.getByPlaceholder(/Add context/)).toBeDisabled();
      await expect(page.getByRole("button", { name: "Save notes" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Complete close" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Download close CSV" })).toBeVisible();
      await expectNoOverflow(page);
    });

    test("calendar marks completed/draft days, opens a chosen date and blocks future dates", async ({ page }) => {
      const world = newWorld(250);
      world.session = { id: 5, status: "COMPLETED", notes: "", countedCash: 250, completedAt: "2026-11-16T03:00:00Z" };
      // The calendar decides "future" from the real clock: freeze it inside the fixture month so this never ages out.
      await page.clock.setFixedTime(new Date("2026-11-20T15:00:00Z"));
      await installWorld(page, world);
      await openPage(page);
      const calendar = page.getByTestId("daily-close-calendar");
      await expect(calendar.getByRole("button", { name: "Nov 15, 2026: Completed" })).toBeVisible();
      await expect(calendar.getByRole("button", { name: "Nov 14, 2026: Not started" })).toBeVisible();
      await expect(calendar.locator('[data-status="future"]').first()).toBeDisabled();
      await calendar.getByRole("button", { name: "Previous month" }).click();
      await expect(calendar.getByRole("button", { name: "Oct 31, 2026: Not started" })).toBeVisible();
      await expectNoOverflow(page);
    });

    test("owner corrects a completed close: reason required, lost response retried once, original vs corrected persists", async ({ page }) => {
      const world = newWorld(250);
      world.session = { id: 5, status: "COMPLETED", notes: "Short by ten", countedCash: 240, completedAt: "2026-11-16T03:00:00Z" };
      world.failCorrectionOnce = true;
      await installWorld(page, world);
      await openPage(page);
      await page.getByRole("button", { name: "Correct counted cash or notes" }).click();
      const form = page.getByRole("form", { name: "Correct completed close" });
      await form.getByLabel("Counted cash").fill("250");
      await expect(form.getByRole("button", { name: "Save correction" })).toBeDisabled();
      await form.getByLabel(/Reason for correction/).fill("Float drawer was miscounted");
      await form.getByRole("button", { name: "Save correction" }).click();
      await expect(form.getByRole("alert")).toBeVisible();
      await form.getByRole("button", { name: "Retry correction" }).click();
      const table = page.getByTestId("original-vs-corrected");
      await expect(table).toContainText("$240.00");
      await expect(table).toContainText("Balanced");
      // The first request committed server-side and the retry was a replay: exactly one audit entry.
      expect(world.corrections).toHaveLength(1);
      const corrections = world.calls.filter((call) => call.path.endsWith("/corrections"));
      expect(corrections).toHaveLength(2);
      expect(corrections[1].body.idempotencyKey).toBe(corrections[0].body.idempotencyKey);
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.getByTestId("original-vs-corrected")).toContainText("Balanced");
      await expect(page.getByTestId("correction-audit-trail")).toContainText("Float drawer was miscounted");
      await expectNoOverflow(page);
    });
  });
}

// #431 viewport-first desktop layout: the whole calendar is usable without scrolling.
const DESKTOPS = [
  { width: 1280, height: 720 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
];
const LONG_LOCATIONS = [
  { id: 7, name: "Queen Street West Cafe and Catering Kitchen", city: "Toronto", region: "ON", timezone: "America/Toronto" },
  { id: 8, name: "Dundas Bakery", city: "Toronto", region: "ON", timezone: "America/Toronto" },
];

for (const viewport of DESKTOPS) {
  test.describe(`Daily Close desktop layout at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    for (const state of ["no close", "draft", "completed"] as const) {
      for (const locations of [LOCATIONS, LONG_LOCATIONS]) {
        test(`a six-week month is fully visible without scrolling (${state}, ${locations.length} location(s))`, async ({ page }) => {
          // August 2026 starts on a Saturday, so it needs six calendar rows.
          await page.clock.setFixedTime(new Date("2026-08-31T16:00:00Z"));
          const world: World = { ...newWorld(), businessDate: "2026-08-15", locations };
          if (state !== "no close") world.session = { id: 5, status: state === "draft" ? "DRAFT" : "COMPLETED", notes: "", countedCash: null, completedAt: state === "completed" ? "2026-08-16T03:00:00Z" : null };
          await installWorld(page, world);
          await page.goto("/app/daily-close?locationId=7&businessDate=2026-08-15", { waitUntil: "domcontentloaded" });

          const calendar = page.getByTestId("daily-close-calendar");
          await expect(calendar.getByRole("group", { name: /August 2026/ })).toBeVisible();
          await expect(page.getByText("Loading daily close…")).toHaveCount(0);
          await expect(calendar.getByRole("button", { name: /\b31, 2026:/ })).toBeInViewport({ ratio: 1 });
          await expect(calendar.getByRole("button", { name: "Previous month" })).toBeInViewport({ ratio: 1 });
          await expect(calendar.getByRole("button", { name: "Next month" })).toBeInViewport({ ratio: 1 });

          // Toolbar: date, action and provider state are visible and do not sit on top of each other.
          const toolbar = page.getByTestId("daily-close-toolbar");
          const date = toolbar.getByLabel("Business date");
          await expect(date).toBeInViewport({ ratio: 1 });
          await expect(page.getByTestId("daily-close-provider-status")).toBeInViewport({ ratio: 1 });
          if (state !== "completed") {
            const action = toolbar.getByRole("button", { name: state === "draft" ? "Complete close" : "Start close" });
            await expect(action).toBeInViewport({ ratio: 1 });
            const a = (await action.boundingBox())!;
            const d = (await date.boundingBox())!;
            expect(a.x >= d.x + d.width || a.x + a.width <= d.x || a.y >= d.y + d.height || a.y + a.height <= d.y).toBe(true);
          }
          await expectNoOverflow(page);
        });
      }
    }
  });
}

// A failed date change keeps the previous day's figures on screen, so that day must stay named.
for (const locations of [LOCATIONS, LONG_LOCATIONS]) {
  test.describe(`Daily Close desktop, failed date change, ${locations.length} location(s)`, () => {
    test.use({ viewport: { width: 1280, height: 720 } });

    test("the toolbar names the day the figures on screen belong to", async ({ page }) => {
      const world: World = { ...newWorld(), locations, session: { id: 5, status: "DRAFT", notes: "", countedCash: null, completedAt: null } };
      await installWorld(page, world);
      await page.route("**/api/pilot/daily-close?*businessDate=2026-11-10*", (route) => json(route, { error: "Could not load that day." }, 500));
      await openPage(page);
      await expect(page.getByRole("heading", { name: "Active daily close" })).toBeVisible();

      await page.getByTestId("daily-close-calendar").getByRole("button", { name: /^Nov 10, 2026:/ }).click();
      await expect(page.getByRole("alert")).toBeVisible();

      const loaded = page.getByTestId("daily-close-toolbar").getByText(/^Business date Nov\.? 15\b/);
      await expect(loaded).toBeInViewport({ ratio: 1 });
      // A screen-reader-only element is 1px square, which still counts as "in viewport".
      expect((await loaded.boundingBox())!.width).toBeGreaterThan(50);
      await expectNoOverflow(page);
    });
  });
}

// A failed location switch keeps the previous location's close on screen: nothing may act on it under the new name.
for (const viewport of VIEWPORTS) {
  test.describe(`Daily Close failed location switch at ${viewport.width}px`, () => {
    test.use({ viewport });

    for (const status of ["DRAFT", "COMPLETED"] as const) {
      test(`the previous location's ${status.toLowerCase()} close is named and cannot be changed`, async ({ page }) => {
        const world: World = { ...newWorld(), locations: LONG_LOCATIONS, session: { id: 5, status, notes: "", countedCash: null, completedAt: status === "COMPLETED" ? "2026-11-16T03:00:00Z" : null } };
        await installWorld(page, world);
        let failing = true;
        await page.route("**/api/pilot/daily-close?*locationId=8*", (route) => (failing ? json(route, { error: "Could not load that location." }, 500) : route.fallback()));
        await openPage(page);
        const toolbar = page.getByTestId("daily-close-toolbar");
        const save = page.getByRole("button", { name: "Save notes" });
        const correct = page.getByRole("button", { name: /Correct/ });
        await expect(page.getByRole("heading", { name: status === "DRAFT" ? "Active daily close" : "Completed daily close" })).toBeVisible();
        if (status === "COMPLETED") await expect(correct.first()).toBeVisible();

        await toolbar.getByLabel("Workspace location").selectOption("8");
        await expect(page.getByRole("alert")).toBeVisible();

        // The server names the loaded close "Queen St Cafe"; that name must win over the selection ("Dundas Bakery").
        await expect(toolbar.getByRole("heading", { name: "Queen St Cafe" })).toBeVisible();
        await expect(page.getByTestId("daily-close-stale")).toContainText("Queen St Cafe");
        if (status === "DRAFT") {
          await expect(save).toBeDisabled();
          await expect(toolbar.getByRole("button", { name: "Complete close" })).toBeDisabled();
        } else {
          // A completed close has nothing to save, so no disabled button is offered.
          await expect(save).toHaveCount(0);
          await expect(correct).toHaveCount(0);
        }
        expect(world.calls).toHaveLength(0);
        await expectNoOverflow(page);

        // Going back to the loaded location restores the actions.
        failing = false;
        await toolbar.getByLabel("Workspace location").selectOption("7");
        await expect(page.getByTestId("daily-close-stale")).toHaveCount(0);
        if (status === "DRAFT") await expect(toolbar.getByRole("button", { name: "Complete close" })).toBeEnabled();
        else await expect(correct.first()).toBeVisible();
      });
    }
  });
}

// A slow response for a selection the operator has already left must not replace what is on screen.
for (const outcome of ["succeeds", "fails"] as const) {
  test(`a superseded location load that ${outcome} is ignored, even with the completion dialog open`, async ({ page }) => {
    const world: World = { ...newWorld(), locations: LONG_LOCATIONS, session: { id: 5, status: "DRAFT", notes: "", countedCash: null, completedAt: null } };
    await installWorld(page, world);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/api/pilot/daily-close?*locationId=8*", async (route) => {
      await held;
      if (outcome === "fails") return json(route, { error: "Could not load that location." }, 500);
      const other = closePayload(world);
      return json(route, { ...other, location: { ...other.location, id: 8, name: "Dundas Bakery" }, session: { ...other.session, id: 9, locationId: 8 } });
    });
    await openPage(page);
    const toolbar = page.getByTestId("daily-close-toolbar");
    await expect(page.getByRole("heading", { name: "Active daily close" })).toBeVisible();

    await toolbar.getByLabel("Workspace location").selectOption("8");
    await toolbar.getByLabel("Workspace location").selectOption("7");
    await toolbar.getByRole("button", { name: "Complete close" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Queen St Cafe");

    const late = page.waitForResponse((response) => response.url().includes("locationId=8"));
    release();
    await late;
    // Give React a chance to apply the late response if it were going to.
    await page.waitForTimeout(250);
    await expect(dialog).toContainText("Queen St Cafe");
    await expect(page.getByTestId("daily-close-stale")).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);

    await dialog.getByRole("button", { name: "Confirm and complete" }).click();
    await expect(page.getByRole("heading", { name: "Completed daily close" })).toBeVisible();
    expect(world.calls.map((call) => call.path)).toEqual(["/api/pilot/daily-close/5", "/api/pilot/daily-close/5/finalize"]);
  });
}
