import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { calendarWeekRange, type ReportDateRange } from "./reports/reportDateRange";
import { ReportsWorkspace, type ReportAvailability, type ReportMetric, type ReportsWorkspaceSnapshot } from "./reports/ReportsWorkspace";
import { downloadReportExport } from "./reports/reportExports";
import { fetchPilotReport, type PilotReportResponse } from "./pilotApi";
import { usePilotSession } from "./PilotSessionProvider";
import { locationDateKey } from "./workspace/timezone";
import { formatMoney, formatNumber } from "./workspace/pilotWorkspaceUtils";

type ReportView = "daily" | "weekly";
const unavailable = (value: unknown) => value == null ? "Unavailable" : formatMoney(Number(value));
const numberLabel = (value: unknown) => value == null ? "Unavailable" : formatNumber(Number(value));
const availability = (status: unknown, value: unknown): ReportAvailability => status === "partial" ? "partial" : status === "unavailable" || value == null ? "unavailable" : Number(value) === 0 ? "zero" : "available";
const metricChange = (value: Record<string, any> | null | undefined, favourableDirection: "up" | "down"): ReportMetric["change"] => {
  if (!value || value.percent == null) return undefined;
  const delta = Number(value.delta ?? 0);
  return { value: `${Math.abs(Number(value.percent)).toFixed(1)}%`, direction: delta === 0 ? "flat" : delta > 0 ? "up" : "down", favourableDirection };
};

function snapshotFrom(data: PilotReportResponse): ReportsWorkspaceSnapshot {
  const sales = data.sales; const coverage = sales.coverage; const coverageStatus = coverage?.status ?? (sales.status === "partial" ? "partial" : sales.status === "unavailable" || sales.available === false ? "unavailable" : undefined); const salesStatus: ReportAvailability = coverageStatus === "partial" ? "partial" : coverageStatus === "unavailable" ? "unavailable" : coverageStatus === "verified" && coverage?.confirmedZero ? "zero" : sales.totalCollected === 0 && coverageStatus !== "verified" ? "unavailable" : sales.totalCollected === 0 ? "zero" : "available";
  const purchase = data.purchasing as Record<string, any>; const inventory = data.inventory as Record<string, any>;
  const priorCoverage = (data.period as any).priorCoverage ?? (sales as any).priorCoverage;
  const bothPeriodsVerified = coverage?.status === "verified" && priorCoverage?.status === "verified";
  const unmappedStatus = data.costing.unmappedRefundStatus === "partial_unallocated" ? "unavailable" : data.costing.unmappedNetSalesAfterRefundsAmount == null ? "unavailable" : availability("available", data.costing.unmappedNetSalesAfterRefundsAmount);
  const salesMetrics: ReportMetric[] = [
    { label: "Total collected", value: unavailable(sales.totalCollected), availability: availability(salesStatus, sales.totalCollected), change: bothPeriodsVerified ? metricChange(data.changes?.sales, "up") : undefined },
    { label: "Orders", value: salesStatus === "unavailable" ? "Unavailable" : numberLabel(sales.orderCount), availability: salesStatus },
    { label: "Units sold", value: numberLabel(sales.unitsSold), availability: availability(salesStatus, sales.unitsSold) },
    { label: "Net unmapped sales", value: unmappedStatus === "unavailable" ? "Unavailable" : unavailable(data.costing.unmappedNetSalesAfterRefundsAmount), availability: unmappedStatus, helper: data.costing.unmappedRefundStatus === "partial_unallocated" ? "Partial refunds cannot be allocated to individual unmapped lines." : "Authoritative POS lines without a Flowtally mapping, after only fully attributable refunds." },
  ];
  const purchaseValue = purchase.receivedSpend ?? purchase.receivedTotal;
  return { generatedAt: data.generatedAt, salesStatus, salesStatusMessage: coverage?.reason ?? sales.unavailableReason ?? (salesStatus === "partial" ? "Only verified sales are included; incomplete orders remain excluded." : undefined), overview: { metrics: [...salesMetrics.slice(0, 3), { label: "Food cost", value: data.costing.estimatedFoodCostPercent == null ? "Unavailable" : `${data.costing.estimatedFoodCostPercent.toFixed(1)}%`, availability: data.costing.estimatedFoodCostPercent == null ? "unavailable" : "available", helper: "Based on mapped sales and authoritative inventory cost." }], salesTrend: [], purchaseTrend: [{ label: "Selected period", value: typeof purchaseValue === "number" ? purchaseValue : null, displayValue: unavailable(purchaseValue), availability: purchaseValue == null ? "unavailable" : availability("available", purchaseValue) }] }, sales: { metrics: salesMetrics, byItem: sales.byMenuItem.slice(0, 20).map((row) => ({ label: String(row.name ?? "Unmapped item"), value: unavailable(row.netAmount ?? row.grossAmount), helper: row.costAvailable ? undefined : "Cost unavailable" })), itemAvailabilityMessage: sales.byMenuItemUnavailableReason ?? undefined }, purchases: { metrics: [{ label: "Received spend", value: unavailable(purchaseValue), change: metricChange(data.changes?.purchaseSpend, "down") }, { label: "Pending review", value: unavailable(purchase.pendingSpend ?? purchase.pendingTotal), availability: purchase.pendingSpend == null && purchase.pendingTotal == null ? "unavailable" : "partial" }], receivedSpendLabel: unavailable(purchaseValue), pendingSpendLabel: unavailable(purchase.pendingSpend ?? purchase.pendingTotal), historyCountLabel: numberLabel(purchase.historyCount ?? purchase.invoiceCount) }, inventory: { metrics: [{ label: "On-hand value", value: unavailable(inventory.onHandValue ?? inventory.totalValue) }, { label: "Exceptions", value: numberLabel((data.exceptions ?? []).length) }], exceptions: [...(data.exceptions ?? []).slice(0, 12).map((entry) => ({ label: String(entry.title ?? entry.type ?? "Exception"), value: "Review", helper: String(entry.detail ?? "Authoritative review required.") })), ...(!data.usageVariance.valid ? [{ label: "Usage variance", value: "Unavailable", helper: data.usageVariance.message ?? "Physical usage variance is not available for this period." }] : [])] }, exports: { bookkeepingReady: true, historyReady: true, auditReady: true, notes: ["Bookkeeping includes received, financially valid invoices only.", "Purchase history includes every status and correction lineage.", "Audit export follows every cursor until the server reports complete."] } };
}

