import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, CalendarDays, ClipboardList, PackageSearch, RefreshCcw, ShoppingCart } from "lucide-react";
import { Link } from "react-router-dom";
import { Badge } from "../components/Badge";
import { Card } from "../components/Card";
import { SectionHeader } from "../components/SectionHeader";
import { fetchPilotDashboard, fetchPilotPosLocationStatus, type PilotDashboardResponse, type PilotPosLocationStatus } from "./pilotApi";
import { usePilotSession } from "./PilotSessionProvider";
import { formatDate, formatDateTime, formatMoney, formatNumber, statusTone } from "./workspace/pilotWorkspaceUtils";

// Which POS the current location uses, as reported by the server. It says nothing about sync health.
const POS_BADGES: Record<PilotPosLocationStatus["status"] | "checking" | "unavailable", string> = {
  checking: "Checking…",
  square: "Square",
  clover: "Clover",
  unconnected: "Not connected",
  conflict: "Needs review",
  unavailable: "Unavailable",
};

export function PilotDashboardPage() {
  const { currentLocation } = usePilotSession();
  const locationId = currentLocation?.id ?? null;
  const [posStatus, setPosStatus] = useState<keyof typeof POS_BADGES>("checking");
  const posRequestId = useRef(0);
  const loadPosStatus = useCallback(async () => {
    const id = ++posRequestId.current;
    setPosStatus("checking");
    let next: keyof typeof POS_BADGES = "unavailable";
    try {
      if (locationId) {
        const answer = await fetchPilotPosLocationStatus(locationId);
        if (answer.locationId === locationId && Object.prototype.hasOwnProperty.call(POS_BADGES, answer.status)) next = answer.status;
      }
    } catch {
      // Stays "Unavailable": the dashboard figures do not depend on this status.
    }
    if (posRequestId.current === id) setPosStatus(next);
  }, [locationId]);
  const [data, setData] = useState<PilotDashboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const load = async () => {
    setLoading(true); setError(null);
    try { setData(await fetchPilotDashboard()); } catch (err) { setError(err instanceof Error ? err.message : "Could not load the dashboard."); } finally { setLoading(false); }
  };
  useEffect(() => { void load(); }, []);
  useEffect(() => { void loadPosStatus(); }, [loadPosStatus]);
  const refresh = () => { void load(); void loadPosStatus(); };

  const summary = (data?.summary ?? {}) as Record<string, number>;
  const weeklyWindow = (data?.summary as { weeklyWindow?: { startDate?: string; endDate?: string } } | undefined)?.weeklyWindow;
  const weekRange = weeklyWindow?.startDate && weeklyWindow?.endDate ? `${formatDate(weeklyWindow.startDate)} – ${formatDate(weeklyWindow.endDate)}` : null;
  const urgentReorderCount = summary.inventoryUrgentReorderCount ?? data?.operationalAttention?.reorder.count ?? summary.inventoryItemsToReorderCount ?? 0;
  const runningLowCount = summary.inventoryRunningLowCount;
  const attentionItems = useMemo(() => [
    { key: "reorder", title: "Reorder now", detail: `${urgentReorderCount} item(s) are out of stock or below their minimum.${runningLowCount ? ` ${runningLowCount} more running low.` : ""}`, count: urgentReorderCount, to: "/app/inventory?view=reorder", action: "Review reorder", tone: "warning" as const },
    { key: "invoice", title: "Invoices need review", detail: `${data?.summary.invoiceReviewQueueCount ?? 0} invoice(s) are waiting for review.`, count: data?.summary.invoiceReviewQueueCount ?? 0, to: "/app/purchases", action: "Review invoices", tone: "warning" as const },
    { key: "price", title: "Supplier price changes", detail: `${data?.summary.recentPriceChangeCount ?? 0} captured change(s)${weekRange ? ` (${weekRange})` : " this week"}.`, count: data?.summary.recentPriceChangeCount ?? 0, to: "/app/purchases", action: "Review price changes", tone: "orange" as const },
    { key: "close", title: "Daily Close is outstanding", detail: "Today's close is still open or has not been started.", count: data?.operationalAttention?.dailyClose.count ?? 0, to: "/app/daily-close", action: "Complete close", tone: "warning" as const },
    { key: "square", title: "Square sync needs attention", detail: "The connected Square integration has an active sync issue.", count: data?.operationalAttention?.square.syncErrorCount ?? 0, to: "/app/square", action: "Review Square", tone: "danger" as const },
    { key: "mapping", title: "Square variations need mapping", detail: "Mapped variations are required before sales can drive recipe usage.", count: data?.operationalAttention?.square.unmappedVariationCount ?? 0, to: "/app/square", action: "Review mappings", tone: "warning" as const },
  ].filter((item) => item.count > 0), [data?.operationalAttention, data?.summary, urgentReorderCount, runningLowCount]);

  const resumeItems = useMemo(() => [
    ...(data?.pendingDraftInvoices ?? []).slice(0, 1).map((invoice) => ({ key: "purchase-" + invoice.id, label: "Purchase draft", detail: invoice.invoiceNumber ? "Invoice " + invoice.invoiceNumber : "Invoice awaiting review", to: "/app/purchases?invoiceId=" + invoice.id })),
    ...(data?.pendingDraftCountSessions ?? []).slice(0, 1).map((session) => ({ key: "count-" + session.id, label: "Stock count draft", detail: (session.countedLineCount ?? 0) + "/" + (session.itemCount ?? 0) + " items counted", to: "/app/inventory?view=counts&sessionId=" + session.id })),
    ...(data?.pendingDraftDailyCloseSessions ?? []).slice(0, 1).map((session) => ({ key: "close-" + session.id, label: "Daily Close draft", detail: session.businessDate ? formatDate(session.businessDate) : "Close still in progress", to: "/app/daily-close?locationId=" + (session.locationId ?? "") + (session.businessDate ? "&businessDate=" + encodeURIComponent(session.businessDate) : "") })),
    ...(data?.pendingDraftReorderPlans ?? []).slice(0, 1).map((plan) => ({ key: "reorder-" + plan.id, label: "Reorder plan draft", detail: plan.name || "Plan awaiting review", to: "/app/inventory?view=reorder&planId=" + plan.id })),
  ].slice(0, 4), [data?.pendingDraftCountSessions, data?.pendingDraftDailyCloseSessions, data?.pendingDraftInvoices, data?.pendingDraftReorderPlans]);

  // A Square sync error still shows here unless this location is known to use Clover.
  const posBadge = data?.operationalAttention?.square.syncErrorCount && posStatus !== "clover" ? "Needs review" : POS_BADGES[posStatus];

  // The dashboard payload carries no sales coverage, so an empty day cannot be told apart from one
  // that has not been imported yet. Never present it as a confirmed $0 (#351).
  const today = data?.insights?.today;
  const noSalesRecorded = Boolean(today && !today.totalCollected && !today.orderCount);
  const foodCost = data?.insights?.estimatedFoodCost;
  const hasCostCoverage = Boolean(foodCost && (foodCost.estimatedFoodCostPercent != null || foodCost.totalMappedMenuSalesAmount));

  const topMetrics = [
    { label: "Inventory value", value: loading ? "—" : formatMoney(data?.summary.inventoryValue), helper: `${formatNumber(data?.summary.inventoryItemCount)} items tracked` },
    { label: "Purchases this week", value: loading ? "—" : formatMoney(data?.summary.weeklyInvoiceSpend), helper: `${formatNumber(data?.summary.weeklyInvoiceCount)} invoices${weekRange ? ` · ${weekRange}` : ""}` },
    { label: "Reorder status", value: loading ? "—" : `${formatNumber(urgentReorderCount)} urgent`, helper: runningLowCount == null ? "Out of stock or below minimum" : `${formatNumber(runningLowCount)} running low (below PAR, above minimum)` },
    { label: "Month-to-date spend", value: loading ? "—" : formatMoney(data?.summary.monthlyInvoiceSpend), helper: `${formatNumber(data?.summary.monthlyInvoiceCount)} invoices this month` },
  ];

  return <div className="workspace-page">
    <div className="flex items-center justify-between"><h1 className="text-xl font-bold tracking-tight text-ink sm:text-2xl">Dashboard</h1></div>
    {error ? <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"><span>{data ? `${error} Showing the last loaded figures.` : error}</span><button className="inline-flex min-h-11 items-center justify-center gap-2 rounded-2xl bg-ink px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:opacity-50" type="button" onClick={refresh} disabled={loading}><RefreshCcw className="h-4 w-4" />{loading ? "Trying…" : "Try again"}</button></div> : null}
    {loading && !data ? <div className="rounded-2xl border border-line bg-slate-50 px-4 py-3 text-sm text-muted" aria-busy="true">Loading dashboard data...</div> : null}
    {!data ? null : <>

    {data?.insights ? <Card className="pilot-dashboard-today border-brand-100 bg-brand-50/30 p-4 sm:p-5">
      <div className="section-header mb-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"><h2 className="text-2xl font-bold tracking-tight text-ink">Today</h2><button aria-label="Refresh dashboard" className="inline-flex min-h-11 items-center justify-center gap-2 rounded-2xl bg-ink px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-800" type="button" onClick={refresh}><RefreshCcw className="h-4 w-4" />Refresh</button></div>
      <div className="mt-4 flex flex-wrap items-end justify-between gap-5">
        <div><p className="text-xs font-bold uppercase tracking-wide text-muted">Total collected</p><p className="mt-1 text-4xl font-bold tracking-tight text-ink">{noSalesRecorded ? "—" : formatMoney(data.insights.today.totalCollected)}</p></div>
        <div className="grid grid-cols-2 gap-x-8 gap-y-3 text-sm sm:grid-cols-3"><div><p className="text-xs uppercase tracking-wide text-muted">Orders</p><p className="mt-1 font-bold text-ink">{noSalesRecorded ? "—" : formatNumber(data.insights.today.orderCount)}</p></div><div><p className="text-xs uppercase tracking-wide text-muted">Estimated food cost</p><p className="mt-1 font-bold text-ink">{data.insights.estimatedFoodCost.estimatedFoodCostPercent == null ? "—" : `${data.insights.estimatedFoodCost.estimatedFoodCostPercent.toFixed(1)}%`}</p></div><div><p className="text-xs uppercase tracking-wide text-muted">Cost coverage</p><p className="mt-1 font-bold text-ink">{hasCostCoverage ? `${data.insights.estimatedFoodCost.costCoveragePercent.toFixed(0)}%` : "—"}</p></div></div>
        <Link className="text-sm font-semibold text-brand-700" to="/app/dashboard?view=daily">Open daily report <ArrowUpRight className="inline h-4 w-4" /></Link>
      </div>
      {noSalesRecorded ? <p className="mt-3 text-sm text-muted">No sales recorded for today yet. This is not a confirmed $0.</p> : null}
    </Card> : null}

    <Card className="pilot-dashboard-attention p-4">
      <div className="flex flex-wrap items-center justify-between gap-3"><SectionHeader title="Needs attention" />{attentionItems.length ? <Badge tone="warning">{formatNumber(attentionItems.length)} areas need attention</Badge> : null}</div>
      {attentionItems.length ? <div className="mt-4 grid gap-2 md:grid-cols-2">{attentionItems.slice(0, 6).map((item) => <Link key={item.key} to={item.to} className="flex items-center justify-between gap-3 rounded-xl border border-line bg-slate-50 px-4 py-3 transition hover:shadow-soft"><div><p className="font-semibold text-ink">{item.title}</p><p className="mt-1 text-sm text-muted">{item.detail}</p><p className="mt-2 text-xs font-semibold text-brand-700">{item.action}</p></div><Badge tone={item.tone}>{formatNumber(item.count)}</Badge></Link>)}</div> : <p className="mt-4 text-sm text-muted">No current operational alerts.</p>}
    </Card>

    {resumeItems.length ? <Card className="pilot-dashboard-drafts p-4">
      <SectionHeader title="Drafts in progress" />
      <div className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">{resumeItems.map((item) => <Link key={item.key} to={item.to} className="rounded-xl border border-line bg-slate-50 p-3 transition hover:shadow-soft"><p className="text-sm font-semibold text-ink">{item.label}</p><p className="mt-1 text-xs text-muted">{item.detail}</p><p className="mt-2 text-xs font-semibold text-brand-700">Resume</p></Link>)}</div>
    </Card> : null}

    <Card className="pilot-dashboard-operations p-4">
      <SectionHeader title="Operations" />
      <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{topMetrics.map((metric) => <div key={metric.label} className="rounded-xl border border-line bg-slate-50 p-3"><p className="text-[11px] font-bold uppercase tracking-wide text-muted">{metric.label}</p><p className="mt-1 text-lg font-bold text-ink">{metric.value}</p><p className="mt-1 text-xs leading-5 text-muted">{metric.helper}</p></div>)}</div>
      <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">{[
        ["Inventory", data?.workflow.inventory ?? "Not ready", "/app/inventory", ShoppingCart],
        ["Reorder", data?.workflow.reorder ?? "Alert", "/app/inventory?view=reorder", PackageSearch],
        ["Close", data?.workflow.close ?? "Open", "/app/daily-close", CalendarDays],
        ["Purchases", data?.workflow.purchase ?? "Needs review", "/app/purchases", ClipboardList],
        ["POS", posBadge, "/app/pos", RefreshCcw],
      ].map(([label, status, to, Icon]) => <Link key={String(label)} to={String(to)} className="rounded-xl border border-line bg-slate-50 p-3 transition hover:-translate-y-0.5 hover:shadow-soft"><div className="flex items-center justify-between"><span className="rounded-lg bg-brand-50 p-2 text-brand-700"><Icon className="h-4 w-4" /></span><Badge tone={statusTone(String(status))}>{String(status)}</Badge></div><p className="mt-3 text-sm font-bold text-ink">{String(label)}</p></Link>)}</div>
    </Card>

    <details className="rounded-2xl border border-line bg-white p-5">
      <summary className="cursor-pointer font-semibold text-ink">View recent activity</summary>
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <div><h2 className="text-sm font-bold text-ink">Recent price changes</h2><div className="mt-3 space-y-2">{(data?.recentPriceChanges ?? []).slice(0, 5).map((change) => <div key={String(change.id)} className="rounded-xl bg-slate-50 p-3"><p className="font-semibold text-ink">{String(change.itemName ?? change.item ?? "Item")}</p><p className="text-sm text-muted">{String(change.supplier ?? "")} · {String(change.invoiceDate ?? change.dateDetected ?? "")}</p></div>)}{!(data?.recentPriceChanges?.length) ? <p className="text-sm text-muted">No price changes yet.</p> : null}</div></div>
        <div><h2 className="text-sm font-bold text-ink">Inventory activity</h2><div className="mt-3 space-y-2">{(data?.recentMovements ?? []).slice(0, 5).map((movement) => <div key={movement.id} className="flex items-center justify-between rounded-xl bg-slate-50 p-3"><div><p className="font-semibold text-ink">{movement.inventoryItemName}</p><p className="text-sm text-muted">{movement.reason}</p></div><span className="text-sm font-semibold text-ink">{movement.quantityDelta > 0 ? "+" : ""}{formatNumber(movement.quantityDelta)} {movement.unit}<br /><span className="text-xs text-muted">{formatDateTime(movement.createdAt)}</span></span></div>)}</div></div>
      </div>
    </details>
    </>}
  </div>;
}
