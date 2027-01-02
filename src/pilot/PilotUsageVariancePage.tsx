import { useCallback, useEffect, useRef, useState } from "react";
import { BarChart3, RefreshCw } from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import { Card } from "../components/Card";
import { PageLayout } from "../components/PageLayout";
import { usePilotSession } from "./PilotSessionProvider";
import { PilotApiError, fetchPilotUsageVariance, type PilotUsageVarianceReport, type PilotUsageVarianceRow } from "./pilotApi";
import { PilotModuleGate } from "./PilotModuleGate";
import { PilotSquareUsagePage } from "./PilotSquareUsagePage";
import { locationDateKey } from "./workspace/timezone";

const MAX_DAYS = 62;
const DAY_MS = 24 * 60 * 60 * 1000;

const VARIANCE_REASON_TEXT: Record<string, string> = {
  needs_two_completed_counts: "Needs two completed stock counts around this period.",
  theoretical_usage_incomplete: "Some sold units lack complete recipe or mapping evidence, so a variance would be misleading.",
  count_interval_differs_from_window: "The completed counts cover a different span than the selected dates, so the figures are not comparable.",
};

const STATUS_REASON_TEXT: Record<string, string> = {
  square_unavailable: "Square data is not available for this location right now.",
  clover_disabled: "Clover is not enabled for this deployment.",
  clover_unavailable: "Clover data is not available for this location right now.",
  invalid_period: "The selected dates are not a valid period.",
  period_too_long: `Choose a period of ${MAX_DAYS} days or fewer.`,
};

function usageStatusReasonText(reason: string | null) {
  if (!reason) return "Usage & Variance is unavailable for this location.";
  if (reason.startsWith("module_disabled:")) return `The ${reason.slice("module_disabled:".length).replace(/_/g, " ").toLowerCase()} module is not enabled for this organization.`;
  return STATUS_REASON_TEXT[reason] ?? "Usage & Variance is unavailable for this location.";
}

function addDays(dateKey: string, days: number) {
  const [y, m, d] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * DAY_MS).toISOString().slice(0, 10);
}

