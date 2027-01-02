import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { calendarWeekRange, type ReportDateRange } from "./reports/reportDateRange";
import { PeriodPicker, periodLabel, selectedBusinessDate } from "./reports/PeriodPicker";
import { ReportsWorkspace, sections, type ReportSection, type ReportAvailability, type ReportMetric, type ReportsWorkspaceSnapshot } from "./reports/ReportsWorkspace";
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
  const sales = data.sales; const coverage = sales.coverage; const coverageStatus = coverage?.status ?? (sales.status === "partial" ? "partial" : sales.status === "unavailable" || sales.available === false ? "unavailable" : undefined); const salesStatus: ReportAvailability = coverageStatus === "partial" ? "partial" : coverageStatus === "unavailable" ? "unavailable" : coverageStatus === "verified" && coverage?.confirmedZero === true ? "zero" : coverageStatus === "verified" ? "available" : sales.totalCollected === 0 ? "unavailable" : "available";
  const purchase = data.purchasing as Record<string, any>; const inventory = data.inventory as Record<string, any>;
  const priorCoverage = (data.period as any).priorCoverage ?? (sales as any).priorCoverage;
  const bothPeriodsVerified = coverage?.status === "verified" && priorCoverage?.status === "verified";
  const unmappedStatus = salesStatus === "unavailable" || data.costing.unmappedRefundStatus === "partial_unallocated" ? "unavailable" : salesStatus === "partial" ? "partial" : data.costing.unmappedNetSalesAfterRefundsAmount == null ? "unavailable" : availability("available", data.costing.unmappedNetSalesAfterRefundsAmount);
  const salesMetrics: ReportMetric[] = [
    { label: "Total collected", value: unavailable(sales.totalCollected), availability: availability(salesStatus, sales.totalCollected), change: bothPeriodsVerified ? metricChange(data.changes?.sales, "up") : undefined },
    { label: "Orders", value: salesStatus === "unavailable" ? "Unavailable" : numberLabel(sales.orderCount), availability: salesStatus },
    { label: "Units sold", value: numberLabel(sales.unitsSold), availability: availability(salesStatus, sales.unitsSold) },
    { label: "Net unmapped sales", value: unmappedStatus === "unavailable" ? "Unavailable" : unavailable(data.costing.unmappedNetSalesAfterRefundsAmount), availability: unmappedStatus, helper: data.costing.unmappedRefundStatus === "partial_unallocated" ? "Partial refunds cannot be allocated to individual unmapped lines." : "Authoritative POS lines without a Flowtally mapping, after only fully attributable refunds." },
  ];
  const purchaseValue = purchase.spend;
  const inventoryValue = inventory.summary?.inventoryValue;
  return { generatedAt: data.generatedAt, salesStatus, salesStatusMessage: coverage?.reason ?? sales.unavailableReason ?? (salesStatus === "partial" ? "Only verified sales are included; incomplete orders remain excluded." : undefined), overview: { metrics: [...salesMetrics.slice(0, 3), { label: "Food cost", value: data.costing.estimatedFoodCostPercent == null ? "Unavailable" : `${data.costing.estimatedFoodCostPercent.toFixed(1)}%`, availability: data.costing.estimatedFoodCostPercent == null ? "unavailable" : "available", helper: "Based on mapped sales and authoritative inventory cost." }], salesTrend: [], purchaseTrend: [{ label: "Selected period", value: typeof purchaseValue === "number" ? purchaseValue : null, displayValue: unavailable(purchaseValue), availability: purchaseValue == null ? "unavailable" : availability("available", purchaseValue) }] }, sales: { metrics: salesMetrics, byItem: sales.byMenuItem.slice(0, 20).map((row) => ({ label: String(row.name ?? "Unmapped item"), value: unavailable(row.netAmount ?? row.grossAmount), helper: row.costAvailable ? undefined : "Cost unavailable" })), itemAvailabilityMessage: sales.byMenuItemUnavailableReason ?? undefined }, purchases: { metrics: [{ label: "Received spend", value: unavailable(purchaseValue), change: metricChange(data.changes?.purchaseSpend, "down") }, { label: "Pending review", value: unavailable(purchase.pendingSpend ?? purchase.pendingTotal), availability: purchase.pendingSpend == null && purchase.pendingTotal == null ? "unavailable" : "partial" }], receivedSpendLabel: unavailable(purchaseValue), pendingSpendLabel: unavailable(purchase.pendingSpend ?? purchase.pendingTotal), historyCountLabel: numberLabel(purchase.historyCount ?? purchase.invoiceCount) }, inventory: { metrics: [{ label: "On-hand value", value: unavailable(inventoryValue) }, { label: "Exceptions", value: numberLabel((data.exceptions ?? []).length) }], exceptions: [...(data.exceptions ?? []).slice(0, 12).map((entry) => ({ label: String(entry.title ?? entry.type ?? "Exception"), value: "Review", helper: String(entry.detail ?? "Authoritative review required.") })), ...(!data.usageVariance.valid ? [{ label: "Usage variance", value: "Unavailable", helper: data.usageVariance.message ?? "Physical usage variance is not available for this period." }] : [])] }, exports: { bookkeepingReady: true, historyReady: true, auditReady: true, notes: ["Bookkeeping includes received, financially valid invoices only.", "Purchase history includes every status and correction lineage.", "Audit export follows every cursor until the server reports complete."] } };
}