export function PilotReportsPage({ initialView = "daily" }: { initialView?: ReportView }) {
  const { currentLocation, membershipRole } = usePilotSession();
  const today = useMemo(() => locationDateKey(new Date().toISOString(), currentLocation?.timezone ?? "America/Toronto"), [currentLocation?.timezone]);
  const [range, setRange] = useState<ReportDateRange>(() => calendarWeekRange(today)); const [data, setData] = useState<PilotReportResponse | null>(null); const [status, setStatus] = useState<"loading" | "loaded" | "error">("loading"); const [error, setError] = useState<string | null>(null); const [exportState, setExportState] = useState<Partial<Record<"bookkeeping" | "history" | "audit", { status: "loading" | "success" | "error"; message?: string }>>>({}); const requestId = useRef(0);
  const load = useCallback(async (next: ReportDateRange) => { const id = ++requestId.current; setStatus("loading"); setError(null); setData(null); try { const response = initialView === "daily" ? await fetchPilotReport("daily", next.startDate) : await fetchPilotReport("weekly", { startDate: next.startDate, endDate: next.endDate }); if (id !== requestId.current) return; setData(response); setStatus("loaded"); } catch (err) { if (id !== requestId.current) return; setStatus("error"); setError(err instanceof Error ? err.message : "Could not load the report."); } }, [initialView]);
  useEffect(() => { void load(range); }, [load, range]);
  const onRangeChange = (next: ReportDateRange) => { setRange(next); };
  const onExport = async (kind: "bookkeeping" | "history" | "audit") => { setExportState((current) => ({ ...current, [kind]: { status: "loading" } })); try { await downloadReportExport(kind, range); setExportState((current) => ({ ...current, [kind]: { status: "success" } })); } catch (err) { setExportState((current) => ({ ...current, [kind]: { status: "error", message: err instanceof Error ? err.message : "Export failed." } })); } };
  const empty = { sales: { status: "unavailable", available: false, grossItemSales: null, totalCollected: null, orderCount: 0, unitsSold: null, byMenuItem: [], unmappedLines: [] }, costing: { estimatedFoodCostPercent: null, costCoveragePercent: null, costReadySalesAmount: null, totalMappedMenuSalesAmount: null }, purchasing: {}, inventory: {}, exceptions: [], generatedAt: "", period: {}, scope: {}, variance: {}, usageVariance: { valid: false, rows: [] }, changes: null } as PilotReportResponse;
  const exportStateWithRetry = Object.fromEntries(Object.entries(exportState).map(([kind, state]) => [kind, state ? { ...state, onRetry: () => void onExport(kind as "bookkeeping" | "history" | "audit") } : state])) as typeof exportState;
  return <ReportsWorkspace today={today} initialRange={range} snapshot={snapshotFrom(data ?? empty)} initialSection="overview" onRangeChange={onRangeChange} onExport={membershipRole ? onExport : undefined} rangeStatus={status} loadedRange={range} rangeError={error ?? undefined} onRetry={() => void load(range)} exportState={exportStateWithRetry} />;
}
