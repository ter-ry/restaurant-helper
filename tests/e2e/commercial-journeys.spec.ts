import { expect, test, type Page } from "@playwright/test";

declare const process: {
  env: Record<string, string | undefined>;
};

declare const Buffer: {
  from(input: string): any;
};

type OrganizationSummary = {
  id: number;
  name: string;
  lifecycleStatus: string;
  setupStatus: string;
  subscriptionStatus: string;
  setupTemplateKey?: string;
  setupFeeStatus?: string;
  isProspect?: boolean;
  activeAt?: string | null;
  setupCompletedAt?: string | null;
};

type Session = {
  user: { id: number; email: string; isActive: boolean; createdAt: string | null; updatedAt: string | null };
  platformRole: string | null;
  membershipRole: string | null;
  currentOrganizationId: number | null;
  currentLocationId: number | null;
  csrfToken: string;
  enabledModuleKeys?: string[];
  supportAccessGrant?: {
    id: number;
    organizationId: number;
    reason: string;
    caseReference: string;
    status: string;
    startsAt: string | null;
    expiresAt: string | null;
  } | null;
  organizations?: Array<{
    organization: OrganizationSummary;
    membershipRole: string;
    selected: boolean;
  }>;
};

type MockState = {
  session: Session | null;
  csrfToken: string;
  currentOrganization: OrganizationSummary | null;
  pilotPurchaseFlow?: EmptyPurchaseFlowState;
  /** Optional OCR response for the purchases OCR endpoint; the default fixture is used when unset. */
  ocrOverride?: unknown;
  invitations: Array<{
    id: number;
    organizationId: number;
    invitedEmail: string;
    role: string;
    status: string;
    expiresAt: string | null;
    revokedAt: string | null;
    acceptedAt: string | null;
    createdAt: string | null;
    updatedAt: string | null;
  }>;
  auditEvents: Array<{
    id: number;
    organizationId: number;
    locationId: number | null;
    actorUserId: number | null;
    eventType: string;
    entityType: string;
    entityId: number | null;
    requestId: string | null;
    sourceIp: string | null;
    userAgent: string | null;
    metadata: Record<string, unknown> | null;
    createdAt: string;
  }>;
  supportGrants: Array<{
    id: number;
    organizationId: number;
    organizationName: string;
    supportUserId: number;
    supportUserEmail: string;
    requestedByUserId: number | null;
    approvedByUserId: number | null;
    reason: string;
    caseReference: string;
    status: string;
    startsAt: string | null;
    expiresAt: string | null;
    revokedAt: string | null;
    visibleInUi: boolean;
    createdAt: string | null;
    updatedAt: string | null;
  }>;
  squareConnection: any;
  squareCatalogMappings?: any;
  squareUsage?: any;
  menuState?: {
    organizationId: number;
    locationId: number;
    inventory: Array<{
      id: number;
      name: string;
      stockUnit: string;
    }>;
  };
  importJobs: any[];
  importJob: any | null;
};

type DailyCloseUsageFixture = {
  period: { startAt: string; endAt: string };
  coverage: Record<string, number | boolean>;
  totals: {
    theoreticalUsage: number;
    actualUsage: number | null;
    discrepancy: number | null;
    discrepancyPercent: number | null;
  };
  contributingMenuItems: Array<Record<string, unknown>>;
  unmappedVariations: Array<Record<string, unknown>>;
  ingredientUsage: Array<Record<string, unknown>>;
};

type DailyCloseSnapshotFixture = {
  healthStatus: string;
  inventoryValue: number;
  sales: Record<string, unknown>;
  usage: DailyCloseUsageFixture;
  variance: {
    quantity: number | null;
    percent: number | null;
    value: number;
  };
  square: Record<string, unknown>;
  readyToFinalize: boolean;
};

function nowIso() {
  return new Date().toISOString();
}

function makeOrganization(overrides: Partial<OrganizationSummary> = {}): OrganizationSummary {
  return {
    id: 42,
    name: "Demo Bistro",
    lifecycleStatus: "ACTIVE",
    setupStatus: "COMPLETE",
    subscriptionStatus: "ACTIVE",
    setupTemplateKey: "GENERIC_RESTAURANT",
    setupFeeStatus: "confirmed",
    isProspect: false,
    activeAt: nowIso(),
    setupCompletedAt: nowIso(),
    ...overrides,
  };
}

function makeActiveOwnerSession(overrides: Partial<Session> = {}): Session {
  const organization = makeOrganization();
  return {
    user: { id: 1, email: "owner@example.com", isActive: true, createdAt: null, updatedAt: null },
    platformRole: null,
    membershipRole: "owner",
    currentOrganizationId: organization.id,
    currentLocationId: 7,
    csrfToken: "csrf-token",
    organizations: [{ organization, membershipRole: "owner", selected: true }],
    ...overrides,
  };
}

function makeSetupAdminSession(overrides: Partial<Session> = {}): Session {
  const organization = makeOrganization({
    lifecycleStatus: "READY_FOR_REVIEW",
    setupStatus: "CUSTOMER_REVIEW",
    subscriptionStatus: "SETUP_PAID",
    isProspect: true,
    setupFeeStatus: "confirmed",
  });
  return {
    user: { id: 2, email: "setup.admin@example.com", isActive: true, createdAt: null, updatedAt: null },
    platformRole: "setup_admin",
    membershipRole: null,
    currentOrganizationId: null,
    currentLocationId: null,
    csrfToken: "csrf-token",
    organizations: [{ organization, membershipRole: "owner", selected: true }],
    ...overrides,
  };
}

function makeProspectSession(overrides: Partial<Session> = {}): Session {
  return {
    user: { id: 3, email: "owner@example.com", isActive: true, createdAt: null, updatedAt: null },
    platformRole: null,
    membershipRole: "owner",
    currentOrganizationId: null,
    currentLocationId: null,
    csrfToken: "csrf-token",
    organizations: [],
    ...overrides,
  };
}

function createImportJob() {
  return {
    id: 101,
    organizationId: 42,
    entityScope: "supplier",
    sourceFileName: "suppliers.csv",
    sourceColumns: ["name", "contact_email", "city"],
    sampleRows: [{ name: "North Farm", contact_email: "orders@northfarm.test", city: "Toronto" }],
    status: "DRAFT",
    rowCount: 1,
    previewRowCount: 1,
    blockedRowCount: 0,
    warningCount: 0,
    appliedRowCount: 0,
    batchId: "batch-101",
    sourceHash: "sha256:abc123",
    rollbackBlockers: [],
    rows: [
      {
        id: 1,
        rowNumber: 1,
        status: "ready",
        targetEntityType: "supplier",
        targetEntityId: null,
        blockedCount: 0,
        issues: [],
      },
    ],
  };
}

type EmptyPurchaseFlowState = {
  suppliers: Array<{ id: number; name: string; categoryFocus: string; contactName: string; contactPhone: string; contactEmail: string; orderingNotes: string; notes: string; isActive: boolean }>;
  inventoryItems: Array<{ id: number; name: string; stockUnit: string }>;
  invoices: any[];
  nextSupplierId: number;
  nextItemId: number;
  nextInvoiceId: number;
  nextLineId: number;
};

function makeEmptyPurchaseFlowState(): EmptyPurchaseFlowState {
  return {
    suppliers: [],
    inventoryItems: [],
    invoices: [],
    nextSupplierId: 20,
    nextItemId: 30,
    nextInvoiceId: 100,
    nextLineId: 1,
  };
}

function enableEmptyPurchaseWorkflow(state: MockState, flowState: EmptyPurchaseFlowState) {
  state.pilotPurchaseFlow = flowState;
}

function buildEmptyPurchasesResponse(state: EmptyPurchaseFlowState) {
  return {
    invoices: state.invoices,
    suppliers: state.suppliers.map((supplier) => ({
      id: supplier.id,
      organizationId: 5,
      name: supplier.name,
      normalizedName: supplier.name.trim().toLowerCase(),
      categoryFocus: supplier.categoryFocus,
      contactName: supplier.contactName,
      contactPhone: supplier.contactPhone,
      contactEmail: supplier.contactEmail,
      orderingNotes: supplier.orderingNotes,
      notes: supplier.notes,
      isActive: supplier.isActive,
      inventoryItemCount: 0,
      purchaseInvoiceCount: 0,
      supplierItemMappingCount: 0,
      latestInvoiceDate: null,
      historicalReferenceCount: 0,
      recentInvoices: [],
      recentMappings: [],
    })),
    purchaseLines: state.invoices.flatMap((invoice) => invoice.lineItems ?? []),
    priceChanges: [],
    summary: {
      thisMonthSpend: 0,
      uploadsNeedingReview: 0,
      priceChangesFlagged: 0,
      mappedItems: state.invoices.flatMap((invoice) => invoice.lineItems ?? []).filter((line) => line.inventoryItemId).length,
      exportReady: state.invoices.length,
      needsMapping: state.invoices.flatMap((invoice) => invoice.lineItems ?? []).filter((line) => !line.inventoryItemId).length,
    },
    exportReadiness: {
      readyForCsv: state.invoices.length,
      needsReview: 0,
      needsMapping: 0,
      quickBooksFutureOnly: true,
    },
  };
}

function buildMockPurchaseInvoice(
  state: EmptyPurchaseFlowState,
  body: any,
  invoiceId: number,
  existingLineItems: any[] = [],
) {
  const supplierName = String(body.supplierName ?? "");
  const supplier = state.suppliers.find((entry) => entry.name === supplierName) ?? null;
  const invoiceLineItems = (Array.isArray(body.lineItems) ? body.lineItems : []).map((line: any, index: number) => ({
    id: existingLineItems[index]?.id ?? state.nextLineId++,
    invoiceId,
    supplierName,
    invoiceNumber: String(body.invoiceNumber ?? "FP-1000"),
    invoiceDate: String(body.invoiceDate ?? "2026-08-18"),
    inventoryItemId: line.inventoryItemId ?? null,
    supplierItemMappingId: null,
    lineIndex: index,
    description: String(line.description ?? ""),
    normalizedDescription: String(line.description ?? "").trim().toLowerCase(),
    purchaseUnit: String(line.purchaseUnit ?? "each"),
    inventoryUnit: String(line.inventoryUnit ?? "each"),
    conversionFactor: Number(line.conversionFactor ?? 1),
    quantity: Number(line.quantity ?? 1),
    unitPrice: Number(line.unitPrice ?? 0),
    lineTotal: Number(line.lineTotal ?? 0),
    confidence: Number(line.confidence ?? 0.5),
    needsReview: Boolean(line.needsReview ?? true),
    previousUnitPrice: null,
    priceChangePercent: null,
    note: String(line.note ?? ""),
    createdAt: existingLineItems[index]?.createdAt ?? null,
    updatedAt: null,
  }));

  return {
    id: invoiceId,
    organizationId: 5,
    locationId: 9,
    supplierId: supplier?.id ?? 0,
    supplier: supplier
      ? {
          id: supplier.id,
          organizationId: 5,
          name: supplier.name,
          normalizedName: supplier.name.trim().toLowerCase(),
          categoryFocus: supplier.categoryFocus,
          contactName: supplier.contactName,
          contactPhone: supplier.contactPhone,
          contactEmail: supplier.contactEmail,
          orderingNotes: supplier.orderingNotes,
          notes: supplier.notes,
          isActive: supplier.isActive,
          createdAt: null,
          updatedAt: null,
        }
      : null,
    invoiceNumber: String(body.invoiceNumber ?? "FP-1000"),
    invoiceDate: String(body.invoiceDate ?? "2026-08-18"),
    subtotal: Number(body.subtotal ?? 0),
    tax: Number(body.tax ?? 0),
    totalAmount: Number(body.totalAmount ?? 0),
    notes: String(body.notes ?? ""),
    status: String(body.status ?? "Draft"),
    sourceFileName: String(body.sourceFileName ?? ""),
    sourceFileType: String(body.sourceFileType ?? ""),
    sourceFileKey: "",
    extractedText: String(body.extractedText ?? ""),
    extractionStatus: String(body.extractionStatus ?? "manual"),
    receivedAt: existingLineItems.length ? null : null,
    receivedByUserId: null,
    createdByUserId: 1,
    updatedByUserId: 1,
    postedAt: null,
    lineItems: invoiceLineItems,
    createdAt: null,
    updatedAt: null,
  };
}

function buildEmptyInventoryResponse(state: EmptyPurchaseFlowState) {
  return {
    items: state.inventoryItems.map((item) => ({
      id: item.id,
      organizationId: 5,
      locationId: 9,
      supplierId: null,
      name: item.name,
      normalizedName: item.name.trim().toLowerCase(),
      category: "Other",
      stockUnit: item.stockUnit,
      currentOnHand: 0,
      minQuantity: 0,
      parLevel: 0,
      preferredSupplierName: "",
      latestPurchasePrice: 0,
      lastPurchaseUnit: item.stockUnit,
      lastPurchaseConversionFactor: 1,
      lastReceivedAt: null,
      lastCountedAt: null,
      averageDailyUsage: null,
      estimatedCostMethod: "latest_purchase_price",
      active: true,
      notes: "",
      createdByUserId: 1,
      updatedByUserId: 1,
      createdAt: null,
      updatedAt: null,
    })),
    movements: [],
    countSessions: [],
    reorderPlan: { suggestions: [], groupedBySupplier: [] },
    summary: {},
  };
}

async function jsonResponse(route: any, payload: unknown, status = 200) {
  await route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(payload),
  });
}