function daySpan(start: string, end: string) {
  const parse = (k: string) => { const [y, m, d] = k.split("-").map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((parse(end) - parse(start)) / DAY_MS) + 1;
}

function defaultRange(timezone: string) {
  const end = addDays(locationDateKey(new Date().toISOString(), timezone), -1);
  return { startDate: addDays(end, -6), endDate: end };
}

function qty(value: string | number | null | undefined) {
  if (value == null || value === "") return "—";
  const n = Number(value);
  return Number.isFinite(n) ? new Intl.NumberFormat("en-CA", { maximumFractionDigits: 4 }).format(n) : "—";
}

function stamp(value: string | null | undefined, timezone: string) {
  if (!value) return "—";
  return new Intl.DateTimeFormat("en-CA", { dateStyle: "medium", timeStyle: "short", timeZone: timezone }).format(new Date(value));
}

function providerName(provider: string | null) {
  return provider === "square" ? "Square" : provider === "clover" ? "Clover" : "POS";
}

/** Daily Close alerts link here with locationId plus ISO startAt/endAt instants (end exclusive); translate to inclusive location dates. */
function rangeFromUrl(search: string, timezone: string) {
  const params = new URLSearchParams(search);
  const start = new Date(params.get("startAt") ?? "");
  const end = new Date(params.get("endAt") ?? "");
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return null;
  const startDate = locationDateKey(start.toISOString(), timezone);
  const endDate = locationDateKey(new Date(end.getTime() - 1).toISOString(), timezone);
  if (!startDate || endDate < startDate || daySpan(startDate, endDate) > MAX_DAYS) return null;
  return { startDate, endDate };
}

/* One DOM for both layouts: labelled cards on narrow screens, one table-like line per item from lg up, where the labels move to the header row. */
const ROW_COLUMNS = "lg:grid-cols-[minmax(0,1.5fr)_repeat(4,minmax(0,1fr))_minmax(0,1.9fr)]";
const COLUMN_HEADINGS = ["Item", "Theoretical usage", "Count-based usage", "Variance", "Variance %", "Counts used"];

function Figure({ label, value }: { label: string; value: string }) {
  return <div><dt className="text-xs text-muted lg:sr-only">{label}</dt><dd className="font-semibold text-ink">{value}</dd></div>;
}

function UsageRow({ row, timezone, theoreticalConfirmed }: { row: PilotUsageVarianceRow; timezone: string; theoreticalConfirmed: boolean }) {
  const basis = row.countBasis;
  const hasInterval = Boolean(basis?.openingCountCompletedAt && basis?.closingCountCompletedAt);
  const reason = row.variance == null && row.varianceUnavailableReason ? VARIANCE_REASON_TEXT[row.varianceUnavailableReason] ?? "Variance is unavailable for this item." : null;
  return (
    <li className="usage-row border-t border-line px-3 py-2 text-sm first:border-t-0" data-testid={`usage-row-${row.inventoryItemId}`}>
      <div className={`grid grid-cols-2 gap-x-3 gap-y-1 sm:grid-cols-4 lg:items-center ${ROW_COLUMNS}`}>
        <div className="col-span-2 flex min-w-0 items-baseline gap-2 sm:col-span-4 lg:col-span-1"><h3 className="min-w-0 break-words font-semibold text-ink">{row.name}</h3><span className="text-xs text-muted">{row.unit}</span></div>
        <dl className="contents">
          <Figure label="Theoretical usage" value={theoreticalConfirmed ? `${qty(row.theoreticalUsage)} ${row.unit}` : "Not confirmed"} />
          <Figure label="Count-based usage" value={row.actualUsage == null ? "Unavailable" : `${qty(row.actualUsage)} ${row.unit}`} />
          <Figure label="Variance" value={row.variance == null ? "Unavailable" : `${Number(row.variance) > 0 ? "+" : ""}${qty(row.variance)} ${row.unit}`} />
          <Figure label="Variance %" value={row.variancePercent == null ? "Unavailable" : `${qty(row.variancePercent)}%`} />
        </dl>
        <p className="col-span-2 text-xs text-muted sm:col-span-4 lg:col-span-1">
          {hasInterval ? <><span className="lg:sr-only">Counts used: </span>{stamp(basis?.openingCountCompletedAt, timezone)} → {stamp(basis?.closingCountCompletedAt, timezone)}</> : <span className="hidden lg:inline">—</span>}
        </p>
      </div>
      {reason ? <p className="usage-reason mt-1 text-xs text-amber-800">{reason}</p> : null}
      {row.warnings.length ? <ul className="mt-1 list-disc pl-5 text-xs text-muted">{row.warnings.map((w) => <li key={w}>{w}</li>)}</ul> : null}
    </li>
  );
}

function Notice({ tone = "amber", title, children }: { tone?: "amber" | "rose" | "slate"; title: string; children?: React.ReactNode }) {
  const palette = tone === "rose" ? "border-rose-200 bg-rose-50 text-rose-900" : tone === "slate" ? "border-line bg-slate-50 text-ink" : "border-amber-200 bg-amber-50 text-amber-950";
  // Status notes read as one line; errors keep their heading above the message and Retry.
  return (
    <div className={`rounded-xl border px-3 py-2 text-sm ${palette}`} role={tone === "rose" ? "alert" : "status"}>
      {tone === "rose" ? <><p className="font-semibold">{title}</p>{children ? <div className="mt-1">{children}</div> : null}</> : <><span className="font-semibold">{title}</span>{children ? <> — {children}</> : null}</>}
    </div>
  );
}

function UsageVarianceWorkspace({ onUndeployed }: { onUndeployed: () => void }) {
  const { organization, currentLocation, locations } = usePilotSession();
  const locationOptions = locations.length ? locations : currentLocation ? [currentLocation] : [];
  const routeSearch = useLocation().search;
  const [initialLocationId] = useState<number | null>(() => {
    const requested = Number(new URLSearchParams(routeSearch).get("locationId"));
    if (Number.isFinite(requested) && locationOptions.some((l) => l.id === requested)) return requested;
    return currentLocation?.id ?? locationOptions[0]?.id ?? null;
  });
  const [locationId, setLocationId] = useState<number | null>(initialLocationId);
  const timezone = locationOptions.find((l) => l.id === locationId)?.timezone ?? "America/Toronto";
  const [initial] = useState(() => rangeFromUrl(routeSearch, locationOptions.find((l) => l.id === initialLocationId)?.timezone ?? "America/Toronto") ?? defaultRange(timezone));
  const [startDate, setStartDate] = useState(initial.startDate);
  const [endDate, setEndDate] = useState(initial.endDate);
  const [applied, setApplied] = useState(initial);
  const [report, setReport] = useState<PilotUsageVarianceReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ message: string; status: number | null } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const generation = useRef(0);
  // Once the provider-neutral route has answered successfully it is known to be deployed; a later 404 is a location error, not a missing route.
  const routeDeployed = useRef(false);

  const load = useCallback(async () => {
    const mine = ++generation.current;
    setReport(null); setError(null);
    if (locationId == null) { setLoading(false); return; }
    setLoading(true);
    try {
      const response = await fetchPilotUsageVariance({ locationId, startDate: applied.startDate, endDate: applied.endDate });
      if (mine !== generation.current) return;
      // Fail closed on a response that is not for the location and period requested.
      if (!response || response.locationId !== locationId || response.period?.startDate !== applied.startDate || response.period?.endDate !== applied.endDate) {
        setError({ message: "The server returned data for a different location or period. Nothing is shown; please retry.", status: null });
      } else { routeDeployed.current = true; setReport(response); }
    } catch (err) {
      if (mine !== generation.current) return;
      if (err instanceof PilotApiError && err.status === 404 && !routeDeployed.current) { onUndeployed(); return; }
      setError({ message: err instanceof Error ? err.message : "Could not load Usage & Variance.", status: err instanceof PilotApiError ? err.status : null });
    } finally {
      if (mine === generation.current) setLoading(false);
    }
  }, [applied.endDate, applied.startDate, locationId, onUndeployed]);

  useEffect(() => { void load(); }, [load]);

  const changeLocation = (next: number) => {
    const tz = locationOptions.find((l) => l.id === next)?.timezone ?? "America/Toronto";
    const range = defaultRange(tz);
    setLocationId(next); setStartDate(range.startDate); setEndDate(range.endDate); setApplied(range); setFormError(null);
  };

  // Follow the workspace location switcher so this page never shows a different location than the rest of the app.
  const sessionLocationId = currentLocation?.id ?? null;
  const lastSessionLocation = useRef(sessionLocationId);
  useEffect(() => {
    if (sessionLocationId != null && sessionLocationId !== lastSessionLocation.current) changeLocation(sessionLocationId);
    lastSessionLocation.current = sessionLocationId;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionLocationId]);

  const apply = () => {
    if (!startDate || !endDate || endDate < startDate) return setFormError("End date must be on or after the start date.");
    if (daySpan(startDate, endDate) > MAX_DAYS) return setFormError(`Choose a period of ${MAX_DAYS} days or fewer.`);
    setFormError(null); setApplied({ startDate, endDate });
  };

  if (!organization) return <PageLayout title="Usage & Variance" eyebrow="Operations workspace" embedded><Card className="p-6"><h1 className="text-2xl font-bold text-ink">Choose an organization first</h1></Card></PageLayout>;

  // The figures always belong to the applied period; say so while the date fields hold something else.
  const ok = report?.status === "ok" ? report : null;
  const datesPending = ok != null && (startDate !== applied.startDate || endDate !== applied.endDate);
  const salesConfirmed = ok?.coverage.state === "verified" || ok?.coverage.state === "partial";
  return (
    <PageLayout title="Usage & Variance" eyebrow="Operations workspace" className="pilot-usage-shell pilot-usage-compact" embedded>
      <div className="pilot-usage-layout space-y-2">
        <Card className="compact-form px-3 py-2">
          <div className="grid gap-2 sm:grid-cols-[minmax(0,1.2fr)_minmax(10rem,1fr)_minmax(10rem,1fr)_auto] sm:items-end">
            <label className="block"><span className="text-sm font-semibold text-ink">Location</span><select className="input mt-1" value={locationId ?? ""} onChange={(e) => changeLocation(Number(e.target.value))}>{locationOptions.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
            <label className="block"><span className="text-sm font-semibold text-ink">Start date</span><input className="input mt-1" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} /></label>
            <label className="block"><span className="text-sm font-semibold text-ink">End date</span><input className="input mt-1" type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} /></label>
            <div className="flex gap-2"><button className="inline-flex min-h-11 items-center rounded-xl bg-ink px-4 py-2 text-sm font-semibold text-white" type="button" onClick={apply}>Apply</button><button className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-line bg-white px-3 py-2 text-sm font-semibold text-ink disabled:opacity-60" type="button" onClick={() => void load()} disabled={loading} aria-label="Refresh"><RefreshCw className="h-4 w-4" />{loading ? "Refreshing…" : "Refresh"}</button></div>
          </div>
          <p className={`mt-1 text-xs text-muted ${datesPending ? "" : "lg:sr-only"}`}>Inclusive business days in the location's time zone ({timezone}), up to {MAX_DAYS} days.{datesPending ? <span className="font-semibold text-ink" data-testid="usage-dates-pending"> Showing {applied.startDate} to {applied.endDate}; select Apply to use the new dates.</span> : null}</p>
          {formError ? <p className="mt-2 text-sm font-semibold text-rose-700" role="alert">{formError}</p> : null}
        </Card>

        {loading ? <div className="rounded-2xl border border-line bg-slate-50 px-4 py-3 text-sm text-muted" aria-busy="true">Loading usage data…</div> : null}

        {error ? (error.status === 403
          ? <Notice tone="slate" title="Usage & Variance is for owners and managers">Your role does not include access to this report. Ask an owner or manager if you need it.</Notice>
          : <Notice tone="rose" title="Usage data unavailable"><p>{error.message}</p><button className="mt-3 inline-flex min-h-10 items-center rounded-xl border border-rose-300 bg-white px-3 py-2 font-semibold text-rose-900 disabled:opacity-60" type="button" onClick={() => void load()} disabled={loading}>Retry</button></Notice>) : null}

        {report?.status === "unconnected" ? <Notice tone="slate" title="No POS is connected for this location">Connect Square or Clover to compare sales-based usage with stock counts. <Link className="font-semibold underline" to="/app/pos">Open POS setup →</Link></Notice> : null}
        {report?.status === "conflict" ? <Notice tone="rose" title="More than one POS provider is connected to this location">No usage figures are shown until this is resolved, because the source of sales would be ambiguous. <Link className="font-semibold underline" to="/app/pos">Review POS connections →</Link></Notice> : null}
        {report?.status === "unavailable" ? <Notice title="Usage & Variance is unavailable">{usageStatusReasonText(report.reason)}</Notice> : null}

        {ok ? <Card className="px-3 py-2">
          <div className="flex flex-wrap items-center gap-2 text-sm"><span className="rounded-full bg-slate-100 px-3 py-0.5 font-semibold text-ink" data-testid="usage-provider">{providerName(ok.provider)}</span><span className="text-muted">{ok.period.startDate} to {ok.period.endDate} · {ok.period.timezone}</span>{ok.freshness?.lastSyncAt ? <span className="text-muted">· Last sync {stamp(ok.freshness.lastSyncAt, ok.period.timezone)}</span> : null}</div>

          <div className="mt-2 space-y-2">
            {ok.coverage.state === "no_sales_recorded" ? <Notice tone="slate" title="No sales were imported for this period">This is not a confirmed zero: sales may not have synced yet, so theoretical usage is not shown as 0.</Notice> : null}
            {ok.coverage.state === "unavailable" ? <Notice title="Coverage could not be determined">Theoretical usage is not shown for this period.</Notice> : null}
            {ok.coverage.state === "partial" ? <Notice title="Partial coverage">{qty(ok.coverage.calculableSoldUnits)} of {qty(ok.coverage.soldUnits)} sold units are included{ok.coverage.excludedUnits != null && Number(ok.coverage.excludedUnits) > 0 ? `; ${qty(ok.coverage.excludedUnits)} excluded` : ""}. Totals understate actual usage. <Link className="font-semibold underline" to="/app/menu-costing">Review Menu Costing →</Link></Notice> : null}
            {ok.coverage.state === "verified" ? <p className="text-sm text-muted">Coverage verified: {qty(ok.coverage.calculableSoldUnits)} of {qty(ok.coverage.soldUnits)} sold units included.</p> : null}
            {(ok.coverage.exceptions ?? []).length ? <ul className="list-disc pl-5 text-xs text-muted">{(ok.coverage.exceptions ?? []).map((x, i) => <li key={`${x.reason}-${i}`}>{x.reason.replace(/_/g, " ")}{x.units != null ? ` · ${qty(x.units)} units` : ""}{x.count != null ? ` · ${x.count}` : ""}{x.date ? ` · ${x.date}` : ""}</li>)}</ul> : null}
          </div>

          {ok.totalsByUnit.length ? <section className="mt-3">
            <div className="flex flex-wrap items-baseline gap-x-3"><h2 className="flex items-center gap-2 text-base font-bold text-ink"><BarChart3 className="h-4 w-4" />Totals by unit</h2>{ok.mixedUnits ? <p className="text-xs text-muted">Items use different units, so totals are kept separate and never added together.</p> : null}</div>
            <ul className="mt-1 flex flex-wrap gap-2">{ok.totalsByUnit.map((t) => <li key={t.unit} className="flex flex-wrap items-baseline gap-x-4 rounded-xl border border-line px-3 py-1 text-sm" data-testid={`usage-total-${t.unit}`}><span className="font-bold text-ink">{t.unit}</span><span className="text-muted">Theoretical: <span className="font-semibold text-ink">{salesConfirmed ? qty(t.theoreticalUsage) : "Not confirmed"}</span></span><span className="text-muted">Count-based: <span className="font-semibold text-ink">{t.actualUsage == null ? "Unavailable" : qty(t.actualUsage)}</span></span><span className="text-muted">Variance: <span className="font-semibold text-ink">{t.variance == null ? "Unavailable" : qty(t.variance)}</span></span></li>)}</ul>
          </section> : null}

          <section className="mt-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2"><h2 className="text-base font-bold text-ink">Items</h2><div className="flex flex-wrap gap-3 text-sm font-semibold text-brand-700"><Link to="/app/inventory?view=counts">Review stock counts</Link><Link to="/app/menu-costing">Review Menu Costing</Link><Link to="/app/pos">POS</Link></div></div>
            {ok.rows.length ? <div className="mt-1 rounded-xl border border-line">
              <div className={`hidden gap-x-3 border-b border-line px-3 py-1 text-xs font-semibold text-muted lg:grid ${ROW_COLUMNS}`} aria-hidden="true">{COLUMN_HEADINGS.map((heading) => <span key={heading}>{heading}</span>)}</div>
              <ul>{ok.rows.map((row) => <UsageRow key={row.inventoryItemId} row={row} timezone={ok.period.timezone} theoreticalConfirmed={salesConfirmed} />)}</ul>
            </div> : <p className="mt-1 rounded-xl border border-line bg-slate-50 px-3 py-2 text-sm text-muted">No inventory items have usage evidence for this period.</p>}
          </section>
        </Card> : null}
      </div>
    </PageLayout>
  );
}

/**
 * Provider-neutral Usage & Variance (#439). Reads GET /api/pilot/usage-variance. If that route does not exist yet on the
 * deployed backend (404), falls back to the legacy Square-only report behind its own module gate so release order is safe.
 */
export function PilotUsageVariancePage() {
  const [legacy, setLegacy] = useState(false);
  const onUndeployed = useCallback(() => setLegacy(true), []);
  if (legacy) return <PilotModuleGate moduleKey="SQUARE_INTEGRATION" moduleName="Usage & Variance"><PilotSquareUsagePage /></PilotModuleGate>;
  return <UsageVarianceWorkspace onUndeployed={onUndeployed} />;
}
