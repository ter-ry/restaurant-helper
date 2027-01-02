import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Download, Info, TrendingDown, TrendingUp } from "lucide-react";
import { calendarWeekRange, customRange, lastSevenDaysRange, rangeLabel, type ReportDateRange, type ReportRangePreset } from "./reportDateRange";

export type ReportAvailability = "available" | "partial" | "unavailable" | "zero";
export type ReportSection = "overview" | "sales" | "purchases" | "inventory" | "exports";

export type ReportMetric = {
  label: string;
  value: string;
  availability?: ReportAvailability;
  helper?: string;
  change?: { value: string; direction: "up" | "down" | "flat"; favourableDirection?: "up" | "down" };
};

export type ReportTrendPoint = {
  label: string;
  value: number | null;
  displayValue?: string;
  availability?: ReportAvailability;
};

export type ReportsWorkspaceSnapshot = {
  generatedAt?: string;
  salesStatus: ReportAvailability;
  salesStatusMessage?: string;
  overview: { metrics: ReportMetric[]; salesTrend: ReportTrendPoint[]; purchaseTrend: ReportTrendPoint[] };
  sales: { metrics: ReportMetric[]; byItem: Array<{ label: string; value: string; helper?: string }>; itemAvailabilityMessage?: string };
  purchases: { metrics: ReportMetric[]; receivedSpendLabel?: string; pendingSpendLabel?: string; historyCountLabel?: string };
  inventory: { metrics: ReportMetric[]; exceptions: Array<{ label: string; value: string; helper?: string }> };
  exports: { bookkeepingReady: boolean; auditReady: boolean; historyReady: boolean; notes: string[] };
};

export type ReportsWorkspaceProps = {
  today: string;
  initialRange?: ReportDateRange;
  snapshot: ReportsWorkspaceSnapshot;
  initialSection?: ReportSection;
  onRangeChange?: (range: ReportDateRange) => void;
  onExport?: (kind: "bookkeeping" | "history" | "audit") => void;
  rangeStatus?: "loaded" | "loading" | "error";
  loadedRange?: ReportDateRange;
  rangeError?: string;
  onRetry?: () => void;
  exportState?: Partial<Record<"bookkeeping" | "history" | "audit", { status: "loading" | "success" | "error"; message?: string; onRetry?: () => void }>>;
  /** Fixed single day or week (Dashboard). `initialRange` is then controlled and no range picker is shown. */
  period?: { title: string; caption: string; note?: string; singleDay: boolean; control: ReactNode };
  section?: ReportSection;
  onSectionChange?: (section: ReportSection) => void;
};

export const sections: Array<{ id: ReportSection; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "sales", label: "Sales" },
  { id: "purchases", label: "Purchases" },
  { id: "inventory", label: "Inventory" },
  { id: "exports", label: "Exports" },
];

function StateNotice({ status, message }: { status: ReportAvailability; message?: string }) {
  if (status === "available") return null;
  const title = status === "partial" ? "Partially verified data" : status === "zero" ? "Confirmed zero" : "Data unavailable";
  return <div role="status" data-testid="sales-unavailable" className="flex gap-3 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950"><Info className="mt-0.5 h-4 w-4 shrink-0" /><span><strong>{title}.</strong> {message ?? (status === "zero" ? "The authoritative source confirms no activity in this period." : "The authoritative source did not provide a complete figure for this period. We do not show it as zero.")}</span></div>;
}

function MetricCard({ metric }: { metric: ReportMetric }) {
  const change = metric.change;
  const displayedValue = metric.availability === "unavailable" ? "Unavailable" : metric.value;
  const statusLabel = metric.availability === "partial" ? "Partially verified" : metric.availability === "zero" ? "Confirmed zero" : metric.availability === "unavailable" ? "Unavailable" : null;
  const changeTone = change?.direction === "flat" ? "text-muted" : change?.favourableDirection === change?.direction ? "text-emerald-700" : change?.favourableDirection ? "text-rose-700" : "text-muted";
  return <article className="rounded-xl border border-line bg-white p-4 shadow-sm"><p className="text-xs font-semibold uppercase tracking-wide text-muted">{metric.label}</p><p className="mt-2 text-2xl font-bold text-ink">{displayedValue}</p>{statusLabel ? <p className="mt-1 text-xs font-semibold text-amber-800">{statusLabel}</p> : null}{metric.helper ? <p className="mt-1 text-xs text-muted">{metric.helper}</p> : null}{change ? <p className={`mt-2 inline-flex items-center gap-1 text-xs font-semibold ${changeTone}`}>{change.direction === "down" ? <TrendingDown className="h-3.5 w-3.5" /> : change.direction === "up" ? <TrendingUp className="h-3.5 w-3.5" /> : null}{change.value}</p> : null}</article>;
}