async function installMockApi(page: Page, state: MockState) {
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const path = url.pathname;
    const body = (() => {
      const raw = route.request().postData();
      if (!raw) {
        return {};
      }
      try {
        return JSON.parse(raw);
      } catch {
        return {};
      }
    })();

    if (path === "/api/auth/me" && method === "GET") {
      if (state.session === null) {
        return jsonResponse(route, { error: "Authentication required." }, 401);
      }
      return jsonResponse(route, state.session);
    }

    if (path === "/api/auth/csrf" && method === "GET") {
      return jsonResponse(route, { csrfToken: state.csrfToken });
    }

    if (path === "/api/auth/logout" && method === "POST") {
      state.session = null;
      return jsonResponse(route, { ok: true });
    }

    if (path === "/api/organizations" && method === "GET") {
      const organization = state.currentOrganization ?? state.session?.organizations?.find((entry) => entry.selected)?.organization ?? state.session?.organizations?.[0]?.organization ?? makeOrganization();
      const organizations = state.session?.organizations ?? (state.session
        ? [
            {
              organization,
              membershipRole: state.session.membershipRole ?? "owner",
              selected: Boolean(state.session.currentOrganizationId === organization.id),
            },
          ]
        : []);
      return jsonResponse(route, {
        organizations,
        currentOrganizationId: state.session?.currentOrganizationId ?? null,
        currentMembershipId: state.session?.currentOrganizationId ? 1 : null,
        currentLocationId: state.session?.currentLocationId ?? null,
        currentOrganization: {
          organization,
          restaurantLocations: [{ id: 7, name: "Main Dining Room", city: "Toronto", region: "ON" }],
          currentLocation: state.session?.currentLocationId ? { id: state.session.currentLocationId, name: "Main Dining Room" } : null,
          membershipRole: state.session?.membershipRole ?? "owner",
          enabledModuleKeys: state.session?.enabledModuleKeys ?? [],
        },
        restaurantLocations: [{ id: 7, name: "Main Dining Room", city: "Toronto", region: "ON" }],
      });
    }

    if (path === "/api/organizations/select" && method === "POST") {
      const organizationId = Number(body.organizationId ?? 0);
      const organization = state.session?.organizations?.find((entry) => entry.organization.id === organizationId)?.organization ?? state.currentOrganization ?? makeOrganization({ id: organizationId });
      state.currentOrganization = organization;
      if (state.session) {
        state.session = {
          ...state.session,
          currentOrganizationId: organization.id,
          currentLocationId: 7,
          organizations: (state.session.organizations ?? [
            {
              organization,
              membershipRole: state.session.membershipRole ?? "owner",
              selected: true,
            },
          ]).map((entry) => ({
            ...entry,
            selected: entry.organization.id === organization.id,
          })),
        };
      }
      return jsonResponse(route, {
        organization,
        restaurantLocations: [{ id: 7, name: "Main Dining Room", city: "Toronto", region: "ON" }],
        currentLocation: { id: 7, name: "Main Dining Room" },
        membershipRole: state.session?.membershipRole ?? "owner",
        enabledModuleKeys: state.session?.enabledModuleKeys ?? [],
      });
    }

    if (path === "/api/onboarding/organizations" && method === "POST") {
      if (state.currentOrganization) {
        return jsonResponse(route, { error: "This account already has a prospective organization." }, 409);
      }
      const organization = makeOrganization({
        id: 42,
        name: String(body.name ?? "Demo Bistro"),
        lifecycleStatus: "ONBOARDING",
        setupStatus: "INTAKE",
        subscriptionStatus: "NONE",
        isProspect: true,
      });
      state.currentOrganization = organization;
      if (state.session) {
        state.session = {
          ...state.session,
          currentOrganizationId: organization.id,
          currentLocationId: 8,
          organizations: [{ organization, membershipRole: "owner", selected: true }],
        };
      }
      return jsonResponse(route, {
        organization,
        membershipRole: "owner",
        currentLocationId: 8,
      });
    }

    if (path.startsWith("/api/onboarding/organizations/") && path.endsWith("/request-setup") && method === "POST") {
      if (state.currentOrganization) {
        state.currentOrganization = { ...state.currentOrganization, setupStatus: "DATA_REQUESTED" };
      }
      return jsonResponse(route, { organization: state.currentOrganization });
    }

    if (path === "/api/organization-invitations" && method === "GET") {
      return jsonResponse(route, { invitations: state.invitations });
    }

    if (path === "/api/organization-invitations" && method === "POST") {
      const invitation = {
        id: state.invitations.length + 1,
        organizationId: state.currentOrganization?.id ?? 42,
        invitedEmail: String(body.email ?? ""),
        role: String(body.role ?? "manager"),
        status: "pending",
        expiresAt: null,
        revokedAt: null,
        acceptedAt: null,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      state.invitations = [invitation, ...state.invitations];
      return jsonResponse(route, { invitation, invitationUrl: `/invite/token-${invitation.id}` });
    }

    if (path.startsWith("/api/organization-invitations/") && path.endsWith("/cancel") && method === "POST") {
      const invitationId = Number(path.split("/").slice(-2, -1)[0]);
      state.invitations = state.invitations.map((invitation) => (invitation.id === invitationId ? { ...invitation, status: "revoked", revokedAt: nowIso() } : invitation));
      const invitation = state.invitations.find((item) => item.id === invitationId) ?? null;
      return jsonResponse(route, { invitation });
    }

    if (path === "/api/pilot/audit-events" && method === "GET") {
      return jsonResponse(route, { events: state.auditEvents });
    }

    if (path === "/api/pilot/attention" && method === "GET") {
      return jsonResponse(route, { reorder: { count: 0 } });
    }

    if (path === "/api/pilot/dashboard" && method === "GET") {
      return jsonResponse(route, {
        summary: {
          weeklyInvoiceSpend: 482.5,
          weeklyInvoiceCount: 4,
          monthlyInvoiceCount: 8,
          monthlyInvoiceSpend: 1120.25,
          invoiceReviewQueueCount: 1,
          inventoryItemCount: 12,
          inventoryLowStockCount: 3,
          inventoryOutOfStockCount: 1,
          inventoryCountNeededCount: 2,
          inventoryMovementCount: 9,
          inventoryReceiptCount: 6,
          inventoryValue: 915.75,
          recentPriceChangeCount: 2,
          inventoryItemsToReorderCount: 4,
        },
        recentInvoices: [],
        recentMovements: [],
        recentPriceChanges: [
          { itemName: "Milk", supplier: "Dairy Co", invoiceDate: "2026-06-21", changePercent: 12.5, status: "Increased" },
        ],
        pendingDraftInvoices: [],
        pendingDraftCountSessions: [],
        pendingDraftReorderPlans: [],
        supplierSpend: [
          { supplier: "Dairy Co", spend: 240.5, invoiceCount: 3 },
          { supplier: "Bakery Ltd", spend: 180.25, invoiceCount: 2 },
        ],
        reorderSuggestions: [],
        workflow: { purchase: "Done", review: "Done", inventory: "Updated", reorder: "Alert", close: "Done", export: "Not ready" },
      });
    }

    const purchaseFlow = state.pilotPurchaseFlow;

    if (path === "/api/pilot/purchases" && method === "GET") {
      if (purchaseFlow) {
        return jsonResponse(route, buildEmptyPurchasesResponse(purchaseFlow));
      }
      return jsonResponse(route, {
        invoices: [
          {
            id: 101,
            organizationId: 42,
            locationId: 7,
            supplierId: 21,
            supplier: { id: 21, organizationId: 42, name: "Dairy Co", normalizedName: "dairy-co", categoryFocus: "Dairy", contactName: "", contactPhone: "", contactEmail: "", orderingNotes: "", notes: "", isActive: true, createdAt: null, updatedAt: null },
            invoiceNumber: "INV-1001",
            invoiceDate: "2026-06-21",
            subtotal: 100,
            tax: 13,
            totalAmount: 113,
            notes: "",
            status: "Completed",
            sourceFileName: "",
            sourceFileType: "",
            sourceFileKey: "",
            extractedText: "",
            extractionStatus: "",
            receivedAt: null,
            receivedByUserId: null,
            createdByUserId: null,
            updatedByUserId: null,
            postedAt: null,
            lineItems: [{ id: 1 }, { id: 2 }],
            createdAt: "2026-06-21T09:00:00.000Z",
            updatedAt: "2026-06-21T09:30:00.000Z",
          },
          {
            id: 102,
            organizationId: 42,
            locationId: 7,
            supplierId: 22,
            supplier: { id: 22, organizationId: 42, name: "Bakery Ltd", normalizedName: "bakery-ltd", categoryFocus: "Bakery", contactName: "", contactPhone: "", contactEmail: "", orderingNotes: "", notes: "", isActive: true, createdAt: null, updatedAt: null },
            invoiceNumber: "INV-1002",
            invoiceDate: "2026-06-22",
            subtotal: 75,
            tax: 9.75,
            totalAmount: 84.75,
            notes: "",
            status: "Draft",
            sourceFileName: "",
            sourceFileType: "",
            sourceFileKey: "",
            extractedText: "",
            extractionStatus: "",
            receivedAt: null,
            receivedByUserId: null,
            createdByUserId: null,
            updatedByUserId: null,
            postedAt: null,
            lineItems: [{ id: 3 }],
            createdAt: "2026-06-22T10:00:00.000Z",
            updatedAt: "2026-06-22T10:15:00.000Z",
          },
        ],
        suppliers: [],
        purchaseLines: [],
        priceChanges: [],
        summary: {
          thisMonthSpend: 197.75,
          uploadsNeedingReview: 1,
          priceChangesFlagged: 2,
          mappedItems: 6,
          exportReady: 1,
          needsMapping: 0,
        },
        exportReadiness: {
          readyForCsv: 1,
          needsReview: 1,
          needsMapping: 0,
          quickBooksFutureOnly: true,
        },
      });
    }

    const menuState = state.menuState;
    if (path === "/api/pilot/inventory/negative-stock" && method === "GET") {
      return jsonResponse(route, { count: 0, posCausedCount: 0, items: [] });
    }

    if (path === "/api/pilot/inventory" && method === "GET") {
      if (purchaseFlow) {
        return jsonResponse(route, buildEmptyInventoryResponse(purchaseFlow));
      }
      if (menuState) {
        return jsonResponse(route, {
          items: menuState.inventory.map((item: any) => ({
            id: item.id,
            organizationId: menuState.organizationId,
            locationId: menuState.locationId,
            supplierId: null,
            name: item.name,
            normalizedName: String(item.name).trim().toLowerCase(),
            category: "Prepared",
            stockUnit: item.stockUnit,
            currentOnHand: 0,
            minQuantity: 0,
            parLevel: 0,
            preferredSupplierName: "",
            latestPurchasePrice: null,
            lastPurchaseUnit: item.stockUnit,
            lastPurchaseConversionFactor: 1,
            lastReceivedAt: null,
            lastCountedAt: null,
            averageDailyUsage: null,
            estimatedCostMethod: "latest_purchase_price",
            active: true,
            notes: "",
            createdByUserId: null,
            updatedByUserId: null,
            createdAt: null,
            updatedAt: null,
          })),
          movements: [],
          countSessions: [],
          reorderPlan: { suggestions: [], groupedBySupplier: [] },
          summary: {},
        });
      }
      // Workspace idle-prefetch is valid for any authenticated customer
      // session, including journeys that never open Inventory. Keep the
      // strict mock explicit while returning a minimal tenant-scoped shape.
      return jsonResponse(route, {
        items: [],
        movements: [],
        countSessions: [],
        reorderPlan: { suggestions: [], groupedBySupplier: [] },
        summary: {},
      });
    }

    if (purchaseFlow && path === "/api/pilot/suppliers" && method === "POST") {
      const supplier = {
        id: purchaseFlow.nextSupplierId++,
        name: String(body.name ?? ""),
        categoryFocus: String(body.categoryFocus ?? "Other"),
        contactName: String(body.contactName ?? ""),
        contactPhone: String(body.contactPhone ?? ""),
        contactEmail: String(body.contactEmail ?? ""),
        orderingNotes: String(body.orderingNotes ?? ""),
        notes: String(body.notes ?? ""),
        isActive: body.isActive !== false,
      };
      purchaseFlow.suppliers = [...purchaseFlow.suppliers, supplier];
      return jsonResponse(route, {
        ...supplier,
        organizationId: 5,
        normalizedName: supplier.name.trim().toLowerCase(),
        inventoryItemCount: 0,
        purchaseInvoiceCount: 0,
        supplierItemMappingCount: 0,
        latestInvoiceDate: null,
        historicalReferenceCount: 0,
        recentInvoices: [],
        recentMappings: [],
      });
    }

    if (purchaseFlow && path === "/api/pilot/inventory/items" && method === "POST") {
      const item = {
        id: purchaseFlow.nextItemId++,
        name: String(body.name ?? ""),
        stockUnit: String(body.stockUnit ?? "each"),
      };
      purchaseFlow.inventoryItems = [...purchaseFlow.inventoryItems, item];
      return jsonResponse(route, {
        id: item.id,
        organizationId: 5,
        locationId: 9,
        supplierId: null,
        name: item.name,
        normalizedName: item.name.trim().toLowerCase(),
        category: String(body.category ?? "Other"),
        stockUnit: item.stockUnit,
        currentOnHand: Number(body.currentOnHand ?? 0),
        minQuantity: Number(body.minQuantity ?? 0),
        parLevel: Number(body.parLevel ?? 0),
        preferredSupplierName: String(body.preferredSupplierName ?? ""),
        latestPurchasePrice: Number(body.latestPurchasePrice ?? 0),
        lastPurchaseUnit: String(body.lastPurchaseUnit ?? "each"),
        lastPurchaseConversionFactor: Number(body.lastPurchaseConversionFactor ?? 1),
        lastReceivedAt: null,
        lastCountedAt: null,
        averageDailyUsage: null,
        estimatedCostMethod: "latest_purchase_price",
        active: Boolean(body.active ?? true),
        notes: String(body.notes ?? ""),
        createdByUserId: 1,
        updatedByUserId: 1,
        createdAt: null,
        updatedAt: null,
      });
    }

    if (purchaseFlow && path === "/api/pilot/purchases/ocr" && method === "POST" && state.ocrOverride) {
      return jsonResponse(route, state.ocrOverride);
    }

    if (purchaseFlow && path === "/api/pilot/purchases/ocr" && method === "POST") {
      return jsonResponse(route, {
        provider: "mock-ocr",
        fileName: "invoice.pdf",
        contentType: "application/pdf",
        rawText: "Exception Foods EX-105\nLettuce 2 head 6.40\nMystery greens 1 case 9.00",
        fields: {
          supplier: { value: "Exception Foods", confidence: 0.99, needsReview: false, evidence: "Exception Foods" },
          invoiceDate: { value: "2026-10-16", confidence: 0.98, needsReview: false },
          invoiceNumber: { value: "EX-105", confidence: 0.99, needsReview: false },
          subtotal: { value: 15.4, confidence: 0.99, needsReview: false },
          tax: { value: 0, confidence: 0.99, needsReview: false },
          total: { value: 15.4, confidence: 0.99, needsReview: false },
        },
        lineItems: [
          { itemName: "Lettuce", originalDescription: "Lettuce", quantity: 2, unit: "head", unitPrice: 3.2, lineTotal: 6.4, confidence: 0.98, needsReview: false, rawSourceLine: "Lettuce 2 head 6.40" },
          { itemName: "Mystery greens", originalDescription: "Mystery greens", quantity: 1, unit: "case", unitPrice: 9, lineTotal: 9, confidence: 0.42, needsReview: true, rawSourceLine: "Mystery greens 1 case 9.00" },
        ],
        warnings: ["Mystery greens needs an inventory mapping."],
        overallConfidence: 0.81,
        needsReview: true,
      });
    }

    if (purchaseFlow && path === "/api/pilot/purchases/invoices" && method === "POST") {
      const invoice = buildMockPurchaseInvoice(purchaseFlow, body, purchaseFlow.nextInvoiceId++);
      purchaseFlow.invoices = [invoice, ...purchaseFlow.invoices.filter((entry) => entry.id !== invoice.id)];
      return jsonResponse(route, invoice);
    }

    if (purchaseFlow && path.startsWith("/api/pilot/purchases/invoices/") && path.endsWith("/preview") && method === "GET") {
      const invoiceId = Number(path.split("/").at(-2));
      const invoice = purchaseFlow.invoices.find((entry) => entry.id === invoiceId) ?? purchaseFlow.invoices[0];
      return jsonResponse(route, {
        invoiceId: invoice?.id ?? invoiceId,
        reviewSummary: { state: "READY", blockers: [], warnings: [], readyToReceive: true, mappedLineCount: invoice?.lineItems?.length ?? 0, lineCount: invoice?.lineItems?.length ?? 0 },
        mutatesInventory: false,
        lines: (invoice?.lineItems ?? []).map((line: any) => ({
          lineId: line.id,
          description: line.description,
          inventoryItemId: line.inventoryItemId,
          inventoryItemName: line.description,
          unit: line.inventoryUnit ?? "each",
          quantityDelta: Number(line.quantity ?? 0) * Number(line.conversionFactor ?? 1),
          currentOnHand: 0,
          afterOnHand: Number(line.quantity ?? 0) * Number(line.conversionFactor ?? 1),
          averageUnitCostBefore: null,
          averageUnitCostAfter: Number(line.unitPrice ?? 0),
          receiptUnitCost: Number(line.unitPrice ?? 0),
          priceChangePercent: null,
        })),
      });
    }

    if (purchaseFlow && path.startsWith("/api/pilot/purchases/invoices/") && method === "PATCH") {
      const invoiceId = Number(path.split("/").at(-1));
      const index = purchaseFlow.invoices.findIndex((entry) => entry.id === invoiceId);
      const existingInvoice = index >= 0 ? purchaseFlow.invoices[index] : null;
      const invoice = buildMockPurchaseInvoice(purchaseFlow, body, invoiceId, existingInvoice?.lineItems ?? []);
      const nextInvoices = [...purchaseFlow.invoices.filter((entry) => entry.id !== invoice.id)];
      purchaseFlow.invoices = [invoice, ...nextInvoices];
      return jsonResponse(route, invoice);
    }

    if (purchaseFlow && path.endsWith("/receive") && path.startsWith("/api/pilot/purchases/invoices/") && method === "POST") {
      const invoiceId = Number(path.split("/").at(-2));
      const invoice = purchaseFlow.invoices.find((entry) => entry.id === invoiceId) ?? purchaseFlow.invoices[0];
      return jsonResponse(route, {
        ...invoice,
        status: "Completed",
        receivedAt: nowIso(),
      });
    }

    if (menuState && path === "/api/pilot/inventory" && method === "GET") {
      return jsonResponse(route, {
        items: menuState.inventory.map((item: any) => ({
          id: item.id,
          organizationId: menuState.organizationId,
          locationId: menuState.locationId,
          supplierId: null,
          name: item.name,
          normalizedName: String(item.name).trim().toLowerCase(),
          category: "Prepared",
          stockUnit: item.stockUnit,
          currentOnHand: 0,
          minQuantity: 0,
          parLevel: 0,
          preferredSupplierName: "",
          latestPurchasePrice: null,
          lastPurchaseUnit: item.stockUnit,
          lastPurchaseConversionFactor: 1,
          lastReceivedAt: null,
          lastCountedAt: null,
          averageDailyUsage: null,
          estimatedCostMethod: "latest_purchase_price",
          active: true,
          notes: "",
          createdByUserId: null,
          updatedByUserId: null,
          createdAt: null,
          updatedAt: null,
        })),
        movements: [],
        countSessions: [],
        reorderPlan: { suggestions: [], groupedBySupplier: [] },
        summary: {},
      });
    }

    if (path === "/api/organizations/current" && method === "GET") {
      if (!state.currentOrganization) {
        return jsonResponse(route, { error: "Organization not found." }, 404);
      }
      return jsonResponse(route, {
        organization: state.currentOrganization,
        restaurantLocations: [{ id: 7, name: "Main Dining Room", city: "Toronto", region: "ON" }],
        currentLocation: { id: 7, name: "Main Dining Room" },
        membershipRole: "owner",
        enabledModuleKeys: state.session?.enabledModuleKeys ?? [],
      });
    }

    if (path === "/api/imports/organizations/42/jobs" && method === "GET") {
      return jsonResponse(route, { jobs: state.importJobs });
    }

    if (path.startsWith("/api/imports/jobs/") && method === "GET") {
      return jsonResponse(route, { job: state.importJob ?? createImportJob() });
    }

    if (path === "/api/imports/jobs" && method === "POST") {
      const job = state.importJob ?? createImportJob();
      state.importJob = { ...job, status: "UPLOADED" };
      state.importJobs = [state.importJob];
      return jsonResponse(route, { job: state.importJob });
    }

    if (path.endsWith("/mapping") && method === "POST") {
      state.importJob = { ...(state.importJob ?? createImportJob()), status: "MAPPING_REQUIRED" };
      return jsonResponse(route, { job: state.importJob });
    }

    if (path.endsWith("/preview") && method === "POST") {
      state.importJob = { ...(state.importJob ?? createImportJob()), status: "READY_FOR_PREVIEW", previewRowCount: 1, blockedRowCount: 0, warningCount: 0 };
      return jsonResponse(route, { job: state.importJob });
    }

    if (path.endsWith("/approve") && method === "POST") {
      state.importJob = { ...(state.importJob ?? createImportJob()), status: "APPROVED" };
      return jsonResponse(route, { job: state.importJob });
    }

    if (path.endsWith("/execute") && method === "POST") {
      state.importJob = { ...(state.importJob ?? createImportJob()), status: "COMPLETED" };
      return jsonResponse(route, { job: state.importJob });
    }

    if (path.endsWith("/rollback") && method === "POST") {
      state.importJob = { ...(state.importJob ?? createImportJob()), status: "ROLLED_BACK" };
      return jsonResponse(route, { job: state.importJob });
    }

    if (path === "/api/platform/setup/organizations" && method === "GET") {
      const organization = state.currentOrganization ?? makeOrganization();
      return jsonResponse(route, { organizations: [{ organization, checklist: { ownerCount: 1, locationCount: 1, setupFeeStatus: organization.setupFeeStatus ?? "confirmed", setupStatus: organization.setupStatus, subscriptionStatus: organization.subscriptionStatus, launchBlockers: [], missingModules: [], squareRequired: true, squareComplete: true, customerApproved: organization.lifecycleStatus === "ACTIVE", readyForActivation: organization.lifecycleStatus !== "ACTIVE" } }] });
    }

    if (path.startsWith("/api/platform/setup/organizations/") && method === "GET") {
      const organization = state.currentOrganization ?? makeOrganization();
      return jsonResponse(route, {
        organization,
        checklist: {
          ownerCount: 1,
          locationCount: 1,
          setupFeeStatus: organization.setupFeeStatus ?? "confirmed",
          setupStatus: organization.setupStatus,
          subscriptionStatus: organization.subscriptionStatus,
          launchBlockers: [],
          missingModules: [],
          squareRequired: true,
          squareComplete: true,
          customerApproved: organization.lifecycleStatus === "ACTIVE",
          readyForActivation: organization.lifecycleStatus !== "ACTIVE",
        },
        locations: [{ id: 7, name: "Main Dining Room", city: "Toronto" }],
        modules: [
          { moduleKey: "PURCHASES", status: "ENABLED" },
          { moduleKey: "INVENTORY", status: "ENABLED" },
          { moduleKey: "REPORTING", status: "READY_FOR_REVIEW" },
        ],
        memberships: [{ userEmail: "owner@example.com", role: "owner" }],
        configuration: { currentVersion: { configurationJson: { dashboardLayouts: { owner: { layoutKey: "owner", widgets: ["dashboard", "imports"] } }, customFields: { supplier: [] }, launchBlockers: [], imports: [], square: {} } } },
        auditEvents: state.auditEvents,
        platformRole: "setup_admin",
      });
    }

    if (path.endsWith("/template") && method === "POST") {
      state.currentOrganization = { ...(state.currentOrganization ?? makeOrganization()), setupTemplateKey: String(body.templateKey ?? "GENERIC_RESTAURANT") };
      return jsonResponse(route, { organization: state.currentOrganization, checklist: { ownerCount: 1, locationCount: 1, setupFeeStatus: "confirmed", setupStatus: state.currentOrganization.setupStatus, subscriptionStatus: state.currentOrganization.subscriptionStatus, launchBlockers: [], missingModules: [], squareRequired: true, squareComplete: true, customerApproved: false, readyForActivation: true }, locations: [], modules: [], memberships: [], configuration: { currentVersion: { configurationJson: {} } }, auditEvents: state.auditEvents, platformRole: "setup_admin" });
    }

    if (path.endsWith("/modules") && method === "POST") {
      return jsonResponse(route, { organization: state.currentOrganization ?? makeOrganization(), checklist: { ownerCount: 1, locationCount: 1, setupFeeStatus: "confirmed", setupStatus: "CUSTOMER_REVIEW", subscriptionStatus: "SETUP_PAID", launchBlockers: [], missingModules: [], squareRequired: true, squareComplete: true, customerApproved: false, readyForActivation: true }, locations: [], modules: body.modules ?? [], memberships: [], configuration: { currentVersion: { configurationJson: {} } }, auditEvents: state.auditEvents, platformRole: "setup_admin" });
    }

    if (path.endsWith("/locations") && method === "POST") {
      return jsonResponse(route, { organization: state.currentOrganization ?? makeOrganization(), checklist: { ownerCount: 1, locationCount: 1, setupFeeStatus: "confirmed", setupStatus: "CUSTOMER_REVIEW", subscriptionStatus: "SETUP_PAID", launchBlockers: [], missingModules: [], squareRequired: true, squareComplete: true, customerApproved: false, readyForActivation: true }, locations: body.locations ?? [], modules: [], memberships: [], configuration: { currentVersion: { configurationJson: {} } }, auditEvents: state.auditEvents, platformRole: "setup_admin" });
    }

    if (path.endsWith("/dashboard-layout") && method === "POST") {
      return jsonResponse(route, { organization: state.currentOrganization ?? makeOrganization(), checklist: { ownerCount: 1, locationCount: 1, setupFeeStatus: "confirmed", setupStatus: "CUSTOMER_REVIEW", subscriptionStatus: "SETUP_PAID", launchBlockers: [], missingModules: [], squareRequired: true, squareComplete: true, customerApproved: false, readyForActivation: true }, locations: [], modules: [], memberships: [], configuration: { currentVersion: { configurationJson: { dashboardLayouts: body } } }, auditEvents: state.auditEvents, platformRole: "setup_admin" });
    }

    if (path.endsWith("/custom-fields") && method === "POST") {
      return jsonResponse(route, { organization: state.currentOrganization ?? makeOrganization(), checklist: { ownerCount: 1, locationCount: 1, setupFeeStatus: "confirmed", setupStatus: "CUSTOMER_REVIEW", subscriptionStatus: "SETUP_PAID", launchBlockers: [], missingModules: [], squareRequired: true, squareComplete: true, customerApproved: false, readyForActivation: true }, locations: [], modules: [], memberships: [], configuration: { currentVersion: { configurationJson: { customFields: body.fields } } }, auditEvents: state.auditEvents, platformRole: "setup_admin" });
    }

    if (path.endsWith("/blockers") && method === "POST") {
      return jsonResponse(route, { organization: state.currentOrganization ?? makeOrganization(), checklist: { ownerCount: 1, locationCount: 1, setupFeeStatus: "confirmed", setupStatus: "CUSTOMER_REVIEW", subscriptionStatus: "SETUP_PAID", launchBlockers: body.blockers ?? [], missingModules: [], squareRequired: true, squareComplete: true, customerApproved: false, readyForActivation: true }, locations: [], modules: [], memberships: [], configuration: { currentVersion: { configurationJson: { launchBlockers: body.blockers } } }, auditEvents: state.auditEvents, platformRole: "setup_admin" });
    }

    if (path.endsWith("/notes") && method === "POST") {
      return jsonResponse(route, { organization: state.currentOrganization ?? makeOrganization(), checklist: { ownerCount: 1, locationCount: 1, setupFeeStatus: "confirmed", setupStatus: "CUSTOMER_REVIEW", subscriptionStatus: "SETUP_PAID", launchBlockers: [], missingModules: [], squareRequired: true, squareComplete: true, customerApproved: false, readyForActivation: true }, locations: [], modules: [], memberships: [], configuration: { currentVersion: { configurationJson: { internalNotes: body.notes } } }, auditEvents: state.auditEvents, platformRole: "setup_admin" });
    }

    if (path.endsWith("/imports") && method === "POST" && path.includes("/platform/setup/organizations/")) {
      return jsonResponse(route, { organization: state.currentOrganization ?? makeOrganization(), checklist: { ownerCount: 1, locationCount: 1, setupFeeStatus: "confirmed", setupStatus: "CUSTOMER_REVIEW", subscriptionStatus: "SETUP_PAID", launchBlockers: [], missingModules: [], squareRequired: true, squareComplete: true, customerApproved: false, readyForActivation: true }, locations: [], modules: [], memberships: [], configuration: { currentVersion: { configurationJson: { imports: body.imports } } }, auditEvents: state.auditEvents, platformRole: "setup_admin" });
    }

    if (path.endsWith("/square") && method === "POST" && path.includes("/platform/setup/organizations/")) {
      return jsonResponse(route, { organization: state.currentOrganization ?? makeOrganization(), checklist: { ownerCount: 1, locationCount: 1, setupFeeStatus: "confirmed", setupStatus: "CUSTOMER_REVIEW", subscriptionStatus: "SETUP_PAID", launchBlockers: [], missingModules: [], squareRequired: true, squareComplete: true, customerApproved: false, readyForActivation: true }, locations: [], modules: [], memberships: [], configuration: { currentVersion: { configurationJson: { square: body.square } } }, auditEvents: state.auditEvents, platformRole: "setup_admin" });
    }

    if (path.endsWith("/review") && method === "POST") {
      state.currentOrganization = { ...(state.currentOrganization ?? makeOrganization()), lifecycleStatus: "READY_FOR_REVIEW", setupStatus: "CUSTOMER_REVIEW" };
      return jsonResponse(route, { organization: state.currentOrganization, checklist: { ownerCount: 1, locationCount: 1, setupFeeStatus: "confirmed", setupStatus: "CUSTOMER_REVIEW", subscriptionStatus: "SETUP_PAID", launchBlockers: [], missingModules: [], squareRequired: true, squareComplete: true, customerApproved: true, readyForActivation: true }, locations: [], modules: [], memberships: [], configuration: { currentVersion: { configurationJson: {} } }, auditEvents: state.auditEvents, platformRole: "setup_admin" });
    }

    if (path.endsWith("/review/approve") && method === "POST") {
      state.currentOrganization = { ...(state.currentOrganization ?? makeOrganization()), lifecycleStatus: "READY_FOR_REVIEW", setupStatus: "COMPLETE" };
      return jsonResponse(route, { organization: state.currentOrganization, checklist: { ownerCount: 1, locationCount: 1, setupFeeStatus: "confirmed", setupStatus: "COMPLETE", subscriptionStatus: "SETUP_PAID", launchBlockers: [], missingModules: [], squareRequired: true, squareComplete: true, customerApproved: true, readyForActivation: true }, locations: [], modules: [], memberships: [], configuration: { currentVersion: { configurationJson: {} } }, auditEvents: state.auditEvents, platformRole: "setup_admin" });
    }

    if (path.endsWith("/activate") && method === "POST") {
      state.currentOrganization = { ...(state.currentOrganization ?? makeOrganization()), lifecycleStatus: "ACTIVE", setupStatus: "COMPLETE", subscriptionStatus: "ACTIVE" };
      return jsonResponse(route, { organization: state.currentOrganization, checklist: { ownerCount: 1, locationCount: 1, setupFeeStatus: "confirmed", setupStatus: "COMPLETE", subscriptionStatus: "ACTIVE", launchBlockers: [], missingModules: [], squareRequired: true, squareComplete: true, customerApproved: true, readyForActivation: false }, locations: [], modules: [], memberships: [], configuration: { currentVersion: { configurationJson: {} } }, auditEvents: state.auditEvents, platformRole: "setup_admin" });
    }

    if (path === "/api/platform/support/grants" && method === "GET") {
      return jsonResponse(route, { grants: state.supportGrants });
    }

    if (path === "/api/platform/support/grants" && method === "POST") {
      const grant = {
        id: state.supportGrants.length + 1,
        organizationId: Number(body.organizationId ?? 42),
        organizationName: "Demo Bistro",
        supportUserId: 9,
        supportUserEmail: String(body.supportUserEmail ?? "support@example.com"),
        requestedByUserId: 1,
        approvedByUserId: 1,
        reason: String(body.reason ?? ""),
        caseReference: String(body.caseReference ?? ""),
        status: "active",
        startsAt: body.startsAt ?? null,
        expiresAt: body.expiresAt ?? null,
        revokedAt: null,
        visibleInUi: true,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      state.supportGrants = [grant, ...state.supportGrants];
      return jsonResponse(route, { grant });
    }

    if (path.startsWith("/api/platform/support/grants/") && path.endsWith("/revoke") && method === "POST") {
      const grantId = Number(path.split("/").slice(-2, -1)[0]);
      state.supportGrants = state.supportGrants.map((grant) => (grant.id === grantId ? { ...grant, status: "revoked", revokedAt: nowIso() } : grant));
      const grant = state.supportGrants.find((item) => item.id === grantId) ?? null;
      return jsonResponse(route, { grant });
    }

    if (path === "/api/pilot/pos/location-status" && method === "GET") {
      const conn = state.squareConnection as { status?: string; locations?: Array<{ mappings: Array<{ restaurantLocationId: number }> }> } | null;
      const locationId = Number(url.searchParams.get("locationId"));
      const on = conn?.status === "connected" && (conn.locations ?? []).some((l) => l.mappings.some((m) => m.restaurantLocationId === locationId));
      return jsonResponse(route, { locationId, activeProviders: on ? ["square"] : [], status: on ? "square" : "unconnected", canManage: true });
    }

    if (path === "/api/integrations/square/status" && method === "GET") {
      return jsonResponse(route, { connection: state.squareConnection });
    }

    if (path === "/api/integrations/clover/status" && method === "GET") {
      return jsonResponse(route, { enabled: true, connection: { status: "disconnected", environment: "sandbox", region: "north_america" } });
    }

    if (path === "/api/integrations/square/disconnect" && method === "POST") {
      state.squareConnection = { ...(state.squareConnection ?? {}), status: "disconnected", syncStatus: "idle" };
      return jsonResponse(route, { connection: state.squareConnection });
    }

    if (path === "/api/integrations/square/locations/sync" && method === "POST") {
      state.squareConnection = {
        ...(state.squareConnection ?? {}),
        locations: [
          {
            id: 1,
            squareLocationId: "S1",
            name: "Square Location 1",
            status: "active",
            rawPayload: { id: "S1" },
            mappings: [],
          },
        ],
        locationCount: 1,
        lastSyncAt: nowIso(),
        syncStatus: "completed",
      };
      return jsonResponse(route, { connection: state.squareConnection, job: { id: 1, jobType: "locations_sync", status: "completed", requestedAt: nowIso(), startedAt: nowIso(), completedAt: nowIso(), errorMessage: "", cursorJson: {} } });
    }

    if (path === "/api/integrations/square/catalog/sync" && method === "POST") {
      state.squareConnection = {
        ...(state.squareConnection ?? {}),
        catalogObjects: [
          {
            id: 1,
            squareObjectId: "ITEM-1",
            objectType: "ITEM",
            version: 1,
            isDeleted: false,
            rawPayload: { id: "ITEM-1" },
            mappings: [],
          },
        ],
        catalogCount: 1,
        lastSyncAt: nowIso(),
        syncStatus: "completed",
      };
      return jsonResponse(route, { connection: state.squareConnection, job: { id: 2, jobType: "catalog_sync", status: "completed", requestedAt: nowIso(), startedAt: nowIso(), completedAt: nowIso(), errorMessage: "", cursorJson: {} } });
    }

    if (path === "/api/integrations/square/orders/sync" && method === "POST") {
      state.squareConnection = {
        ...(state.squareConnection ?? {}),
        orders: [
          {
            id: 1,
            squareOrderId: "ORDER-1",
            squareLocationId: "S1",
            restaurantLocationId: 7,
            orderState: "COMPLETED",
            currency: "CAD",
            grossAmount: 100,
            discountAmount: 0,
            taxAmount: 13,
            tipAmount: 12,
            refundAmount: 0,
            netAmount: 125,
            itemQuantity: 2,
            lineCount: 1,
            orderedAt: nowIso(),
            closedAt: nowIso(),
            cancelledAt: null,
            refundedAt: null,
            isDeleted: false,
            rawPayload: { id: "ORDER-1" },
            lines: [
              {
                id: 1,
                lineUid: "line-1",
                lineIndex: 0,
                squareItemVariationId: "VAR-1",
                name: "Latte",
                quantity: 2,
                grossAmount: 100,
                discountAmount: 0,
                taxAmount: 13,
                tipAmount: 12,
                netAmount: 125,
                rawPayload: {},
              },
            ],
          },
        ],
        dailySales: [
          {
            id: 1,
            squareLocationId: "S1",
            restaurantLocationId: 7,
            saleDate: nowIso().slice(0, 10),
            currency: "CAD",
            grossAmount: 100,
            discountAmount: 0,
            taxAmount: 13,
            tipAmount: 12,
            refundAmount: 0,
            netAmount: 125,
            orderCount: 1,
            cancelledOrderCount: 0,
            rawPayload: {},
          },
        ],
        orderCount: 1,
        dailySalesCount: 1,
        lastSyncAt: nowIso(),
        syncStatus: "completed",
      };
      return jsonResponse(route, { connection: state.squareConnection, job: { id: 3, jobType: "orders_sync", status: "completed", requestedAt: nowIso(), startedAt: nowIso(), completedAt: nowIso(), errorMessage: "", cursorJson: {} } });
    }

    if (path === "/api/integrations/square/location-mappings" && method === "POST") {
      return jsonResponse(route, { connection: state.squareConnection });
    }

    if (path === "/api/integrations/square/catalog/mappings" && method === "POST") {
      const catalogObjectId = Number(body.squareCatalogObjectId ?? 0);
      const entityId = String(body.flowtallyEntityId ?? "");
      const mapping = {
        id: 1,
        squareCatalogObjectId: catalogObjectId,
        squareObjectId: "VAR-1",
        squareObjectType: "ITEM_VARIATION",
        squareObjectName: "Classic Cheeseburger - Regular",
        squareItemName: "Classic Cheeseburger",
        mappingType: "menu_item",
        flowtallyEntityType: "menu_item",
        flowtallyEntityId: entityId,
        status: "mapped",
        mappedByUserId: 1,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      state.squareCatalogMappings = {
        connection: state.squareConnection,
        menuItems: [
          { id: 11, organizationId: 42, locationId: 7, recipeId: 21, name: "Classic Cheeseburger", normalizedName: "classic cheeseburger", category: "Burgers", sellingPrice: 18, active: true, notes: "", createdAt: nowIso(), updatedAt: nowIso() },
        ],
        mappings: [mapping],
        unmappedVariations: [],
        mappingCoverage: { mappedVariationCount: 1, totalVariationCount: 1, mappedPercent: 100 },
      };
      if (state.squareUsage) {
        state.squareUsage = {
          ...state.squareUsage,
          mappings: [mapping],
          unmappedVariations: [],
          mappingCoverage: { mappedVariationCount: 1, totalVariationCount: 1, mappedPercent: 100 },
          usage: {
            ...state.squareUsage.usage,
            mappingCoverage: { mappedVariationCount: 1, totalVariationCount: 1, mappedPercent: 100 },
            coverage: {
              ...state.squareUsage.usage.coverage,
              mappedVariationCount: 1,
              mappedSalesCoveragePercent: 100,
            },
          },
        };
      }
      return jsonResponse(route, { connection: state.squareConnection });
    }

    if (path === "/api/integrations/square/catalog/mappings" && method === "GET") {
      return jsonResponse(
        route,
        state.squareCatalogMappings ?? {
          connection: state.squareConnection,
          menuItems: [
            { id: 11, organizationId: 42, locationId: 7, recipeId: 21, name: "Classic Cheeseburger", normalizedName: "classic cheeseburger", category: "Burgers", sellingPrice: 18, active: true, notes: "", createdAt: nowIso(), updatedAt: nowIso() },
          ],
          mappings: [],
          unmappedVariations: [
            {
              id: 1,
              squareCatalogObjectId: 501,
              squareObjectId: "VAR-1",
              squareObjectType: "ITEM_VARIATION",
              squareObjectName: "Classic Cheeseburger - Regular",
              squareItemName: "Classic Cheeseburger",
              isDeleted: false,
              soldUnits: 10,
              suggestedMenuItemId: 11,
              suggestedMenuItemName: "Classic Cheeseburger",
              mapping: null,
            },
          ],
          mappingCoverage: { mappedVariationCount: 0, totalVariationCount: 1, mappedPercent: 0 },
        },
      );
    }

    if (path === "/api/integrations/square/catalog/mappings/1" && method === "DELETE") {
      if (state.squareCatalogMappings) {
        const removedMapping = state.squareCatalogMappings.mappings?.[0] ?? null;
        state.squareCatalogMappings = {
          ...state.squareCatalogMappings,
          mappings: [],
          unmappedVariations: removedMapping
            ? [
                {
                  id: removedMapping.squareCatalogObjectId,
                  squareCatalogObjectId: removedMapping.squareCatalogObjectId,
                  squareObjectId: removedMapping.squareObjectId,
                  squareObjectType: removedMapping.squareObjectType,
                  squareObjectName: removedMapping.squareObjectName,
                  squareItemName: removedMapping.squareItemName,
                  isDeleted: false,
                  soldUnits: 10,
                  suggestedMenuItemId: 11,
                  suggestedMenuItemName: "Classic Cheeseburger",
                  mapping: null,
                },
              ]
            : [],
          mappingCoverage: { mappedVariationCount: 0, totalVariationCount: 1, mappedPercent: 0 },
        };
      }
      if (state.squareUsage) {
        state.squareUsage = {
          ...state.squareUsage,
          mappings: [],
          unmappedVariations: state.squareUsage.unmappedVariations?.length ? state.squareUsage.unmappedVariations : state.squareUsage.mappings ?? [],
          mappingCoverage: { mappedVariationCount: 0, totalVariationCount: 1, mappedPercent: 0 },
          usage: {
            ...state.squareUsage.usage,
            coverage: {
              ...state.squareUsage.usage.coverage,
              mappedVariationCount: 0,
              mappedSalesCoveragePercent: 0,
            },
          },
        };
      }
      return jsonResponse(route, { connection: state.squareConnection });
    }

    // Backend without the provider-neutral route (#439): the Usage tab falls back to the legacy Square report.
    if (path === "/api/pilot/usage-variance" && method === "GET") {
      return jsonResponse(route, { error: "Not found" }, 404);
    }

    if (path === "/api/integrations/square/usage" && method === "GET") {
      return jsonResponse(
        route,
        state.squareUsage ?? {
          connection: state.squareConnection,
          menuItems: [
            { id: 11, organizationId: 42, locationId: 7, recipeId: 21, name: "Classic Cheeseburger", normalizedName: "classic cheeseburger", category: "Burgers", sellingPrice: 18, active: true, notes: "", createdAt: nowIso(), updatedAt: nowIso() },
          ],
          mappings: [
            { id: 1, squareCatalogObjectId: 501, squareObjectId: "VAR-1", squareObjectType: "ITEM_VARIATION", squareObjectName: "Classic Cheeseburger - Regular", squareItemName: "Classic Cheeseburger", mappingType: "menu_item", flowtallyEntityType: "menu_item", flowtallyEntityId: "11", status: "mapped", mappedByUserId: 1, createdAt: nowIso(), updatedAt: nowIso() },
          ],
          unmappedVariations: [],
          mappingCoverage: { mappedVariationCount: 1, totalVariationCount: 1, mappedPercent: 100 },
          usage: {
            organizationId: 42,
            locationId: 7,
            period: { startAt: nowIso(), endAt: nowIso() },
            coverage: {
              totalSoldUnits: 10,
              mappedSoldUnits: 10,
              calculableSoldUnits: 10,
              excludedUnmappedUnits: 0,
              excludedIncompleteUnits: 0,
              excludedCancelledUnits: 0,
              mappedSalesCoveragePercent: 100,
              calculableSalesCoveragePercent: 100,
              mappedVariationCount: 1,
              unmappedVariationCount: 0,
            },
            ingredientUsage: [
              {
                inventoryItemId: 201,
                inventoryItemName: "Beef",
                unit: "kg",
                currentOnHand: 20,
                theoreticalUsage: 1.8,
                soldMenuUnits: 10,
                contributingMenuItems: [
                  { menuItemId: 11, menuItemName: "Classic Cheeseburger", soldUnits: 10, theoreticalUsage: 1.8, recipeId: 21, recipeYield: 1 },
                ],
                mappingStatus: "complete",
                actualUsage: 2.1,
                actualUsageBasis: {
                  available: true,
                  warnings: [],
                  openingQuantity: 21.6,
                  openingCountSessionId: 1,
                  openingCountCompletedAt: nowIso(),
                  closingQuantity: 19.5,
                  closingCountSessionId: 2,
                  closingCountCompletedAt: nowIso(),
                  movementNet: 0,
                  actualUsage: 2.1,
                },
                discrepancy: 0.3,
                discrepancyPercent: 16.7,
                warnings: [],
              },
            ],
            totals: { theoreticalUsage: 1.8, actualUsage: 2.1, discrepancy: 0.3, discrepancyPercent: 16.7 },
            contributingMenuItems: [
              { menuItemId: 11, menuItemName: "Classic Cheeseburger", soldUnits: 10, recipeYield: 1, recipeYieldUnit: "servings", warnings: [] },
            ],
            unmappedVariations: [],
            warnings: [],
          },
        },
      );
    }

    if (path === "/api/organizations/current" && method === "GET") {
      return jsonResponse(route, {
        organization: state.currentOrganization ?? makeOrganization(),
        restaurantLocations: [{ id: 7, name: "Main Dining Room", city: "Toronto", region: "ON" }],
        currentLocation: { id: 7, name: "Main Dining Room" },
        membershipRole: "owner",
      });
    }

    throw new Error(`Unhandled API route: ${method} ${path}`);
  });
}

test("anonymous demo access stays open to the public demo", async ({ page }) => {
  await page.goto("/demo/cafe/purchases", { waitUntil: "domcontentloaded" });
  await expect(page).toHaveURL(/\/demo\/cafe\/purchases/);
  await expect(page.locator("main")).toContainText("Purchases");
});

test("local browser journeys do not request Google Analytics", async ({ page }) => {
  const analyticsRequests: string[] = [];
  await page.route(/googletagmanager\.com|google-analytics\.com/i, async (route) => {
    analyticsRequests.push(route.request().url());
    await route.abort();
  });

  await page.goto("/demo/cafe/purchases", { waitUntil: "domcontentloaded" });
  await page.goto("/auth/google/complete", { waitUntil: "domcontentloaded" });

  expect(analyticsRequests).toHaveLength(0);
});

test("google login buttons launch the API start endpoint from the configured API origin", async ({ page }) => {
  const expectedApiOrigin = (
    process.env.VITE_FLOWTALLY_API_BASE_URL ?? process.env.VITE_PILOT_API_BASE_URL ?? "http://127.0.0.1:4173"
  ).replace(/\/+$/, "");
  let requestUrl = "";

  await page.route("**/api/auth/google/start**", async (route) => {
    requestUrl = route.request().url();
    await route.fulfill({ status: 200, contentType: "text/plain", body: "ok" });
  });

  const requestPromise = page.waitForRequest((request) => request.url().includes("/api/auth/google/start?purpose=login"));
  await page.goto("/auth/google/complete?status=error&message=Session%20expired.", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Try Google again" }).click();
  const request = await requestPromise;

  expect(request.url()).toBe(requestUrl);
  expect(new URL(request.url()).origin).toBe(expectedApiOrigin);
  expect(new URL(request.url()).pathname).toBe("/api/auth/google/start");
  expect(new URL(request.url()).searchParams.get("purpose")).toBe("login");
});

test("unauthenticated app visitors land on the commercial Google login page without seed credentials", async ({ page }) => {
  const expectedApiOrigin = (
    process.env.VITE_FLOWTALLY_API_BASE_URL ?? process.env.VITE_PILOT_API_BASE_URL ?? "http://127.0.0.1:4173"
  ).replace(/\/+$/, "");
  let requestUrl = "";

  await page.route("**/api/auth/google/start**", async (route) => {
    requestUrl = route.request().url();
    await route.fulfill({ status: 200, contentType: "text/plain", body: "ok" });
  });

  const requestPromise = page.waitForRequest((request) => request.url().includes("/api/auth/google/start?purpose=login"));
  await page.goto("/app/purchases", { waitUntil: "domcontentloaded" });
  await expect(page).toHaveURL(/\/app\/login/);
  await expect(page.getByRole("heading", { name: "Sign in to Flowtally" })).toBeVisible();
  await expect(page.getByText("owner@flowtally.local")).not.toBeVisible();
  await page.getByRole("button", { name: "Continue with Google" }).click();
  const request = await requestPromise;

  expect(request.url()).toBe(requestUrl);
  expect(new URL(request.url()).origin).toBe(expectedApiOrigin);
  expect(new URL(request.url()).pathname).toBe("/api/auth/google/start");
  expect(new URL(request.url()).searchParams.get("purpose")).toBe("login");
});

test("active customer Google sign-in returns into the app dashboard", async ({ page }) => {
  const organization = makeOrganization({
    id: 5,
    name: "Starter Cafe",
    lifecycleStatus: "ACTIVE",
    setupStatus: "COMPLETE",
    subscriptionStatus: "ACTIVE",
    isProspect: false,
  });
  const state: MockState = {
    session: makeActiveOwnerSession({
      currentOrganizationId: organization.id,
      currentLocationId: 7,
      organizations: [{ organization, membershipRole: "owner", selected: true }],
    }),
    csrfToken: "csrf-token",
    currentOrganization: organization,
    invitations: [],
    auditEvents: [],
    supportGrants: [],
    squareConnection: null,
    importJobs: [],
    importJob: null,
  };
  await installMockApi(page, state);

  await page.goto("/auth/google/complete", { waitUntil: "domcontentloaded" });
  await expect(page).toHaveURL(/\/app\/dashboard/);
  await expect(page.locator("h1")).toHaveText("Dashboard");
});

test("successful logout stays on the login page after session initialization", async ({ page }) => {
  const organization = makeOrganization({ id: 5, name: "Starter Cafe", lifecycleStatus: "ACTIVE", setupStatus: "COMPLETE", subscriptionStatus: "ACTIVE", isProspect: false });
  const state: MockState = {
    session: makeActiveOwnerSession({ currentOrganizationId: organization.id, currentLocationId: 7, organizations: [{ organization, membershipRole: "owner", selected: true }] }),
    csrfToken: "csrf-token", currentOrganization: organization, invitations: [], auditEvents: [], supportGrants: [], squareConnection: null, importJobs: [], importJob: null,
  };
  await installMockApi(page, state);
  await page.goto("/app/dashboard", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Open account menu" }).last().click();
  await page.getByRole("menu").getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/app\/login/);
  await expect(page.getByRole("heading", { name: "Sign in to Flowtally" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue with Google" })).toBeVisible();
  await expect(page).not.toHaveURL(/\/app\/dashboard/);
});

test("mocked Google registration walks a prospect into onboarding", async ({ page }) => {
  const state: MockState = {
    session: makeProspectSession(),
    csrfToken: "csrf-token",
    currentOrganization: null,
    invitations: [],
    auditEvents: [],
    supportGrants: [],
    squareConnection: null,
    importJobs: [],
    importJob: null,
  };
  await installMockApi(page, state);

  await page.goto("/auth/google/complete", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Request Flowtally access" })).toBeVisible();
  await page.getByLabel("Restaurant name").fill("Demo Bistro");
  await page.getByLabel("Location name").fill("Main Dining Room");
  await page.getByRole("button", { name: "Request setup" }).click();
  await expect(page.getByText("Logged-in prospect", { exact: true })).toBeVisible();
  await expect(page.getByText("Welcome back, owner@example.com")).toBeVisible();
});

test("existing Google prospect sessions resume the workspace instead of recreating it", async ({ page }) => {
  const existingOrganization = makeOrganization({
    id: 77,
    name: "Prospect Cafe",
    lifecycleStatus: "ONBOARDING",
    setupStatus: "INTAKE",
    subscriptionStatus: "NONE",
    isProspect: true,
  });
  const state: MockState = {
    session: makeProspectSession({
      organizations: [
        {
          organization: existingOrganization,
          membershipRole: "owner",
          selected: false,
        },
      ],
    }),
    csrfToken: "csrf-token",
    currentOrganization: existingOrganization,
    invitations: [],
    auditEvents: [],
    supportGrants: [],
    squareConnection: null,
    importJobs: [],
    importJob: null,
  };
  await installMockApi(page, state);

  await page.goto("/auth/google/complete", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Customer setup" })).toBeVisible();
  await expect(page.getByText("Logged-in prospect", { exact: true })).toBeVisible();
  await expect(page.getByText(/Prospect Cafe/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Request Flowtally access" })).not.toBeVisible();
});

test("authenticated menu costing page loads live pricing data", async ({ page }) => {
  const organization = makeOrganization({
    id: 42,
    name: "Menu Costing Cafe",
  });
  const session = makeActiveOwnerSession({
    currentOrganizationId: organization.id,
    currentLocationId: 7,
    enabledModuleKeys: ["MENU_COSTING"],
    organizations: [{ organization, membershipRole: "owner", selected: true }],
  });

  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const path = url.pathname;

    if (path === "/api/auth/me" && method === "GET") {
      return jsonResponse(route, session);
    }
    if (path === "/api/auth/csrf" && method === "GET") {
      return jsonResponse(route, { csrfToken: "csrf-token" });
    }
    if (path === "/api/organizations/current" && method === "GET") {
      return jsonResponse(route, {
        organization,
        restaurantLocations: [{ id: 7, name: "Line Kitchen", city: "Toronto", region: "ON" }],
        currentLocation: { id: 7, name: "Line Kitchen" },
        membershipRole: "owner",
        enabledModuleKeys: ["MENU_COSTING"],
      });
    }
    if (path === "/api/pilot/attention" && method === "GET") {
      return jsonResponse(route, { reorder: { count: 0 } });
    }
    if (path === "/api/pilot/dashboard" && method === "GET") {
      return jsonResponse(route, {
        summary: { inventoryItemsToReorderCount: 0 },
        recentInvoices: [],
        recentMovements: [],
        recentPriceChanges: [],
        pendingDraftInvoices: [],
        pendingDraftCountSessions: [],
        pendingDraftDailyCloseSessions: [],
        pendingDraftReorderPlans: [],
        supplierSpend: [],
        reorderSuggestions: [],
        workflow: {},
        operationalAttention: {
          reorder: { count: 0, severity: "none" },
          square: { syncErrorCount: 0, unmappedVariationCount: 0, severity: "none" },
          dailyClose: { count: 0, severity: "none" },
        },
      });
    }
    if (path === "/api/pilot/inventory" && method === "GET") {
      return jsonResponse(route, {
        items: [
          {
            id: 101,
            organizationId: organization.id,
            locationId: 7,
            supplierId: null,
            name: "Cheese",
            normalizedName: "cheese",
            category: "Dairy",
            stockUnit: "each",
            currentOnHand: 0,
            minQuantity: 0,
            parLevel: 0,
            preferredSupplierName: "",
            latestPurchasePrice: 4,
            lastPurchaseUnit: "each",
            lastPurchaseConversionFactor: 2,
            lastReceivedAt: null,
            lastCountedAt: null,
            averageDailyUsage: null,
            estimatedCostMethod: "latest_purchase_price",
            active: true,
            notes: "",
            createdByUserId: null,
            updatedByUserId: null,
            createdAt: null,
            updatedAt: null,
          },
        ],
        movements: [],
        countSessions: [],
        reorderPlan: { suggestions: [], groupedBySupplier: [] },
        summary: {},
      });
    }
    if (path === "/api/pilot/purchases" && method === "GET") {
      return jsonResponse(route, {
        invoices: [],
        suppliers: [],
        purchaseLines: [],
        priceChanges: [],
        summary: {},
        exportReadiness: { readyForCsv: 0, needsReview: 0, needsMapping: 0, quickBooksFutureOnly: true },
      });
    }
    if (path === "/api/pilot/menu-costing" && method === "GET") {
      return jsonResponse(route, {
        organizationId: organization.id,
        locationId: 7,
        recipes: [
          {
            id: 1,
            organizationId: organization.id,
            locationId: 7,
            name: "Cheesy Toast",
            normalizedName: "cheesy toast",
            description: "Toasted bread with cheese",
            yieldQuantity: 2,
            yieldUnit: "servings",
            active: true,
            notes: "Pilot recipe",
            ingredientCount: 1,
            ingredients: [
              {
                id: 11,
                organizationId: organization.id,
                recipeId: 1,
                inventoryItemId: 101,
                quantityRequired: 2,
                unit: "each",
                notes: "Two portions of cheese",
                sortOrder: 1,
                inventoryItem: null,
                inventoryItemCostPerStockUnit: 2,
                lineCost: 4,
                warnings: [],
                createdAt: null,
                updatedAt: null,
              },
            ],
            totalCost: 4,
            costPerYield: 2,
            costAvailable: true,
            warnings: [],
            createdByUserId: null,
            updatedByUserId: null,
            createdAt: null,
            updatedAt: null,
          },
        ],
        menuItems: [
          {
            id: 21,
            organizationId: organization.id,
            locationId: 7,
            recipeId: 1,
            name: "Cheesy Toast",
            normalizedName: "cheesy toast",
            category: "Breakfast",
            sellingPrice: 12,
            active: true,
            notes: "Pilot menu item",
            recipe: null,
            recipeCostPerYield: 2,
            grossProfit: 10,
            foodCostPercent: 16.7,
            grossMarginPercent: 83.3,
            costAvailable: true,
            warnings: [],
            createdByUserId: null,
            updatedByUserId: null,
            createdAt: null,
            updatedAt: null,
          },
        ],
      });
    }

    throw new Error(`Unhandled API route: ${method} ${path}`);
  });

  await page.goto("/app/menu-costing", { waitUntil: "domcontentloaded" });
  await expect(page.locator("h1", { hasText: "Menu Costing" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Menu items" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText("Cheesy Toast").first()).toBeVisible();
  const menuRow = page.getByRole("row", { name: /Cheesy Toast/ }).first();
  await expect(menuRow.getByRole("cell", { name: "Price $12.00" })).toBeVisible();
  await expect(menuRow.getByRole("cell", { name: "Cost $2.00" })).toBeVisible();
  await expect(menuRow.getByRole("cell", { name: "Food cost 16.7%" })).toBeVisible();
});

test("operational access is denied before activation", async ({ page }) => {
  const state: MockState = {
    session: makeActiveOwnerSession({ platformRole: "customer" }),
    csrfToken: "csrf-token",
    currentOrganization: null,
    invitations: [],
    auditEvents: [],
    supportGrants: [],
    squareConnection: null,
    importJobs: [],
    importJob: null,
  };
  await installMockApi(page, state);

  await page.goto("/imports", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "You do not have access to this migration workspace" })).toBeVisible();
});

test("setup admin can configure the organization and activate it", async ({ page }) => {
  const state: MockState = {
    session: makeSetupAdminSession(),
    csrfToken: "csrf-token",
    currentOrganization: makeOrganization({
      lifecycleStatus: "READY_FOR_REVIEW",
      setupStatus: "CUSTOMER_REVIEW",
      subscriptionStatus: "SETUP_PAID",
      isProspect: true,
    }),
    invitations: [],
    auditEvents: [{ id: 1, organizationId: 42, locationId: null, actorUserId: 2, eventType: "platform.setup.loaded", entityType: "organization", entityId: 42, requestId: null, sourceIp: null, userAgent: null, metadata: { stage: "review" }, createdAt: nowIso() }],
    supportGrants: [],
    squareConnection: null,
    importJobs: [],
    importJob: null,
  };
  await installMockApi(page, state);

  await page.goto("/platform/setup", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { level: 1, name: "Internal setup console" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Demo Bistro" })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.getByRole("button", { name: "Save modules" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Modules saved" })).toBeVisible();
  await page.getByRole("button", { name: "Approve review" }).first().click();
  state.currentOrganization = {
    ...(state.currentOrganization ?? makeOrganization()),
    lifecycleStatus: "ACTIVE",
    setupStatus: "COMPLETE",
    subscriptionStatus: "ACTIVE",
  };
  await page.reload();
  await expect(page.getByRole("button", { name: "Activate organization" }).first()).toBeDisabled();
});

test("owner can invite a manager and see the invitation in the list", async ({ page }) => {
  const state: MockState = {
    session: makeActiveOwnerSession({
      enabledModuleKeys: ["SQUARE_INTEGRATION"],
    }),
    csrfToken: "csrf-token",
    currentOrganization: makeOrganization(),
    invitations: [],
    auditEvents: [],
    supportGrants: [],
    squareConnection: null,
    importJobs: [],
    importJob: null,
  };
  await installMockApi(page, state);

  await page.goto("/owner/team", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Invitation links" })).toBeVisible();
  await page.getByLabel("Invitee email").fill("manager@example.com");
  await page.getByRole("button", { name: "Create invitation" }).click();
  await expect(page.getByText("manager@example.com")).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel" })).toBeVisible();
});

test("migration preview and approval work for CSV and XLSX setup files", async ({ page }) => {
  const state: MockState = {
    session: makeActiveOwnerSession({
      supportAccessGrant: {
        id: 99,
        organizationId: 42,
        reason: "Investigate import file",
        caseReference: "CASE-1",
        status: "active",
        startsAt: nowIso(),
        expiresAt: nowIso(),
      },
    }),
    csrfToken: "csrf-token",
    currentOrganization: makeOrganization(),
    invitations: [],
    auditEvents: [],
    supportGrants: [{ id: 1, organizationId: 42, organizationName: "Demo Bistro", supportUserId: 9, supportUserEmail: "support@example.com", requestedByUserId: 1, approvedByUserId: 1, reason: "Investigate import file", caseReference: "CASE-1", status: "active", startsAt: nowIso(), expiresAt: nowIso(), revokedAt: null, visibleInUi: true, createdAt: nowIso(), updatedAt: nowIso() }],
    squareConnection: null,
    importJobs: [createImportJob()],
    importJob: createImportJob(),
  };
  await installMockApi(page, state);

  await page.goto("/imports", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Upload a migration file" })).toBeVisible();
  await expect(page.getByText("Support access active")).toBeVisible();
  await page.getByRole("button", { name: "Suggest mappings" }).click();
  await page.getByRole("button", { name: "Preview" }).click();
  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByRole("button", { name: "Execute" })).toBeEnabled();
});

test("Square Sandbox connection and synchronization are visible to the owner", async ({ page }) => {
  const state: MockState = {
    session: makeActiveOwnerSession({
      enabledModuleKeys: ["SQUARE_INTEGRATION"],
    }),
    csrfToken: "csrf-token",
    currentOrganization: makeOrganization(),
    invitations: [],
    auditEvents: [],
    supportGrants: [],
    squareConnection: {
      id: 1,
      organizationId: 42,
      organization: { id: 42, name: "Demo Bistro" },
      environment: "sandbox",
      squareMerchantId: "merchant-1",
      status: "connected",
      tokenExpiresAt: nowIso(),
      revokedAt: null,
      lastSyncAt: nowIso(),
      syncStatus: "idle",
      syncError: "",
      catalogCount: 0,
      orderCount: 0,
      locationCount: 0,
      dailySalesCount: 0,
      locations: [],
      catalogObjects: [],
      orders: [],
      dailySales: [],
      syncJobs: [],
      webhookEvents: [],
    },
    importJobs: [],
    importJob: null,
  };
  await installMockApi(page, state);

  await page.goto("/integrations/square", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { level: 1, name: "Square Sandbox" })).toBeVisible();
  await page.getByRole("button", { name: "Sync locations" }).click();
  await page.getByRole("button", { name: "Sync catalog" }).click();
  await page.getByRole("button", { name: "Sync orders" }).click();
  await expect(page.getByText("Connected and ready to sync locations, catalog objects, and orders.")).toBeVisible();
});

test("Square usage keeps mapping review on Square and shows compact variance", async ({ page }) => {
  const state: MockState = {
    session: makeActiveOwnerSession({
      enabledModuleKeys: ["SQUARE_INTEGRATION"],
    }),
    csrfToken: "csrf-token",
    currentOrganization: makeOrganization(),
    invitations: [],
    auditEvents: [],
    supportGrants: [],
    squareConnection: {
      id: 1,
      organizationId: 42,
      organization: { id: 42, name: "Demo Bistro" },
      environment: "sandbox",
      squareMerchantId: "merchant-1",
      status: "connected",
      tokenExpiresAt: nowIso(),
      revokedAt: null,
      lastSyncAt: nowIso(),
      syncStatus: "idle",
      syncError: "",
      catalogCount: 0,
      orderCount: 0,
      locationCount: 0,
      dailySalesCount: 0,
      locations: [],
      catalogObjects: [],
      orders: [],
      dailySales: [],
      syncJobs: [],
      webhookEvents: [],
    },
    squareUsage: {
      connection: { id: 1, organizationId: 42, status: "connected" },
      menuItems: [
        { id: 11, organizationId: 42, locationId: 7, recipeId: 21, name: "Classic Cheeseburger", normalizedName: "classic cheeseburger", category: "Burgers", sellingPrice: 18, active: true, notes: "", createdAt: nowIso(), updatedAt: nowIso() },
      ],
      mappings: [],
      unmappedVariations: [
        { id: 1, squareCatalogObjectId: 501, squareObjectId: "VAR-1", squareObjectType: "ITEM_VARIATION", squareObjectName: "Classic Cheeseburger - Regular", squareItemName: "Classic Cheeseburger", isDeleted: false, soldUnits: 10, suggestedMenuItemId: 11, suggestedMenuItemName: "Classic Cheeseburger", mapping: null },
      ],
      mappingCoverage: { mappedVariationCount: 0, totalVariationCount: 1, mappedPercent: 0 },
      usage: {
        organizationId: 42,
        locationId: 7,
        period: { startAt: nowIso(), endAt: nowIso() },
        coverage: { totalSoldUnits: 10, mappedSoldUnits: 0, calculableSoldUnits: 0, excludedUnmappedUnits: 10, excludedIncompleteUnits: 0, excludedCancelledUnits: 0, mappedSalesCoveragePercent: 0, calculableSalesCoveragePercent: 0, mappedVariationCount: 0, unmappedVariationCount: 1 },
        ingredientUsage: [],
        totals: { theoreticalUsage: 0, actualUsage: null, discrepancy: null, discrepancyPercent: null },
        contributingMenuItems: [],
        unmappedVariations: [],
        warnings: [],
      },
    },
    importJobs: [],
    importJob: null,
  };
  await installMockApi(page, state);

  await page.goto("/app/square-usage", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Usage & Variance" }).first()).toBeVisible();
  await expect(page.getByText("1 Square variation(s) need mapping.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Review mappings →" })).toHaveAttribute("href", "/app/square");
});

test("Square reconciliation is automatic for daily close and keeps the completed snapshot read-only", async ({ page }) => {
  const organization = makeOrganization({
    id: 42,
    name: "Pilot Bistro",
  });
  const state: MockState = {
    session: makeActiveOwnerSession({
      currentOrganizationId: organization.id,
      currentLocationId: 7,
      enabledModuleKeys: ["PURCHASES", "INVENTORY", "STOCK_COUNTS", "REORDER_PLANS", "MENU_COSTING", "SQUARE_INTEGRATION", "DAILY_CLOSE"],
      organizations: [{ organization, membershipRole: "owner", selected: true }],
    }),
    csrfToken: "csrf-token",
    currentOrganization: organization,
    invitations: [],
    auditEvents: [],
    supportGrants: [],
    squareConnection: {
      id: 1,
      organizationId: organization.id,
      organization: { id: organization.id, name: organization.name },
      environment: "sandbox",
      squareMerchantId: "merchant-42",
      status: "connected",
      tokenExpiresAt: nowIso(),
      revokedAt: null,
      lastSyncAt: nowIso(),
      syncStatus: "idle",
      syncError: "",
      catalogCount: 1,
      orderCount: 0,
      locationCount: 1,
      dailySalesCount: 0,
      locations: [
        {
          id: 1,
          squareLocationId: "SQ-1",
          name: "Main Dining Room",
          status: "active",
          rawPayload: { id: "SQ-1" },
          mappings: [
            {
              id: 1,
              squareLocationId: 1,
              restaurantLocationId: 7,
              restaurantLocation: { id: 7, name: "Main Dining Room" },
              mappedByUserId: 1,
              mappedAt: nowIso(),
            },
          ],
        },
      ],
      catalogObjects: [
        {
          id: 1,
          squareObjectId: "ITEM-1",
          objectType: "ITEM_VARIATION",
          version: 1,
          isDeleted: false,
          rawPayload: { id: "ITEM-1" },
          mappings: [
            {
              id: 1,
              flowtallyEntityType: "menu_item",
              flowtallyEntityId: "21",
              status: "mapped",
            },
          ],
        },
      ],
      orders: [],
      dailySales: [],
      syncJobs: [],
      webhookEvents: [],
    },
    importJobs: [],
    importJob: null,
  };
  await installMockApi(page, state);
  await page.route("**/api/pilot/menu-costing", async (route) => {
    const organization = state.currentOrganization ?? makeOrganization();
    await jsonResponse(route, {
      organizationId: organization.id,
      locationId: 7,
      recipes: [
        {
          id: 1,
          organizationId: organization.id,
          locationId: 7,
          name: "Cheesy Toast",
          normalizedName: "cheesy toast",
          description: "Toasted bread with cheese",
          yieldQuantity: 2,
          yieldUnit: "servings",
          active: true,
          notes: "Pilot recipe",
          ingredientCount: 1,
          ingredients: [
            {
              id: 11,
              organizationId: organization.id,
              recipeId: 1,
              inventoryItemId: 101,
              quantityRequired: 2,
              unit: "each",
              notes: "Two portions of cheese",
              sortOrder: 1,
              inventoryItem: null,
              inventoryItemCostPerStockUnit: 2,
              lineCost: 4,
              warnings: [],
              createdAt: null,
              updatedAt: null,
            },
          ],
          totalCost: 4,
          costPerYield: 2,
          costAvailable: true,
          warnings: [],
          createdByUserId: null,
          updatedByUserId: null,
          createdAt: null,
          updatedAt: null,
        },
      ],
      menuItems: [
        {
          id: 21,
          organizationId: organization.id,
          locationId: 7,
          recipeId: 1,
          name: "Cheesy Toast",
          normalizedName: "cheesy toast",
          category: "Breakfast",
          sellingPrice: 12,
          active: true,
          notes: "Pilot menu item",
          recipe: null,
          recipeCostPerYield: 2,
          grossProfit: 10,
          foodCostPercent: 16.7,
          grossMarginPercent: 83.3,
          costAvailable: true,
          warnings: [],
          createdByUserId: null,
          updatedByUserId: null,
          createdAt: null,
          updatedAt: null,
        },
      ],
    });
  });

  const businessDate = new Date().toLocaleDateString("en-CA");
  const location = { id: 7, name: "Main Dining Room", timezone: "America/Toronto" };
  const baseUsage: DailyCloseUsageFixture = {
    period: { startAt: "2026-08-29T00:00:00Z", endAt: "2026-08-30T00:00:00Z" },
    coverage: {},
    totals: { theoreticalUsage: 18, actualUsage: null, discrepancy: null, discrepancyPercent: null },
    contributingMenuItems: [],
    unmappedVariations: [],
    ingredientUsage: [],
  };
  const baseSnapshot: DailyCloseSnapshotFixture = {
    healthStatus: "Open",
    inventoryValue: 1250,
    sales: { netSales: 340, orders: 12, refunds: 0, cancelledOrders: 0 },
    usage: baseUsage,
    variance: { quantity: null, percent: null, value: 0 },
    square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    readyToFinalize: true,
  };
  const syncedUsage: DailyCloseUsageFixture = {
    ...baseUsage,
    totals: { theoreticalUsage: 18, actualUsage: 17, discrepancy: 1, discrepancyPercent: 5.6 },
  };
  const syncedSnapshot: DailyCloseSnapshotFixture = {
    healthStatus: "Ready with warnings",
    inventoryValue: 1250,
    sales: { netSales: 375, orders: 13, refunds: 0, cancelledOrders: 0 },
    usage: syncedUsage,
    variance: { quantity: 1, percent: 5.6, value: 4.2 },
    square: { squareStatus: "Connected", squareSynced: true, locationMapped: true },
    readyToFinalize: true,
  };
  let activeSession:
    | null
    | {
        id: number;
        organizationId: number;
        locationId: number;
        businessDate: string;
        status: string;
        summarySnapshot: Record<string, unknown>;
        usageSnapshot: Record<string, unknown>;
        exceptionsSnapshot: string[];
        notes: string;
        completedAt: string | null;
        completedByUserId: number | null;
        createdByUserId: number | null;
        createdAt: string | null;
        updatedAt: string | null;
        currentSnapshot?: DailyCloseSnapshotFixture;
      } = null;
  const buildResponse = () => ({
    session: activeSession,
    snapshot: activeSession?.currentSnapshot ?? baseSnapshot,
    usage: activeSession?.currentSnapshot?.usage ?? baseUsage,
    exceptions: activeSession ? (activeSession.currentSnapshot?.healthStatus === "Ready with warnings" ? ["Square sales synced before finalize."] : []) : [],
    history: activeSession?.status === "COMPLETED" ? [activeSession] : [],
    location,
    businessDate: activeSession?.businessDate ?? businessDate,
    square: baseSnapshot.square,
  });

  await page.route("**/api/pilot/daily-close**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;

    if (request.method() === "GET" && path === "/api/pilot/daily-close") {
      const requestedBusinessDate = url.searchParams.get("businessDate") ?? businessDate;
      if (activeSession && activeSession.businessDate === requestedBusinessDate) {
        await jsonResponse(route, buildResponse());
        return;
      }
      await jsonResponse(route, {
        session: null,
        snapshot: baseSnapshot,
        usage: baseUsage,
        exceptions: [],
        history: [],
        location,
        businessDate,
        square: baseSnapshot.square,
      });
      return;
    }

    if (request.method() === "POST" && path === "/api/pilot/daily-close") {
      activeSession = {
        id: 9,
        organizationId: organization.id,
        locationId: location.id,
        businessDate,
        status: "DRAFT",
        summarySnapshot: {},
        usageSnapshot: {},
        exceptionsSnapshot: [],
        notes: "",
        completedAt: null,
        completedByUserId: null,
        createdByUserId: 1,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        currentSnapshot: syncedSnapshot,
      };
      await jsonResponse(route, buildResponse());
      return;
    }

    if (request.method() === "PATCH" && /\/api\/pilot\/daily-close\/\d+$/.test(path)) {
      const body = request.postDataJSON() as { notes?: string } | undefined;
      activeSession = {
        ...(activeSession ?? {
          id: 9,
          organizationId: organization.id,
          locationId: location.id,
          businessDate,
          status: "DRAFT",
          summarySnapshot: {},
          usageSnapshot: {},
          exceptionsSnapshot: [],
          notes: "",
          completedAt: null,
          completedByUserId: null,
          createdByUserId: 1,
          createdAt: nowIso(),
          updatedAt: nowIso(),
          currentSnapshot: syncedSnapshot,
        }),
        notes: body?.notes ?? activeSession?.notes ?? "",
        updatedAt: nowIso(),
      };
      await jsonResponse(route, buildResponse());
      return;
    }

    if (request.method() === "POST" && /\/api\/pilot\/daily-close\/\d+\/finalize$/.test(path)) {
      activeSession = {
        ...(activeSession ?? {
          id: 9,
          organizationId: organization.id,
          locationId: location.id,
          businessDate,
          status: "DRAFT",
          summarySnapshot: {},
          usageSnapshot: {},
          exceptionsSnapshot: [],
          notes: "",
          completedAt: null,
          completedByUserId: null,
          createdByUserId: 1,
          createdAt: nowIso(),
          updatedAt: nowIso(),
          currentSnapshot: syncedSnapshot,
        }),
        status: "COMPLETED",
        completedAt: nowIso(),
        completedByUserId: 1,
        currentSnapshot: syncedSnapshot,
        updatedAt: nowIso(),
      };
      await jsonResponse(route, buildResponse());
      return;
    }

    await route.continue();
  });

  await page.goto("/app/square", { waitUntil: "domcontentloaded" });
  await expect(page.locator("h1").filter({ hasText: "Square" })).toBeVisible();
  await expect(page.getByText("Ready").first()).toBeVisible();
  await expect(page.getByText("Main Dining Room").first()).toBeVisible();
  await expect(page.getByText("Classic Cheeseburger - Regular")).toBeVisible();
  await expect(page.getByRole("button", { name: "Reconcile Square data" })).toHaveCount(0);
  await page.getByText("Troubleshooting and recovery").click();
  await expect(page.getByRole("button", { name: "Reconcile Square data" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Recent sync activity" })).toBeVisible();
  await expect(page.getByText("Daily sales summaries").first()).toBeVisible();
  await expect(page.locator(".themed-date-time-input-trigger")).toHaveCount(2);
  await expect(page.locator(".themed-date-time-input-trigger").nth(0)).toBeVisible();
  await expect(page.locator(".themed-date-time-input-trigger svg").nth(0)).toBeVisible();
  await page.screenshot({ path: "test-results/square-recovery-date-time-dark.png", fullPage: true });

  await page.goto("/app/daily-close", { waitUntil: "domcontentloaded" });
  await expect(page.locator("h1").filter({ hasText: "Daily Close" })).toBeVisible();
  await expect(page.locator(".themed-date-time-input-trigger")).toHaveCount(1);
  await expect(page.locator(".themed-date-time-input-trigger")).toBeVisible();
  await expect(page.locator(".themed-date-time-input-trigger svg")).toBeVisible();
  expect(await page.locator("body").getAttribute("data-flowtally-theme")).toBe("dark");
  await page.screenshot({ path: "test-results/daily-close-date-dark.png", fullPage: true });
  await page.getByLabel("Business date").fill(new Date().toLocaleDateString("en-CA"));
  await page.getByRole("button", { name: "Start close" }).click();
  await expect(page.getByRole("heading", { name: "Active daily close" })).toBeVisible();
  await expect(page.getByText("Sales snapshot").first()).toBeVisible();
  await expect(page.getByText("Close snapshot")).toHaveCount(0);
  await expect(page.getByText("Needs attention", { exact: true })).toBeVisible();
  await page.getByPlaceholder("Add context for unusual sales, waste, or count discrepancies.").fill("Square sales refreshed automatically before finalize.");
  await page.getByRole("button", { name: "Save notes" }).click();
  await page.getByRole("button", { name: "Complete close" }).click();
  await page.getByRole("button", { name: "Confirm and complete" }).click();
  await expect(page.getByRole("heading", { name: "Completed daily close" })).toBeVisible();
  await expect(page.getByText("Read only").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Sync sales" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Save notes" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Complete close" })).toHaveCount(0);

  await page.locator('button[aria-label="Switch to light theme"]').click();
  expect(await page.locator("body").getAttribute("data-flowtally-theme")).toBe("light");
  await expect(page.locator(".themed-date-time-input-trigger")).toBeVisible();
  await page.screenshot({ path: "test-results/daily-close-date-light.png", fullPage: true });

  await page.getByRole("button", { name: /^Open (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/ }).first().click();
  await expect(page.getByRole("heading", { name: "Completed daily close" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Add context for unusual sales, waste, or count discrepancies." })).toHaveValue("Square sales refreshed automatically before finalize.");
  await expect(page.getByText("Read only").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Complete close" })).toHaveCount(0);

  await page.goto("/app/square", { waitUntil: "domcontentloaded" });
  await page.getByText("Troubleshooting and recovery").click();
  await expect(page.locator(".themed-date-time-input-trigger")).toHaveCount(2);
  await expect(page.locator(".themed-date-time-input-trigger").nth(0)).toBeVisible();
  await page.screenshot({ path: "test-results/square-recovery-date-time-light.png", fullPage: true });
});

test("owner audit history shows filtered organization activity", async ({ page }) => {
  const state: MockState = {
    session: makeActiveOwnerSession(),
    csrfToken: "csrf-token",
    currentOrganization: makeOrganization(),
    invitations: [],
    auditEvents: [
      { id: 1, organizationId: 42, locationId: 7, actorUserId: 1, eventType: "invitation.created", entityType: "organization_invitation", entityId: 11, requestId: null, sourceIp: null, userAgent: null, metadata: { email: "manager@example.com" }, createdAt: nowIso() },
      { id: 2, organizationId: 42, locationId: null, actorUserId: 1, eventType: "square.connection.updated", entityType: "square_connection", entityId: 1, requestId: null, sourceIp: null, userAgent: null, metadata: { syncStatus: "completed" }, createdAt: nowIso() },
    ],
    supportGrants: [],
    squareConnection: null,
    importJobs: [],
    importJob: null,
  };
  await installMockApi(page, state);

  await page.goto("/owner/audit", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Owner audit history" })).toBeVisible();
  await expect(page.getByText("Invitation: created")).toBeVisible();
  await page.getByPlaceholder("Search event type, entity or metadata").fill("square");
  await expect(page.getByText("Square: connection updated")).toBeVisible();
});

test("owner reaches Reports from the app navigation on desktop and mobile", async ({ page }) => {
  const state: MockState = {
    session: makeActiveOwnerSession(),
    csrfToken: "csrf-token",
    currentOrganization: makeOrganization(),
    invitations: [],
    auditEvents: [],
    supportGrants: [],
    squareConnection: null,
    importJobs: [],
    importJob: null,
  };
  await installMockApi(page, state);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/app/dashboard", { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: "Reports" }).first().click();
  await expect(page).toHaveURL(/\/owner\/reports$/);
  await expect(page.getByRole("heading", { name: "Reports & exports" })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/app/dashboard", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByRole("link", { name: "Reports" }).first().click();
  await expect(page).toHaveURL(/\/owner\/reports$/);
  await expect(page.getByRole("heading", { name: "Reports & exports" })).toBeVisible();
});

test("owner reports and exports surface authenticated reporting data", async ({ page }) => {
  const state: MockState = {
    session: makeActiveOwnerSession(),
    csrfToken: "csrf-token",
    currentOrganization: makeOrganization(),
    invitations: [],
    auditEvents: [
      { id: 1, organizationId: 42, locationId: 7, actorUserId: 1, eventType: "invoice.completed", entityType: "purchase_invoice", entityId: 101, requestId: null, sourceIp: null, userAgent: null, metadata: { totalAmount: 113 }, createdAt: nowIso() },
    ],
    supportGrants: [],
    squareConnection: null,
    importJobs: [],
    importJob: null,
  };
  await installMockApi(page, state);

  await page.goto("/owner/reports", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Reports & exports" })).toBeVisible();
  await expect(page.getByText("Demo Bistro", { exact: true })).toBeVisible();
  await expect(page.getByText("Invoice spend, this week")).toBeVisible();
  await expect(page.getByRole("button", { name: "Download purchase CSV" })).toBeVisible();
  await expect(page.getByText("Dairy Co leads spending this period.")).toBeVisible();

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download summary CSV" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("flowtally-owner-report-demo-bistro.csv");
  expect(await download.path()).not.toBeNull();
});

for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 1024 }]) {
  test(`owner reports error state offers Try again and recovers at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const state: MockState = {
      session: makeActiveOwnerSession(),
      csrfToken: "csrf-token",
      currentOrganization: makeOrganization(),
      invitations: [],
      auditEvents: [],
      supportGrants: [],
      squareConnection: null,
      importJobs: [],
      importJob: null,
    };
    await installMockApi(page, state);
    let fail = true;
    await page.route("**/api/pilot/audit-events**", (route) => (fail ? jsonResponse(route, { error: "Audit trail is temporarily unavailable." }, 503) : route.fallback()));

    await page.goto("/owner/reports", { waitUntil: "domcontentloaded" });
    await expect(page.getByText("Audit trail is temporarily unavailable.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Download summary CSV" })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

    fail = false;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("button", { name: "Download summary CSV" })).toBeVisible();
    await expect(page.getByText("Audit trail is temporarily unavailable.")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  });
}

test("empty purchases workspace supports supplier, inventory item, and first receipt setup", async ({ page }) => {
  const organization = makeOrganization({ id: 5, name: "Starter Cafe" });
  const state: MockState = {
    session: makeActiveOwnerSession({
      currentOrganizationId: organization.id,
      currentLocationId: 9,
      organizations: [{ organization, membershipRole: "owner", selected: true }],
    }),
    csrfToken: "csrf-token",
    currentOrganization: organization,
    invitations: [],
    auditEvents: [],
    supportGrants: [],
    squareConnection: null,
    importJobs: [],
    importJob: null,
  };
  const purchaseFlow = makeEmptyPurchaseFlowState();
  purchaseFlow.suppliers.push({
    id: 20,
    name: "North Bay Dairy",
    categoryFocus: "Dairy",
    contactName: "",
    contactPhone: "",
    contactEmail: "",
    orderingNotes: "",
    notes: "",
    isActive: true,
  });
  purchaseFlow.inventoryItems.push(
    { id: 30, name: "2% Milk", stockUnit: "case" },
    { id: 31, name: "Whole Milk", stockUnit: "bag" },
  );
  enableEmptyPurchaseWorkflow(state, purchaseFlow);
  await installMockApi(page, state);

  await page.goto("/app/purchases", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Purchases" })).toBeVisible();

  const editorCard = page.getByTestId("purchase-editor-card");
  const historyCard = page.getByTestId("purchase-history-card");
  await expect(historyCard).toBeVisible();
  await expect(editorCard).toHaveCount(0);
  await expect(historyCard.getByRole("heading", { name: "Purchase history" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Purchase history" })).toHaveCount(1);
  await expect(historyCard.getByLabel("Supplier")).toHaveCount(0);
  await expect(historyCard.getByLabel("Invoice number")).toHaveCount(0);

  const editorHeading = page.getByRole("heading", { name: "New purchase" });
  await page.getByRole("button", { name: "New purchase" }).click();
  await expect(editorHeading).toBeInViewport();
  await expect(editorCard.getByRole("heading", { name: "New purchase" })).toBeVisible();
  await expect(editorCard.getByLabel("Supplier")).toBeVisible();
  await expect(editorCard.getByLabel("Invoice number")).toBeVisible();
  await page.getByLabel("Supplier").selectOption("North Bay Dairy");
  await expect(page.getByLabel("Supplier")).toHaveValue("North Bay Dairy");
  await expect(page.getByTestId("purchase-lines-panel")).toBeVisible();
  await expect(page.getByLabel("Description")).toHaveCount(1);

  await page.getByRole("button", { name: "Add item" }).click();
  await expect(page.getByLabel("Description")).toHaveCount(2);

  const descriptions = page.getByLabel("Description");
  const inventoryItems = page.getByLabel("Inventory item");
  await descriptions.nth(0).fill("2% Milk");
  await descriptions.nth(1).fill("Whole Milk");
  await inventoryItems.nth(0).selectOption("30");
  await inventoryItems.nth(1).selectOption("31");
  await expect(inventoryItems.nth(0)).toHaveValue("30");
  await expect(inventoryItems.nth(1)).toHaveValue("31");
  await page.locator('label:has-text("Purchase unit") select').nth(0).selectOption("case");
  await page.locator('label:has-text("Purchase unit") select').nth(1).selectOption("case");
  await page.locator('label:has-text("Inventory unit") select').nth(0).selectOption("bag");
  await page.locator('label:has-text("Inventory unit") select').nth(1).selectOption("bag");
  await page.locator('label:has-text("Conversion") input').nth(0).fill("1");
  await page.locator('label:has-text("Conversion") input').nth(1).fill("1");
  await page.locator('label:has-text("Quantity") input').nth(0).fill("2");
  await page.locator('label:has-text("Unit price") input').nth(0).fill("4.50");
  await page.locator('label:has-text("Quantity") input').nth(1).fill("1");
  await page.locator('label:has-text("Unit price") input').nth(1).fill("5.25");

  await page.getByRole("button", { name: "Add item" }).click();
  await expect(page.getByLabel("Description")).toHaveCount(3);
  await page.getByRole("button", { name: "Remove" }).nth(2).click();
  await expect(page.getByLabel("Description")).toHaveCount(2);
  await expect(inventoryItems.nth(0)).toHaveValue("30");
  await expect(inventoryItems.nth(1)).toHaveValue("31");

  await expect(page.getByTestId("purchase-review-panel")).toBeVisible();
  await page.getByRole("button", { name: "Save ready" }).click();
  await expect(page.getByText(/Invoice .*saved successfully\./)).toBeVisible();
  await expect(page.getByTestId("purchase-review-panel")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save & receive" })).toBeEnabled({ timeout: 10000 });

  await page.getByRole("button", { name: "Save & receive" }).click();
  await page.getByRole("button", { name: "Confirm receive" }).click();
  await expect(page.getByText(/Invoice .*received into inventory\./)).toBeVisible();
  await expect(editorCard).toHaveCount(0);
  await page.getByRole("button", { name: "New purchase" }).click();
  await expect(page.getByRole("heading", { name: "New purchase" })).toBeVisible();
  await expect(page.getByTestId("purchase-details-panel")).toBeVisible();
});

for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 1024 }]) {
  test(`purchase receive is single-submit, survives a failure and retries at ${viewport.width}px (#327)`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const organization = makeOrganization({ id: 8, name: "Receive Cafe" });
    const state: MockState = {
      session: makeActiveOwnerSession({ currentOrganizationId: organization.id, currentLocationId: 12, organizations: [{ organization, membershipRole: "owner", selected: true }] }),
      csrfToken: "csrf-token", currentOrganization: organization, invitations: [], auditEvents: [], supportGrants: [], squareConnection: null, importJobs: [], importJob: null,
    };
    const purchaseFlow = makeEmptyPurchaseFlowState();
    purchaseFlow.suppliers.push({ id: 23, name: "North Bay Dairy", categoryFocus: "Dairy", contactName: "", contactPhone: "", contactEmail: "", orderingNotes: "", notes: "", isActive: true });
    purchaseFlow.inventoryItems.push({ id: 30, name: "2% Milk", stockUnit: "case" });
    enableEmptyPurchaseWorkflow(state, purchaseFlow);
    await installMockApi(page, state);

    // Count receive POSTs; the first one fails with 503 (nothing applied), later ones fall through to the fake.
    let receivePosts = 0;
    await page.route("**/api/pilot/purchases/invoices/*/receive", async (route) => {
      receivePosts += 1;
      if (receivePosts === 1) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Temporarily unavailable" }) });
      }
      return route.fallback();
    });

    // Authoritative re-read used by the page to reconcile after a failed receive (server state: saved, not received).
    await page.route(/\/api\/pilot\/purchases\/invoices\/\d+$/, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const id = Number(route.request().url().split("/").at(-1));
      const invoice = purchaseFlow.invoices.find((entry) => entry.id === id);
      return route.fulfill({ status: invoice ? 200 : 404, contentType: "application/json", body: JSON.stringify(invoice ?? { error: "Not found" }) });
    });

    await page.goto("/app/purchases", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "New purchase" }).click();
    await page.getByLabel("Supplier").selectOption("North Bay Dairy");
    await page.getByLabel("Invoice number").fill("NB-327");
    await page.getByLabel("Description").fill("2% Milk");
    await page.getByLabel("Inventory item").selectOption("30");
    await page.locator('label:has-text("Purchase unit") select').first().selectOption("case");
    await page.locator('label:has-text("Inventory unit") select').first().selectOption("case");
    await page.locator('label:has-text("Conversion") input').first().fill("1");
    await page.locator('label:has-text("Quantity") input').first().fill("2");
    await page.locator('label:has-text("Unit price") input').first().fill("4.50");
    const editorCard = page.getByTestId("purchase-editor-card");
    await page.getByRole("button", { name: "Save ready" }).click();
    await expect(page.getByText(/Invoice .*saved successfully\./)).toBeVisible();
    await expect(page.getByRole("button", { name: "Save & receive" })).toBeEnabled({ timeout: 10000 });

    await page.getByRole("button", { name: "Save & receive" }).click();
    await page.getByRole("button", { name: "Confirm receive" }).dblclick();
    await expect.poll(() => receivePosts).toBe(1);
    // Failure is visible and the draft is still on screen (not silently lost).
    await expect(page.getByText(/was saved but not received/)).toBeVisible({ timeout: 10000 });
    await expect(editorCard).toBeVisible();

    // Retry from the preserved server draft succeeds exactly once more.
    await expect(page.getByRole("button", { name: "Save & receive" })).toBeEnabled({ timeout: 10000 });
    await page.getByRole("button", { name: "Save & receive" }).click();
    await page.getByRole("button", { name: "Confirm receive" }).click();
    await expect(page.getByText(/Invoice .*received into inventory\./)).toBeVisible({ timeout: 10000 });
    expect(receivePosts).toBe(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test("purchase review exception blocks an unmapped line until it is resolved", async ({ page }) => {
  const organization = makeOrganization({ id: 6, name: "Exception Cafe" });
  const state: MockState = {
    session: makeActiveOwnerSession({ currentOrganizationId: organization.id, currentLocationId: 10, organizations: [{ organization, membershipRole: "owner", selected: true }] }),
    csrfToken: "csrf-token", currentOrganization: organization, invitations: [], auditEvents: [], supportGrants: [], squareConnection: null, importJobs: [], importJob: null,
  };
  const purchaseFlow = makeEmptyPurchaseFlowState();
  purchaseFlow.suppliers.push({ id: 21, name: "Exception Foods", categoryFocus: "Produce", contactName: "", contactPhone: "", contactEmail: "", orderingNotes: "", notes: "", isActive: true });
  purchaseFlow.inventoryItems.push({ id: 41, name: "Lettuce", stockUnit: "head" });
  enableEmptyPurchaseWorkflow(state, purchaseFlow);
  await installMockApi(page, state);
  await page.goto("/app/purchases", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "New purchase" }).click();
  await page.getByLabel("Supplier").selectOption("Exception Foods");
  await page.getByLabel("Invoice number").fill("EX-104");
  await page.getByLabel("Description").fill("Unmapped greens");
  await page.getByLabel("Quantity").fill("2");
  await page.getByLabel("Unit price").fill("3.20");
  await expect(page.getByTestId("purchase-review-summary")).toContainText("BLOCKING");
  await expect(page.getByRole("button", { name: "Save & receive" })).toBeDisabled();
});

test("OCR upload opens the structured review workspace with source evidence", async ({ page }) => {
  const organization = makeOrganization({ id: 7, name: "OCR Cafe" });
  const state: MockState = {
    session: makeActiveOwnerSession({ currentOrganizationId: organization.id, currentLocationId: 11, organizations: [{ organization, membershipRole: "owner", selected: true }] }),
    csrfToken: "csrf-token", currentOrganization: organization, invitations: [], auditEvents: [], supportGrants: [], squareConnection: null, importJobs: [], importJob: null,
  };
  const purchaseFlow = makeEmptyPurchaseFlowState();
  purchaseFlow.suppliers.push({ id: 22, name: "Exception Foods", categoryFocus: "Produce", contactName: "", contactPhone: "", contactEmail: "", orderingNotes: "", notes: "", isActive: true });
  purchaseFlow.inventoryItems.push({ id: 42, name: "Lettuce", stockUnit: "head" });
  enableEmptyPurchaseWorkflow(state, purchaseFlow);
  await installMockApi(page, state);
  await page.goto("/app/purchases", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "New purchase" }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Upload invoice" }).click();
  await (await chooser).setFiles({ name: "invoice.pdf", mimeType: "application/pdf", buffer: Buffer.from("mock invoice") });
  await expect(page.getByText("Original document")).toBeVisible();
  await expect(page.getByRole("heading", { name: /Review EX-105/ })).toBeVisible();
  await expect(page.getByText("Map Mystery greens to inventory.")).toBeVisible();
  await expect(page.getByText("Review Mystery greens before receiving.")).toBeVisible();
  await expect(page.getByText("Needs mapping")).toBeVisible();
});

function makeOcrResponse(overrides: { subtotal: number | null; tax?: number | null; total: number | null; lines: Array<{ name: string; quantity: number; unitPrice: number }>; warnings?: string[]; reconciliation?: unknown }) {
  // null mirrors the real backend (invoice_ocr.find_amount): a missing amount is value 0 with confidence 0 and needsReview.
  const field = (value: number | string | null) => (value === null ? { value: 0, confidence: 0, needsReview: true } : { value, confidence: 0.97, needsReview: false });
  return {
    provider: "mock-ocr", fileName: "invoice.pdf", contentType: "application/pdf",
    rawText: "Exception Foods EX-300",
    fields: {
      supplier: field("Exception Foods"), invoiceDate: field("2026-11-10"), invoiceNumber: field("EX-300"),
      subtotal: field(overrides.subtotal), tax: field(overrides.tax ?? 0), total: field(overrides.total),
    },
    lineItems: overrides.lines.map((line) => ({ itemName: line.name, originalDescription: line.name, quantity: line.quantity, unit: "head", unitPrice: line.unitPrice, lineTotal: Math.round(line.quantity * line.unitPrice * 100) / 100, confidence: 0.97, needsReview: false, rawSourceLine: `${line.name} ${line.quantity}` })),
    warnings: overrides.warnings ?? [], overallConfidence: 0.9, needsReview: Boolean(overrides.warnings?.length),
    ...(overrides.reconciliation ? { reconciliation: overrides.reconciliation } : {}),
  };
}

for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 1024 }]) {
  async function openOcrDraft(page: import("@playwright/test").Page, ocr: unknown) {
    await page.setViewportSize(viewport);
    const organization = makeOrganization({ id: 7, name: "OCR Cafe" });
    const state: MockState = {
      session: makeActiveOwnerSession({ currentOrganizationId: organization.id, currentLocationId: 11, organizations: [{ organization, membershipRole: "owner", selected: true }] }),
      csrfToken: "csrf-token", currentOrganization: organization, invitations: [], auditEvents: [], supportGrants: [], squareConnection: null, importJobs: [], importJob: null,
      ocrOverride: ocr,
    };
    const purchaseFlow = makeEmptyPurchaseFlowState();
    purchaseFlow.suppliers.push({ id: 22, name: "Exception Foods", categoryFocus: "Produce", contactName: "", contactPhone: "", contactEmail: "", orderingNotes: "", notes: "", isActive: true });
    purchaseFlow.inventoryItems.push({ id: 42, name: "Lettuce", stockUnit: "head" });
    enableEmptyPurchaseWorkflow(state, purchaseFlow);
    const writes: string[] = [];
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (request.method() !== "GET" && /\/api\/pilot\/purchases\/invoices/.test(pathname)) writes.push(`${request.method()} ${pathname}`);
    });
    await installMockApi(page, state);
    await page.goto("/app/purchases", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "New purchase" }).click();
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Upload invoice" }).click();
    await (await chooser).setFiles({ name: "invoice.pdf", mimeType: "application/pdf", buffer: Buffer.from("mock invoice") });
    await expect(page.getByRole("heading", { name: /Review EX-300/ })).toBeVisible();
    return writes;
  }
  const noOverflow = async (page: import("@playwright/test").Page) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  };

  test(`incomplete OCR extraction shows the exact shortfall and keeps receiving blocked at ${viewport.width}px`, async ({ page }) => {
    const writes = await openOcrDraft(page, makeOcrResponse({
      subtotal: 106.5, total: 106.5, lines: [{ name: "Lettuce", quantity: 5, unitPrice: 3 }],
      warnings: ["Some rows could not be read from the document."],
      reconciliation: { status: "incomplete", lineTotalSum: 15, expectedAmount: 106.5, basis: "subtotal", difference: 91.5, message: "backend message" },
    }));
    const banner = page.getByTestId("ocr-reconciliation-banner");
    await expect(banner).toHaveAttribute("data-status", "incomplete");
    await expect(banner).toContainText("Extracted items total $15.00, but the invoice subtotal is $106.50. Difference: $91.50. Review missing or incorrect items before receiving.");
    await expect(banner).toContainText("Some rows could not be read from the document.");
    await expect(banner).toContainText("Nothing was added or adjusted for you");
    await expect(page.getByTestId("purchase-review-summary")).toContainText("Extracted items do not match the printed invoice (difference $91.50)");
    await expect(page.getByTestId("purchase-review-summary")).toContainText("BLOCKING");
    await noOverflow(page);
    expect(writes).toEqual([]);
  });

  test(`manual correction clears the warning only when the lines match the printed total at ${viewport.width}px`, async ({ page }) => {
    const writes = await openOcrDraft(page, makeOcrResponse({ subtotal: 106.5, total: 106.5, lines: [{ name: "Lettuce", quantity: 5, unitPrice: 3 }] }));
    const banner = page.getByTestId("ocr-reconciliation-banner");
    await expect(banner).toHaveAttribute("data-status", "incomplete");
    await page.getByRole("button", { name: "Add missing line" }).click();
    await expect(banner).toHaveAttribute("data-status", "incomplete");
    await expect(banner).toContainText("Difference: $91.50");
    await page.getByLabel("Unit price").first().fill("21.3");
    await expect(banner).toHaveAttribute("data-status", "matched");
    await expect(banner).toContainText("Extracted items total $106.50, which matches the invoice subtotal.");
    await page.getByLabel("Unit price").first().fill("20");
    await expect(banner).toHaveAttribute("data-status", "incomplete");
    await expect(banner).toContainText("Difference: $6.50");
    // No client-side confirmation can clear the gap: an override is a server-side audited record on a saved draft.
    await expect(page.getByRole("button", { name: "Record audited override" })).toBeDisabled();
    await expect(page.getByTestId("ocr-override-form")).toContainText("Save the draft first");
    await page.getByLabel("Unit price").first().fill("4");
    await expect(banner).toContainText("Difference: $86.50");
    await expect(page.getByTestId("purchase-review-summary")).toContainText("Extracted items do not match the printed invoice (difference $86.50)");
    await noOverflow(page);
    expect(writes).toEqual([]);
  });

  test(`an unsaved incomplete draft cannot be overridden, so the receive blocker stays at ${viewport.width}px`, async ({ page }) => {
    const writes = await openOcrDraft(page, makeOcrResponse({ subtotal: 106.5, total: 106.5, lines: [{ name: "Lettuce", quantity: 5, unitPrice: 3 }] }));
    const summary = page.getByTestId("purchase-review-summary");
    await expect(summary).toContainText("Extracted items do not match the printed invoice");
    await expect(page.getByLabel(/Reason these lines are correct/)).toBeDisabled();
    await expect(page.getByRole("button", { name: "Record audited override" })).toBeDisabled();
    await expect(summary).toContainText("Extracted items do not match the printed invoice");
    expect(writes).toEqual([]);
  });

  test(`Continue manually keeps the extracted draft checked against the printed invoice at ${viewport.width}px`, async ({ page }) => {
    const writes = await openOcrDraft(page, makeOcrResponse({ subtotal: 106.5, total: 106.5, lines: [{ name: "Lettuce", quantity: 5, unitPrice: 3 }] }));
    await page.getByRole("button", { name: "Continue manually" }).click();
    const banner = page.getByTestId("ocr-reconciliation-banner");
    await expect(banner).toHaveAttribute("data-status", "incomplete");
    // A line edit recomputes the draft totals; the printed-invoice blocker must survive it.
    await page.getByLabel("Unit price").first().fill("4");
    await expect(page.getByTestId("purchase-review-summary")).toContainText("Extracted items do not match the printed invoice (difference $86.50)");
    expect(writes).toEqual([]);
  });

  test(`saving an incomplete OCR draft keeps the printed-invoice check and the receive blocker at ${viewport.width}px`, async ({ page }) => {
    const writes = await openOcrDraft(page, makeOcrResponse({ subtotal: 106.5, total: 106.5, lines: [{ name: "Lettuce", quantity: 5, unitPrice: 3 }] }));
    // The edit recomputes the draft totals; saving then assigns the purchase an id.
    await page.getByLabel("Unit price").first().fill("4");
    await page.getByRole("button", { name: "Save draft" }).first().click();
    await expect(page.getByText(/saved successfully/).first()).toBeVisible();
    expect(writes.filter((entry) => entry.startsWith("POST"))).toHaveLength(1);
    const banner = page.getByTestId("ocr-reconciliation-banner");
    await expect(banner).toHaveAttribute("data-status", "incomplete");
    await expect(banner).toContainText("Difference: $86.50");
    await expect(page.getByTestId("purchase-review-summary")).toContainText("Extracted items do not match the printed invoice (difference $86.50)");
    await expect(page.getByTestId("purchase-review-summary")).toContainText("BLOCKING");
    // Nothing was received: the only writes are the draft save.
    expect(writes.some((entry) => entry.includes("/receive"))).toBe(false);
  });

  test(`a readable total with no printed subtotal is compared with the total, not a phantom $0 subtotal at ${viewport.width}px`, async ({ page }) => {
    const writes = await openOcrDraft(page, makeOcrResponse({ subtotal: null, tax: null, total: 15, lines: [{ name: "Lettuce", quantity: 5, unitPrice: 3 }] }));
    const banner = page.getByTestId("ocr-reconciliation-banner");
    await expect(banner).toHaveAttribute("data-status", "matched");
    await expect(banner).toContainText("matches the invoice total");
    await expect(page.getByTestId("purchase-review-summary")).not.toContainText("do not match the printed invoice");
    expect(writes).toEqual([]);
  });

  test(`a successful extraction shows a confirmation, not a warning, at ${viewport.width}px`, async ({ page }) => {
    const writes = await openOcrDraft(page, makeOcrResponse({ subtotal: 15, total: 15, lines: [{ name: "Lettuce", quantity: 5, unitPrice: 3 }] }));
    const banner = page.getByTestId("ocr-reconciliation-banner");
    await expect(banner).toHaveAttribute("data-status", "matched");
    await expect(banner).toContainText("Extracted items total $15.00, which matches the invoice subtotal.");
    await expect(page.getByRole("button", { name: "Add missing line" })).toHaveCount(0);
    await expect(page.getByTestId("purchase-review-summary")).not.toContainText("do not match the printed invoice");
    await noOverflow(page);
    expect(writes).toEqual([]);
  });

  test(`unreadable invoice totals are shown as not verified, never as matched, at ${viewport.width}px`, async ({ page }) => {
    const writes = await openOcrDraft(page, makeOcrResponse({ subtotal: null, tax: null, total: null, lines: [{ name: "Lettuce", quantity: 5, unitPrice: 3 }] }));
    const banner = page.getByTestId("ocr-reconciliation-banner");
    await expect(banner).toHaveAttribute("data-status", "unverified");
    await expect(banner).toContainText("could not be read");
    await expect(banner).toContainText("not verified");
    await noOverflow(page);
    expect(writes).toEqual([]);
  });
}


test("Clover Daily Close shows the provider, exact figures and unavailable cash at phone width without horizontal overflow", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const organization = makeOrganization({ id: 42, name: "Clover Cafe" });
  const state: MockState = {
    session: makeActiveOwnerSession({
      currentOrganizationId: organization.id,
      currentLocationId: 7,
      enabledModuleKeys: ["PURCHASES", "INVENTORY", "DAILY_CLOSE"],
      organizations: [{ organization, membershipRole: "owner", selected: true }],
    }),
    csrfToken: "csrf-token",
    currentOrganization: organization,
    invitations: [],
    auditEvents: [],
    supportGrants: [],
    squareConnection: null,
    importJobs: [],
    importJob: null,
  };
  await installMockApi(page, state);
  const businessDate = new Date().toLocaleDateString("en-CA");
  const reason = "Cash reconciliation unavailable: Clover did not report the payment type for every paid order.";
  const usage = {
    period: { startAt: "2026-08-30T04:00:00Z", endAt: "2026-08-31T03:59:59Z" },
    coverage: {},
    totals: { theoreticalUsage: null, actualUsage: null, discrepancy: null, discrepancyPercent: null },
    contributingMenuItems: [],
    unmappedVariations: [],
    ingredientUsage: [],
  };
  const snapshot = {
    provider: "clover",
    healthStatus: "Ready with warnings",
    inventoryValue: 1250,
    sales: { provider: "clover", cloverStatus: "connected", locationMapped: true, orders: 4, netSales: 36, netSalesAvailable: true, tax: 4.68, tips: 1.5, deliveryOrders: 1, excludedOrders: 0, grossSales: null, discounts: null, refunds: null, cancelledOrders: null },
    usage,
    foodCost: { available: false, usageCostCents: null, netSalesCents: 3600, percent: null, unavailableReason: "Usage cost is not complete for this day." },
    variance: { quantity: null, percent: null, value: null },
    reconciliation: { recordedWasteQuantity: 0, recordedWasteCost: 0, otherAdjustmentQuantity: 0 },
    cashReconciliation: { status: "unavailable", mode: "clover_cash_tenders", expectedCash: null, openingFloat: null, cashPayments: null, cashRefunds: null, paidIn: null, paidOut: null, closedCash: null, reason, varianceStatus: "unavailable", varianceUnavailableReason: reason },
    attentionItems: [{ type: "clover_cash_unavailable", title: "Cash reconciliation unavailable", severity: "info", detail: reason }],
    manualReconciliation: {},
    readyToFinalize: true,
  };
  const session = { id: 9, organizationId: 42, locationId: 7, businessDate, status: "DRAFT", summarySnapshot: {}, usageSnapshot: {}, exceptionsSnapshot: [], notes: "", completedAt: null, completedByUserId: null, createdByUserId: 1, createdAt: nowIso(), updatedAt: nowIso(), currentSnapshot: snapshot };
  await page.route("**/api/pilot/daily-close**", async (route) => {
    await jsonResponse(route, { session, snapshot, usage, exceptions: [], history: [session], location: { id: 7, name: "Queen St Cafe", timezone: "America/Toronto" }, businessDate, square: null });
  });

  await page.goto("/app/daily-close", { waitUntil: "domcontentloaded" });
  await expect(page.locator("h1").filter({ hasText: "Daily Close" })).toBeVisible();
  await expect(page.getByTestId("clover-net-sales")).toHaveText("$36.00");
  await expect(page.getByTestId("clover-food-cost")).toHaveText("Unavailable");
  await expect(page.getByText("Open Clover settings").first()).toBeVisible();
  await expect(page.getByText("Expected cash", { exact: true })).toBeVisible();
  await expect(page.getByTestId("variance-unavailable")).toContainText(reason);
  await expect(page.locator("body")).not.toContainText("Square");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 1024 }]) {
  test(`inventory supplier dialog shows a failed save inside the dialog at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const organization = makeOrganization({ id: 5, name: "Starter Cafe" });
    const state: MockState = {
      session: makeActiveOwnerSession({
        currentOrganizationId: organization.id,
        currentLocationId: 9,
        enabledModuleKeys: ["PURCHASES", "INVENTORY"],
        organizations: [{ organization, membershipRole: "owner", selected: true }],
      }),
      csrfToken: "csrf-token",
      currentOrganization: organization,
      invitations: [],
      auditEvents: [],
      supportGrants: [],
      squareConnection: null,
      importJobs: [],
      importJob: null,
    };
    enableEmptyPurchaseWorkflow(state, makeEmptyPurchaseFlowState());
    await installMockApi(page, state);
    // Registered after the shared mock so it takes precedence: the server rejects the supplier save.
    await page.route("**/api/pilot/suppliers", async (route) => {
      if (route.request().method() === "POST") {
        await jsonResponse(route, { error: "Supplier save failed on the server." }, 500);
        return;
      }
      await jsonResponse(route, { suppliers: [] });
    });

    await page.goto("/app/inventory", { waitUntil: "domcontentloaded" });
    await page.getByRole("tab", { name: /Suppliers/ }).click();
    await page.getByRole("button", { name: "Add supplier" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Supplier name").fill("Harbour Dry Goods");
    await dialog.getByRole("button", { name: "Create supplier" }).click();

    const alert = dialog.getByRole("alert");
    await expect(alert).toContainText("Supplier save failed on the server.");
    await expect(page.getByRole("alert")).toHaveCount(1);
    await expect(alert).toBeInViewport();
    // Inside the viewport is not enough: the dialog's sticky header or overlay must not cover the message.
    const uncovered = await alert.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return hit !== null && element.contains(hit);
    });
    expect(uncovered).toBe(true);
    await expect(dialog.getByLabel("Supplier name")).toHaveValue("Harbour Dry Goods");
  });
}

for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 1024 }]) {
  test(`inventory create-item dialog shows a failed save uncovered below its sticky header at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const organization = makeOrganization({ id: 5, name: "Starter Cafe" });
    const state: MockState = {
      session: makeActiveOwnerSession({
        currentOrganizationId: organization.id,
        currentLocationId: 9,
        enabledModuleKeys: ["PURCHASES", "INVENTORY"],
        organizations: [{ organization, membershipRole: "owner", selected: true }],
      }),
      csrfToken: "csrf-token",
      currentOrganization: organization,
      invitations: [],
      auditEvents: [],
      supportGrants: [],
      squareConnection: null,
      importJobs: [],
      importJob: null,
    };
    enableEmptyPurchaseWorkflow(state, makeEmptyPurchaseFlowState());
    await installMockApi(page, state);
    // Registered after the shared mock so it takes precedence: the server rejects the supplier save.
    await page.route("**/api/pilot/suppliers", (route) => jsonResponse(route, { suppliers: [] }));
    await page.route("**/api/pilot/inventory/items", async (route) => {
      if (route.request().method() === "POST") {
        await jsonResponse(route, { error: "Item save failed on the server." }, 500);
        return;
      }
      await route.fallback();
    });

    await page.goto("/app/inventory", { waitUntil: "domcontentloaded" });
    if (viewport.width < 640) await page.getByRole("button", { name: "Open inventory actions" }).click();
    await page.getByRole("button", { name: "Create item" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Item name").fill("Test flour");
    // The submit button is at the bottom of a long form, so the dialog is scrolled when the error arrives.
    await dialog.getByRole("button", { name: "Create item" }).last().click();

    const alert = dialog.getByRole("alert");
    await expect(alert).toContainText("Item save failed on the server.");
    await expect(page.getByRole("alert")).toHaveCount(1);
    await expect(alert).toBeInViewport();
    // Inside the viewport is not enough: the dialog's sticky header or overlay must not cover the message.
    const uncovered = await alert.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return hit !== null && element.contains(hit);
    });
    expect(uncovered).toBe(true);
    await expect(dialog.getByLabel("Item name")).toHaveValue("Test flour");
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Negative on-hand caused by verified POS sales (#237, owner decision #199 Option A): exact quantities, no overflow.
// ---------------------------------------------------------------------------------------------------------------
const negativeBeef = {
  inventoryItemId: 31,
  inventoryItemName: "Beef",
  unit: "kg",
  onHand: -1.8,
  shortfall: 1.8,
  cause: "pos_sale",
  provider: "Square",
  posConsumedQuantity: 1.8,
  orderCount: 1,
  reviewOrderCount: 0,
  crossedZeroAt: "2026-08-30T16:00:00",
  lastPosSaleAt: "2026-08-30T16:00:00",
  explanation: "1 Square order used 1.8 kg before enough stock was received; on hand is -1.8 kg. Record the delivery or count the item to reconcile.",
};

async function negativeStockWorld(page: Page) {
  const organization = makeOrganization({ id: 61, name: "Negative Cafe" });
  const state: MockState = {
    session: makeActiveOwnerSession({
      currentOrganizationId: organization.id,
      currentLocationId: 8,
      enabledModuleKeys: ["PURCHASES", "INVENTORY", "REORDER_PLANS", "DAILY_CLOSE"],
      organizations: [{ organization, membershipRole: "owner", selected: true }],
    }),
    csrfToken: "csrf-token",
    currentOrganization: organization,
    invitations: [],
    auditEvents: [],
    supportGrants: [],
    squareConnection: null,
    importJobs: [],
    importJob: null,
  };
  await installMockApi(page, state);
  await page.route("**/api/pilot/inventory/negative-stock", (route) => jsonResponse(route, { count: 1, posCausedCount: 1, items: [negativeBeef] }));
  return organization;
}

for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 1024 }]) {
  test(`Reorder shows the POS-caused negative quantity and its evidence at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await negativeStockWorld(page);
    const suggestion = {
      id: 31, inventoryItemId: 31, inventoryItemName: "Beef", category: "Meat", supplier: "Cedar Meats", supplierArchived: false,
      currentQuantity: -1.8, unit: "kg", minimumQuantity: 2, parLevel: 10, suggestedQuantity: 11.8, adjustedQuantity: 11.8,
      latestPurchasePrice: 2, purchaseUnit: "kg", conversionFactor: 1, suggestedPurchaseQuantity: 11.8, estimateStatus: "complete",
      estimatedCost: 23.6, stockStatus: "Out of stock", status: "Needs ordering", daysRemaining: null,
    };
    await page.route("**/api/pilot/reorder-plan", (route) => jsonResponse(route, { suggestions: [suggestion], groupedBySupplier: [], activeInventoryItemCount: 1, inventoryItems: [], refreshedAt: "2026-08-30T16:00:00Z" }));
    await page.route("**/api/pilot/reorder-plans", (route) => jsonResponse(route, { plans: [] }));

    await page.goto("/app/reorder-plan", { waitUntil: "domcontentloaded" });
    const note = page.getByTestId("negative-stock-31");
    await expect(note).toHaveText(negativeBeef.explanation);
    await expect(page.getByRole("cell", { name: /-1\.8 \/ 10 kg/ })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  });

  test(`Inventory flags the POS-caused negative item with the actual quantity at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await negativeStockWorld(page);
    const item = {
      id: 31, organizationId: 61, locationId: 8, supplierId: null, name: "Beef", normalizedName: "beef", category: "Meat", stockUnit: "kg",
      currentOnHand: -1.8, minQuantity: 2, parLevel: 10, preferredSupplierName: "Cedar Meats", latestPurchasePrice: 2, lastPurchaseUnit: "kg",
      lastPurchaseConversionFactor: 1, lastReceivedAt: null, lastCountedAt: null, averageDailyUsage: null, estimatedCostMethod: "latest_purchase_price",
      active: true, notes: "", createdByUserId: 1, updatedByUserId: 1, createdAt: null, updatedAt: null,
    };
    await page.route("**/api/pilot/inventory", (route) => jsonResponse(route, { items: [item], movements: [], countSessions: [], reorderPlan: { suggestions: [], groupedBySupplier: [] }, summary: {} }));
    await page.route("**/api/pilot/suppliers", (route) => jsonResponse(route, { suppliers: [] }));

    await page.goto("/app/inventory", { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("negative-stock-31")).toHaveText("Below zero: -1.8 kg · Square sales ahead of receipt");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  });

  test(`Daily Close lists the negative position in the existing attention panel at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await negativeStockWorld(page);
    const businessDate = new Date().toLocaleDateString("en-CA");
    const usage = {
      period: { startAt: "2026-08-30T04:00:00Z", endAt: "2026-08-31T03:59:59Z" }, coverage: {},
      totals: { theoreticalUsage: 0, actualUsage: null, discrepancy: null, discrepancyPercent: null },
      contributingMenuItems: [], unmappedVariations: [], ingredientUsage: [],
    };
    const detail = "On hand: Beef -1.8 kg (Square sales).";
    const snapshot = {
      healthStatus: "Ready with warnings", inventoryValue: 0,
      sales: { orders: 0, grossSales: 0, discounts: 0, netSales: 0, tax: 0, tips: 0, refunds: 0, cancelledOrders: 0, locationMapped: true },
      usage, variance: { quantity: null, percent: null, value: 0 },
      reconciliation: { theoreticalPosUsage: 0, recordedWasteQuantity: 0, recordedWasteCost: 0, otherAdjustmentQuantity: 0, physicalCountCorrectionQuantity: 0, unexplainedVarianceQuantity: null },
      cashReconciliation: { status: "unavailable", varianceStatus: "unavailable", expectedCash: null, overShort: null },
      negativeStock: { count: 1, posCausedCount: 1, items: [negativeBeef] },
      attentionItems: [{ type: "negative_stock", title: "1 item below zero on hand", severity: "warning", href: "/app/reorder-plan", label: "Review stock", detail }],
      manualReconciliation: {}, readyToFinalize: true,
    };
    const session = { id: 4, organizationId: 61, locationId: 8, businessDate, status: "DRAFT", summarySnapshot: {}, usageSnapshot: {}, exceptionsSnapshot: [], notes: "", completedAt: null, completedByUserId: null, createdByUserId: 1, createdAt: null, updatedAt: null };
    await page.route("**/api/pilot/daily-close**", (route) => jsonResponse(route, { session, snapshot, usage, exceptions: [], history: [session], location: { id: 8, name: "Queen St Cafe", timezone: "America/Toronto" }, businessDate, square: null }));

    await page.goto("/app/daily-close", { waitUntil: "domcontentloaded" });
    const panel = page.locator(".daily-close-exceptions");
    await expect(panel).toContainText("1 item below zero on hand");
    await expect(panel).toContainText(detail);
    await expect(panel.getByRole("link", { name: "Review stock" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  });
}

for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 1024 }]) {
  test(`Daily Close shows a cancelled-after-consumption negative as a review state, not a ready close, at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await negativeStockWorld(page);
    const businessDate = new Date().toLocaleDateString("en-CA");
    const usage = { period: { startAt: "2026-08-30T04:00:00Z", endAt: "2026-08-31T03:59:59Z" }, coverage: {}, totals: { theoreticalUsage: null, actualUsage: null, discrepancy: null, discrepancyPercent: null }, contributingMenuItems: [], unmappedVariations: [], ingredientUsage: [] };
    const reviewDetail = "On hand: Chicken -0.08 kg (Clover sales, order under review).";
    const snapshot = {
      provider: "clover", healthStatus: "Ready with warnings", inventoryValue: 0,
      sales: { provider: "clover", cloverStatus: "connected", locationMapped: true, orders: 0, netSales: 0, netSalesAvailable: true, tax: 0, tips: 0, deliveryOrders: 0, excludedOrders: 1, grossSales: null, discounts: null, refunds: null, cancelledOrders: 0 },
      usage, foodCost: { available: false, usageCostCents: null, netSalesCents: 0, percent: null, unavailableReason: "Usage cost is not complete for this day." },
      variance: { quantity: null, percent: null, value: null },
      reconciliation: { recordedWasteQuantity: 0, recordedWasteCost: 0, otherAdjustmentQuantity: 0 },
      cashReconciliation: { status: "unavailable", mode: "clover_cash_tenders", expectedCash: null, reason: "Cash reconciliation unavailable.", varianceStatus: "unavailable", overShort: null },
      negativeStock: { count: 1, posCausedCount: 1, items: [{ ...negativeBeef, inventoryItemName: "Chicken", onHand: -0.08, provider: "Clover", reviewOrderCount: 1 }] },
      attentionItems: [
        { type: "clover_cancelled_after_inventory", title: "Cancelled order already used stock", severity: "warning", href: "/app/square", label: "Review Clover", detail: "Stock was used and not restored." },
        { type: "negative_stock", title: "1 item below zero on hand", severity: "warning", href: "/app/reorder-plan", label: "Review stock", detail: reviewDetail },
      ],
      manualReconciliation: {}, readyToFinalize: true,
    };
    const session = { id: 5, organizationId: 61, locationId: 8, businessDate, status: "DRAFT", summarySnapshot: {}, usageSnapshot: {}, exceptionsSnapshot: [], notes: "", completedAt: null, completedByUserId: null, createdByUserId: 1, createdAt: null, updatedAt: null };
    await page.route("**/api/pilot/daily-close**", (route) => jsonResponse(route, { session, snapshot, usage, exceptions: ["Clover order cancelled after inventory was applied."], history: [session], location: { id: 8, name: "Queen St Cafe", timezone: "America/Toronto" }, businessDate, square: null }));

    await page.goto("/app/daily-close", { waitUntil: "domcontentloaded" });
    const panel = page.locator(".daily-close-exceptions");
    await expect(panel).toContainText("Cancelled order already used stock");
    await expect(panel).toContainText(reviewDetail);
    await expect(page.getByText("Ready with warnings", { exact: true }).first()).toBeVisible();
    await expect(page.getByTestId("clover-food-cost")).toHaveText("Unavailable");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  });
}

async function cloverReportsWorld(page: Page, sales: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const organization = makeOrganization({ id: 71, name: "Clover Cafe" });
  const state: MockState = {
    session: makeActiveOwnerSession({
      currentOrganizationId: organization.id,
      currentLocationId: 9,
      enabledModuleKeys: ["INVENTORY", "REPORTING", "DAILY_CLOSE"],
      organizations: [{ organization, membershipRole: "owner", selected: true }],
    }),
    csrfToken: "csrf-token",
    currentOrganization: organization,
    invitations: [],
    auditEvents: [],
    supportGrants: [],
    squareConnection: null,
    importJobs: [],
    importJob: null,
  };
  await installMockApi(page, state);
  const base = {
    verified: { orderCount: 4, netItemSales: 36, tax: 4.68, tips: 1.5 }, grossItemSales: null, discounts: null, refunds: null, cancelledOrderCount: null, currency: "CAD",
    source: "clover_orders", provider: "clover", orderCount: 4, unitsSold: 2, excludedOrderCount: 0, refundOrderCount: 0, byMenuItemUnavailableReason: null, unmappedLines: [],
    byMenuItem: [{ menuItemId: null, name: "Chicken Plate", category: "", quantity: 2, grossAmount: null, netAmount: null, costAvailable: false, estimatedFoodCostPercent: null, quantityDelta: 2, quantityDeltaPercent: null }],
  };
  const report = {
    provider: "clover", scope: { locationName: "Queen St Cafe" }, period: { view: "daily", startDate: "2026-08-30", endDate: "2026-08-30", priorStartDate: null, priorEndDate: null },
    sales: { ...base, ...sales }, purchasing: {}, inventory: {}, variance: {}, changes: null, exceptions: [], generatedAt: "2026-08-31T10:00:00Z",
    costing: { estimatedFoodCostPercent: 11.11, costCoveragePercent: null, costReadySalesAmount: null, totalMappedMenuSalesAmount: null },
    usageVariance: { valid: false, message: "Physical usage variance is not available for Clover locations yet.", rows: [] }, ...extra,
  };
  await page.route("**/api/pilot/reports**", (route) => {
    const requested = new URL(route.request().url());
    const startDate = requested.searchParams.get("startDate") ?? report.period.startDate;
    const endDate = requested.searchParams.get("endDate") ?? report.period.endDate;
    return jsonResponse(route, { ...report, period: { ...report.period, view: "weekly", startDate, endDate } });
  });
  return report;
}

const noHorizontalScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 1024 }]) {
  test(`Clover Owner Report shows verified figures and unavailable fields at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await cloverReportsWorld(page, { status: "available", available: true, unavailableReason: null, netItemSales: 36, tax: 4.68, tips: 1.5, totalCollected: 42.18 });
    await page.goto("/app/dashboard?view=daily", { waitUntil: "domcontentloaded" });
    await expect(page.getByText("$42.18")).toBeVisible();
    await expect(page.getByTestId("sales-unavailable")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Daily summary" })).toBeVisible();
    await expect(page.getByText("Received purchases")).toBeVisible();
    await expect(page.getByText("Sales trend")).toHaveCount(0);
    await expect(page.getByText("$0.00")).toHaveCount(0);
    expect(await noHorizontalScroll(page)).toBeLessThanOrEqual(0);
  });

  test(`Clover Owner Report explains unavailable sales instead of showing $0 at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await cloverReportsWorld(page, { status: "unavailable", available: false, unavailableReason: "No verified paid Clover orders are stored for this period. Fetch recent orders in Clover settings if sales are expected.", netItemSales: null, tax: null, tips: null, totalCollected: null, orderCount: 0, unitsSold: null, byMenuItem: [] }, { costing: { estimatedFoodCostPercent: null, costCoveragePercent: null, costReadySalesAmount: null, totalMappedMenuSalesAmount: null } });
    await page.goto("/app/dashboard?view=daily", { waitUntil: "domcontentloaded" });
    const notice = page.getByTestId("sales-unavailable");
    await expect(notice).toContainText("Data unavailable");
    await expect(notice).toContainText("No verified paid Clover orders are stored");
    await expect(page.getByText("Total collected")).toBeVisible();
    await expect(page.getByText("Unavailable").first()).toBeVisible();
    await expect(page.getByText("$0.00")).toHaveCount(0);
    expect(await noHorizontalScroll(page)).toBeLessThanOrEqual(0);
  });

  test(`Clover Owner Report partly verified period labels incomplete totals at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await cloverReportsWorld(page, { status: "partial", available: false, unavailableReason: "1 Clover order(s) in this period are excluded because they have a refund.", netItemSales: null, tax: null, tips: null, totalCollected: null, excludedOrderCount: 1, refundOrderCount: 1 });
    await page.goto("/app/dashboard?view=daily", { waitUntil: "domcontentloaded" });
    const notice = page.getByTestId("sales-unavailable");
    await expect(notice).toContainText("Partially verified data");
    await expect(page.getByText("Total collected")).toBeVisible();
    await expect(page.getByText("Unavailable").first()).toBeVisible();
    await expect(page.getByText("$0.00")).toHaveCount(0);
    expect(await noHorizontalScroll(page)).toBeLessThanOrEqual(0);
  });

  test(`Owner Report error state offers a retry and recovers at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await cloverReportsWorld(page, { status: "available", available: true, unavailableReason: null, netItemSales: 36, tax: 4.68, tips: 1.5, totalCollected: 42.18 });
    let fail = true;
    const working = async (route: any) => jsonResponse(route, { error: "Reports are temporarily unavailable." }, 503);
    await page.route("**/api/pilot/reports**", async (route) => {
      if (fail) return working(route);
      return route.fallback();
    });
    await page.goto("/app/dashboard?view=daily", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("alert")).toContainText("Reports are temporarily unavailable.");
    await expect(page.getByText("$42.18")).toHaveCount(0);
    fail = false;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByText("$42.18")).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(await noHorizontalScroll(page)).toBeLessThanOrEqual(0);
  });
}