/**
 * With `initialView` this is the Dashboard's Daily (one business date) or Weekly (one Monday–Sunday week) view,
 * driven by `?date=`. Without it, it is the Reports screen with its date range picker.
 */
export function PilotReportsPage({ initialView }: { initialView?: ReportView }) {
  const { currentLocation, membershipRole } = usePilotSession();
  const [params, setParams] = useSearchParams();
  const today = locationDateKey(new Date().toISOString(), currentLocation?.timezone ?? "America/Toronto");
  const [customSelection, setCustomSelection] = useState<ReportDateRange>(() => calendarWeekRange(today));
  const date = selectedBusinessDate(params.get("date"), today);
  const week = calendarWeekRange(date);
  const weekInProgress = initialView === "weekly" && week.endDate >= today;
  // Unelapsed days are never requested, so they cannot be reported as missing sales.
  const { startDate, endDate } = initialView === "daily" ? { startDate: date, endDate: date } : initialView === "weekly" ? { startDate: week.startDate, endDate: weekInProgress ? today : week.endDate } : customSelection;
  const range: ReportDateRange = useMemo(() => ({ startDate, endDate, preset: initialView ? "custom" : customSelection.preset }), [startDate, endDate, initialView, customSelection.preset]);
  const key = `${currentLocation?.id}:${startDate}:${endDate}`;
  const [result, setResult] = useState<{ key: string; data: PilotReportResponse | null; error: string | null } | null>(null);
  const [exportState, setExportState] = useState<Partial<Record<"bookkeeping" | "history" | "audit", { status: "loading" | "success" | "error"; message?: string }>>>({});
  const requestId = useRef(0);
  const currentKey = useRef(key);
  currentKey.current = key;
  const load = useCallback(async () => {
    const id = ++requestId.current;
    setResult(null);
    try {
      const response = await fetchPilotReport("weekly", { startDate, endDate });
      if (id !== requestId.current) return;
      if (response.period?.startDate !== startDate || response.period?.endDate !== endDate) {
        setResult({ key, data: null, error: "The report service returned a different date range than requested." });
        return;
      }
      setResult({ key, data: response, error: null });
    } catch (err) {
      if (id !== requestId.current) return;
      setResult({ key, data: null, error: err instanceof Error ? err.message : "Could not load the report." });
    }
  }, [key, startDate, endDate]);
  useEffect(() => { setExportState({}); void load(); }, [load]);
  const current = result?.key === key ? result : null;
  const status = !current ? "loading" : current.error ? "error" : "loaded";

  const onExport = async (kind: "bookkeeping" | "history" | "audit") => {
    const report = (state: { status: "loading" | "success" | "error"; message?: string }) => { if (currentKey.current === key) setExportState((previous) => ({ ...previous, [kind]: state })); };
    report({ status: "loading" });
    try { await downloadReportExport(kind, range); report({ status: "success" }); }
    catch (err) { report({ status: "error", message: err instanceof Error ? err.message : "Export failed." }); }
  };
  const empty = { sales: { status: "unavailable", available: false, grossItemSales: null, totalCollected: null, orderCount: 0, unitsSold: null, byMenuItem: [], unmappedLines: [] }, costing: { estimatedFoodCostPercent: null, costCoveragePercent: null, costReadySalesAmount: null, totalMappedMenuSalesAmount: null }, purchasing: {}, inventory: {}, exceptions: [], generatedAt: "", period: {}, scope: {}, variance: {}, usageVariance: { valid: false, rows: [] }, changes: null } as PilotReportResponse;
  const exportStateWithRetry = Object.fromEntries(Object.entries(exportState).map(([kind, state]) => [kind, state ? { ...state, onRetry: () => void onExport(kind as "bookkeeping" | "history" | "audit") } : state])) as typeof exportState;
  // A part week would be compared with a different set of weekdays, so no change figure is shown for it.
  const data = current?.data ? (weekInProgress ? { ...current.data, changes: null } : current.data) : empty;

  const setParam = (name: string, value: string, replace: boolean) => { const next = new URLSearchParams(params); next.set(name, value); setParams(next, { replace }); };
  const section: ReportSection = sections.find((item) => item.id === params.get("section"))?.id ?? "overview";
  const periodProps = initialView ? {
    section,
    onSectionChange: (next: ReportSection) => setParam("section", next, true),
    period: {
      title: initialView === "daily" ? "Daily summary" : "Weekly summary",
      caption: periodLabel(initialView === "daily" ? "day" : "week", date),
      note: weekInProgress ? `Week in progress: figures run from Monday to today.` : initialView === "daily" && date === today ? "Today is still in progress." : undefined,
      singleDay: initialView === "daily",
      control: <PeriodPicker period={initialView === "daily" ? "day" : "week"} date={date} today={today} onChange={(next) => setParam("date", next, false)} />,
    },
  } : {};
  return <ReportsWorkspace today={today} initialRange={range} snapshot={snapshotFrom(data)} onRangeChange={setCustomSelection} onExport={membershipRole ? onExport : undefined} rangeStatus={status} loadedRange={range} rangeError={current?.error ?? undefined} onRetry={() => void load()} exportState={exportStateWithRetry} {...periodProps} />;
}