function TrendChart({ title, points, unavailable }: { title: string; points: ReportTrendPoint[]; unavailable?: boolean }) {
  const values = points.map((point) => point.availability === "unavailable" ? null : point.value).filter((value): value is number => value != null && Number.isFinite(value));
  const max = Math.max(...values, 0);
  const hasConfirmedZero = points.some((point) => point.value === 0 && point.availability !== "unavailable");
  const chartKey = title.toLowerCase().replace(/\s+/g, "-");
  return <section className="rounded-xl border border-line bg-white p-4"><div className="flex items-center justify-between gap-3"><h3 className="font-semibold text-ink">{title}</h3><span className="text-xs text-muted">{points.length} periods</span></div>{unavailable || values.length === 0 ? <p className="mt-2 text-sm text-muted">{unavailable ? "Chart unavailable until the selected period is fully verified." : points.length === 0 ? "The authoritative report does not provide a daily sales series for this range." : hasConfirmedZero ? "No activity confirmed for this period." : "Chart unavailable until the selected period is fully verified."}</p> : <><div className="mt-5 flex h-36 items-end gap-1 border-b border-line px-1" aria-label={`${title} chart`}>{points.map((point) => { const pointUnavailable = point.availability === "unavailable" || point.value == null || !Number.isFinite(point.value); const numericValue = point.value ?? 0; const isConfirmedZero = !pointUnavailable && numericValue === 0; const height = pointUnavailable || max === 0 ? 0 : (numericValue / max) * 100; return <div key={point.label} className="flex h-32 min-w-0 flex-1 flex-col items-center justify-end gap-1" title={`${point.label}: ${pointUnavailable ? "Unavailable" : point.displayValue ?? point.value}`} aria-label={`${point.label}: ${pointUnavailable ? "Unavailable" : point.displayValue ?? point.value}`}><div data-testid={`trend-bar-${chartKey}-${point.label}`} data-state={pointUnavailable ? "unavailable" : isConfirmedZero ? "zero" : "available"} className="w-full max-w-8 rounded-t bg-teal-600" style={{ height: `${height}%`, minHeight: !pointUnavailable && !isConfirmedZero && height > 0 ? "2px" : undefined }} />{pointUnavailable ? <span className="text-[10px] text-muted">—</span> : isConfirmedZero ? <span className="text-[10px] text-muted">0</span> : null}<span className="max-w-full truncate text-[10px] text-muted">{point.label}</span></div>; })}</div><p className="mt-3 text-xs text-muted">Bars use authoritative values only; unavailable points are left empty.</p></>}</section>;
}

function DateRangePicker({ today, value, onChange }: { today: string; value: ReportDateRange; onChange: (range: ReportDateRange) => void }) {
  const [preset, setPreset] = useState<ReportRangePreset>(value.preset);
  const [draftStart, setDraftStart] = useState(value.startDate);
  const [draftEnd, setDraftEnd] = useState(value.endDate);
  const [validationError, setValidationError] = useState<string | null>(null);
  useEffect(() => { setPreset(value.preset); setDraftStart(value.startDate); setDraftEnd(value.endDate); }, [value.endDate, value.preset, value.startDate]);
  const selectPreset = (next: ReportRangePreset) => { setPreset(next); setValidationError(null); if (next === "this-week") onChange(calendarWeekRange(today)); if (next === "last-7-days") onChange(lastSevenDaysRange(today)); };
  const applyCustomRange = () => { if (!draftStart || !draftEnd) { setValidationError("Choose both a start and end date."); return; } if (draftStart > draftEnd) { setValidationError("Start date must be on or before end date."); return; } setValidationError(null); onChange(customRange(draftStart, draftEnd)); };
  return <div className="flex flex-wrap items-end gap-2"><label className="text-xs font-semibold text-muted">Date range<select aria-label="Report date range" className="input mt-1 min-w-40" value={preset} onChange={(event) => selectPreset(event.target.value as ReportRangePreset)}><option value="this-week">This week</option><option value="last-7-days">Last 7 days</option><option value="custom">Custom range</option></select></label>{preset === "custom" ? <><label className="text-xs font-semibold text-muted">From<input aria-label="Report start date" className="input mt-1" type="date" value={draftStart} onChange={(event) => { setDraftStart(event.target.value); setValidationError(null); }} /></label><label className="text-xs font-semibold text-muted">To<input aria-label="Report end date" className="input mt-1" type="date" value={draftEnd} onChange={(event) => { setDraftEnd(event.target.value); setValidationError(null); }} /></label><button type="button" className="rounded-lg bg-slate-900 px-3 py-2 text-sm font-semibold text-white" onClick={applyCustomRange}>Apply</button></> : null}{validationError ? <p role="alert" className="basis-full text-xs font-semibold text-rose-700">{validationError}</p> : null}</div>;
}

function purchaseCards(purchases: ReportsWorkspaceSnapshot["purchases"]): ReportMetric[] {
  const summary: ReportMetric[] = [
    { label: "Received spend", value: purchases.receivedSpendLabel ?? "Unavailable" },
    { label: "Pending review", value: purchases.pendingSpendLabel ?? "Unavailable", helper: "Excluded from bookkeeping export" },
    { label: "Purchase history", value: purchases.historyCountLabel ?? "Unavailable", helper: "All statuses, including corrections" },
  ];
  // One card per figure: a metric keeps its change and availability and takes the summary's explanation.
  const merged = purchases.metrics.map((metric) => ({ ...metric, helper: metric.helper ?? summary.find((item) => item.label === metric.label)?.helper }));
  return [...merged, ...summary.filter((item) => !purchases.metrics.some((metric) => metric.label === item.label))];
}

function SectionBody({ section, snapshot, onExport, exportsEnabled, exportState, singleDay }: { section: ReportSection; snapshot: ReportsWorkspaceSnapshot; onExport?: ReportsWorkspaceProps["onExport"]; exportsEnabled: boolean; exportState?: ReportsWorkspaceProps["exportState"]; singleDay?: boolean }) {
  if (section === "exports") return <div className="grid gap-4 md:grid-cols-3">{(["bookkeeping", "history", "audit"] as const).map((kind) => { const ready = kind === "bookkeeping" ? snapshot.exports.bookkeepingReady : kind === "history" ? snapshot.exports.historyReady : snapshot.exports.auditReady; const label = kind === "bookkeeping" ? "Bookkeeping export" : kind === "history" ? "All-status purchase history" : "Audit export"; const active = exportState?.[kind]; return <article key={kind} className="rounded-xl border border-line bg-white p-4"><h3 className="font-semibold text-ink">{label}</h3><p className="mt-2 text-sm text-muted">{active?.status === "loading" ? "Preparing export…" : active?.status === "error" ? active.message ?? "Export failed." : active?.status === "success" ? "Export downloaded." : ready && exportsEnabled ? "Ready for the selected date range." : "Not ready: review the completeness notes below."}</p><button type="button" aria-label={`Export ${label}`} disabled={!ready || !exportsEnabled || active?.status === "loading"} onClick={() => active?.status === "error" ? active.onRetry?.() : onExport?.(kind)} className="mt-4 inline-flex items-center gap-2 rounded-lg bg-slate-900 px-3 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-40"><Download className="h-4 w-4" />{active?.status === "error" ? "Retry" : active?.status === "loading" ? "Preparing…" : "Export"}</button></article>; })}<div className="md:col-span-3 rounded-xl border border-line bg-slate-50 p-4"><h3 className="font-semibold text-ink">Export completeness</h3><ul className="mt-2 space-y-1 text-sm text-muted">{snapshot.exports.notes.map((note) => <li key={note}>• {note}</li>)}</ul></div></div>;
  const content = section === "overview" ? snapshot.overview : section === "sales" ? snapshot.sales : section === "purchases" ? snapshot.purchases : snapshot.inventory;
  let cards = content.metrics;
  if (section === "purchases") cards = purchaseCards(snapshot.purchases);
  // One day has no trend to draw, so its purchase total joins the figures instead of two empty charts.
  if (section === "overview" && singleDay) cards = [...cards, ...snapshot.overview.purchaseTrend.map((point) => ({ label: "Received purchases", value: point.displayValue ?? "Unavailable", availability: point.availability }))];
  return <div className="space-y-4"><div className={`grid gap-3 sm:grid-cols-2 ${section === "overview" && singleDay ? "lg:grid-cols-3 xl:grid-cols-5" : section === "purchases" ? "lg:grid-cols-3" : "xl:grid-cols-4"}`}>{cards.map((metric) => <MetricCard key={metric.label} metric={metric} />)}</div>{section === "overview" && !singleDay ? <div className="grid items-start gap-4 lg:grid-cols-2"><TrendChart title="Sales trend" points={snapshot.overview.salesTrend} unavailable={snapshot.salesStatus === "unavailable" || snapshot.salesStatus === "partial"} /><TrendChart title="Received purchases" points={snapshot.overview.purchaseTrend} /></div> : null}{section === "sales" ? <div className="rounded-xl border border-line bg-white p-4"><h3 className="font-semibold text-ink">Sales by item</h3>{snapshot.sales.itemAvailabilityMessage ? <p className="mt-2 text-sm text-muted">{snapshot.sales.itemAvailabilityMessage}</p> : null}<div className="mt-3 divide-y divide-line">{snapshot.sales.byItem.map((row) => <div key={row.label} className="flex items-center justify-between gap-4 py-3 text-sm"><span className="font-medium text-ink">{row.label}<span className="ml-2 text-xs text-muted">{row.helper}</span></span><span className="font-semibold text-ink">{row.value}</span></div>)}</div></div> : null}{section === "inventory" ? <div className="rounded-xl border border-line bg-white p-4"><h3 className="font-semibold text-ink">Inventory exceptions</h3><div className="mt-3 divide-y divide-line">{snapshot.inventory.exceptions.map((row) => <div key={row.label} className="flex items-center justify-between gap-4 py-3 text-sm"><span className="font-medium text-ink">{row.label}<span className="ml-2 text-xs text-muted">{row.helper}</span></span><span className="font-semibold text-ink">{row.value}</span></div>)}</div></div> : null}</div>;
}

function rangesEqual(left: ReportDateRange, right: ReportDateRange) {
  return left.startDate === right.startDate && left.endDate === right.endDate;
}

export function ReportsWorkspace({ today, initialRange = calendarWeekRange(today), snapshot, initialSection = "overview", onRangeChange, onExport, rangeStatus = "loaded", loadedRange = initialRange, rangeError, onRetry, exportState, period, section: controlledSection, onSectionChange }: ReportsWorkspaceProps) {
  const [ownSection, setOwnSection] = useState(initialSection);
  const [ownRange, setRange] = useState(initialRange);
  const section = controlledSection ?? ownSection;
  const range = period ? initialRange : ownRange;
  const setSection = (next: ReportSection) => { setOwnSection(next); onSectionChange?.(next); };
  const updateRange = (next: ReportDateRange) => { setRange(next); onRangeChange?.(next); };
  const title = useMemo(() => sections.find((item) => item.id === section)?.label ?? "Overview", [section]);
  const rangeReady = rangeStatus === "loaded" && rangesEqual(range, loadedRange);
  const transitionMessage = rangeStatus === "loading" ? `Loading the selected ${period ? (period.singleDay ? "day" : "week") : "report range"}…` : rangeStatus === "error" ? rangeError ?? "The selected report range could not be loaded." : rangeReady ? null : "The displayed report is not yet loaded for the selected range.";
  const nav = <nav aria-label="Report sections" className={`${period ? "mt-3" : "mt-6"} flex gap-1 overflow-x-auto border-b border-line`}>{sections.map((item) => <button key={item.id} type="button" aria-current={section === item.id ? "page" : undefined} onClick={() => setSection(item.id)} className={`whitespace-nowrap border-b-2 px-3 py-2 text-sm font-semibold ${section === item.id ? "border-teal-600 text-teal-700" : "border-transparent text-muted"}`}>{item.label}</button>)}</nav>;
  // Coverage describes sales only, so it is not shown over purchase, inventory or export data.
  const showSalesNotice = section === "overview" || section === "sales";
  return <div className="workspace-page" data-testid="reports-workspace">
    {period
      ? <header className="surface-panel rounded-2xl border p-4"><div className="flex flex-wrap items-end justify-between gap-3"><div><h1 className="text-2xl font-bold text-ink">{period.title}</h1><p className="mt-1 text-sm font-semibold text-ink" data-testid="report-period">{period.caption}</p>{period.note ? <p className="mt-1 text-xs text-muted">{period.note}</p> : null}</div>{period.control}</div>{nav}</header>
      : <header className="surface-panel rounded-2xl border p-5 sm:p-6"><div className="flex flex-wrap items-start justify-between gap-4"><div><p className="text-xs font-bold uppercase tracking-[0.16em] text-muted">Reports</p><h1 className="mt-2 text-3xl font-bold text-ink">{title}</h1><p className="mt-2 text-sm text-muted">Requested range: <strong className="text-ink">{rangeLabel(range)}</strong>{rangeReady ? null : <span className="ml-2">· loaded range pending</span>}</p></div><DateRangePicker today={today} value={range} onChange={updateRange} /></div>{nav}</header>}
    {transitionMessage ? <div role={rangeStatus === "error" ? "alert" : "status"} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950"><span><strong>{rangeStatus === "error" ? "Report unavailable." : "Report loading."}</strong> {transitionMessage}</span>{rangeStatus === "error" && onRetry ? <button type="button" className="rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-semibold" onClick={onRetry}>Try again</button> : null}</div> : null}
    {rangeReady ? <>{showSalesNotice ? <StateNotice status={snapshot.salesStatus} message={snapshot.salesStatusMessage} /> : null}<SectionBody section={section} snapshot={snapshot} onExport={onExport} exportsEnabled={Boolean(onExport)} exportState={exportState} singleDay={period?.singleDay} /></> : null}
  </div>;
}
