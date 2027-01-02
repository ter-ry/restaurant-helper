import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Download, ExternalLink, Lock, RefreshCw, Save } from "lucide-react";
import { ThemedDateTimeInput } from "../components/ThemedDateTimeInput";
import { downloadDailyCloseCsv } from "../lib/dailyCloseExport";
import { Link, useLocation } from "react-router-dom";
import { DailyCloseCalendar, monthOf } from "./dailyClose/DailyCloseCalendar";
import { DailyCloseCorrections, type CorrectionSubmit } from "./dailyClose/DailyCloseCorrections";
import { DailyCloseFinalizeDialog } from "./dailyClose/DailyCloseFinalizeDialog";
import { Badge } from "../components/Badge";
import { Card } from "../components/Card";
import { SectionHeader } from "../components/SectionHeader";
import { describeReconciliation } from "./dailyClose/reconciliationUnits";
import { useWideWorkspace } from "./dailyClose/useWideWorkspace";
import { usePilotSession } from "./PilotSessionProvider";
import { WorkspacePageHeader } from "./workspace/WorkspacePageHeader";
import {
  correctPilotDailyClose,
  fetchPilotDailyClose,
  finalizePilotDailyClose,
  openPilotDailyClose,
  updatePilotDailyClose,
  type PilotDailyCloseResponse,
  type CashReconciliation,
} from "./pilotApi";
import { formatDate, formatDateTime, formatMoney, formatNumber, statusTone } from "./workspace/pilotWorkspaceUtils";

function currentBusinessDate(timeZone: string | null | undefined) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timeZone || "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}


function exceptionAction(exception: string) {
  const exact: Record<string, { href: string; label: string }> = {
    reorder_now: { href: "/app/inventory?view=reorder", label: "Review reorder" },
    unmapped_square_sales: { href: "/app/square", label: "Review mappings" },
    usage_variance: { href: "/app/inventory?view=usage", label: "Review usage" },
  };
  if (exact[exception]) return exact[exception];
  const text = exception.toLowerCase();
  if (text.includes("clover")) return { href: "/app/square", label: "Review Clover" };
  if (text.includes("variation") && text.includes("unmapped")) return { href: "/app/square", label: "Review mappings" };
  if (text.includes("refund") || text.includes("cancel")) return { href: "/app/square", label: "Review sales" };
  if (text.includes("sync") || text.includes("location") || text.includes("square")) return { href: "/app/square", label: "Review Square" };
  if (text.includes("recipe") || text.includes("mapping")) return { href: "/app/menu-costing", label: "Review Menu Costing" };
  if (text.includes("usage variance") || text.includes("variance")) return { href: "/app/inventory?view=usage", label: "Review usage" };
  return null;
}

export function PilotDailyClosePage() {
  const { currentLocation, locations, membershipRole } = usePilotSession();
  const location = useLocation();
  const queryLocationId = Number(new URLSearchParams(location.search).get("locationId"));
  const queryBusinessDate = new URLSearchParams(location.search).get("businessDate")?.trim() || "";
  const [selectedLocationId, setSelectedLocationId] = useState<number | null>(() =>
    Number.isFinite(queryLocationId) && queryLocationId > 0 ? queryLocationId : currentLocation?.id ?? locations[0]?.id ?? null,
  );
  const [selectedBusinessDate, setSelectedBusinessDate] = useState<string>(() => queryBusinessDate || currentBusinessDate(currentLocation?.timezone));
  const [data, setData] = useState<PilotDailyCloseResponse | null>(null);
  const [notes, setNotes] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<"open" | "notes" | "finalize" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [countedCash, setCountedCash] = useState("");
  const [confirmingFinalize, setConfirmingFinalize] = useState(false);
  const [finalizeError, setFinalizeError] = useState<string | null>(null);
  const [calendarMonth, setCalendarMonth] = useState<string>(() => monthOf(queryBusinessDate || currentBusinessDate(currentLocation?.timezone)));

  const currentSession = data?.session ?? null;
  const snapshot = currentSession?.currentSnapshot ?? data?.snapshot ?? null;
  const sales = (snapshot?.sales ?? {}) as Record<string, any>;
  const usage = snapshot?.usage ?? null;
  const attentionItems = (snapshot?.attentionItems ?? []) as Array<{ type: string; title: string; severity: string; href?: string; detail?: string; label?: string }>;
  const displayAttentionItems = attentionItems.length ? attentionItems : (data?.exceptions ?? []).map((exception) => { const action = exceptionAction(exception); return { type: "legacy", title: exception, severity: "warning", href: action?.href, label: action?.label, detail: "" }; });
  const history = data?.history ?? [];
  const locationOptions = locations;

  // Only the latest load may touch the screen: a slow reply for a selection the operator has left is dropped.
  const loadSequenceRef = useRef(0);
  const load = async (locationId = selectedLocationId, businessDate = selectedBusinessDate) => {
    const sequence = ++loadSequenceRef.current;
    if (!locationId) {
      setData(null);
      setCountedCash("");
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    setLoadFailed(false);
    setMessage(null);
    try {
      const response = await fetchPilotDailyClose(locationId, businessDate || null);
      if (sequence !== loadSequenceRef.current) return;
      setData(response);
      setNotes(response.session?.notes ?? "");
      setSelectedBusinessDate(response.businessDate);
      setCalendarMonth(monthOf(response.businessDate));
      const savedCash = response.snapshot?.cashReconciliation?.countedCash ?? response.snapshot?.manualReconciliation?.countedCash;
      setCountedCash(savedCash == null ? "" : String(savedCash));
    } catch (err) {
      if (sequence !== loadSequenceRef.current) return;
      setError(err instanceof Error ? err.message : "Could not load daily close.");
      setLoadFailed(true);
    } finally {
      if (sequence === loadSequenceRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!queryBusinessDate && !data && currentLocation?.timezone) {
      setSelectedBusinessDate(currentBusinessDate(currentLocation.timezone));
    }
  }, [currentLocation?.timezone, data, queryBusinessDate]);

  const openClose = async () => {
    if (!selectedLocationId) {
      setError("Choose a location first.");
      return;
    }
    setSaving("open");
    setError(null);
    setMessage(null);
    try {
      const response = await openPilotDailyClose({ locationId: selectedLocationId, businessDate: selectedBusinessDate || undefined });
      setData(response);
      setNotes(response.session?.notes ?? "");
      setSelectedBusinessDate(response.businessDate);
      const savedCash = response.snapshot?.cashReconciliation?.countedCash ?? response.snapshot?.manualReconciliation?.countedCash;
      setCountedCash(savedCash == null ? "" : String(savedCash));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start daily close.");
    } finally {
      setSaving(null);
      setLoading(false);
    }
  };

  const saveNotes = async () => {
    if (!currentSession) {
      return;
    }
    setSaving("notes");
    setError(null);
    setMessage(null);
    try {
      const response = await updatePilotDailyClose(currentSession.id, { notes, reconciliation: { countedCash: countedCash.trim() === "" ? null : Number(countedCash) } });
      setData(response);
      setNotes(response.session?.notes ?? notes);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the daily close note.");
    } finally {
      setSaving(null);
    }
  };

  const finalizeClose = async () => {
    if (!currentSession || saving !== null || showsOtherSelection) {
      return;
    }
    setSaving("finalize");
    setError(null);
    setFinalizeError(null);
    setMessage(null);
    try {
      const saved = await updatePilotDailyClose(currentSession.id, { notes, reconciliation: { countedCash: countedCash.trim() === "" ? null : Number(countedCash) } });
      setData(saved);
      const response = await finalizePilotDailyClose(saved.session?.id ?? currentSession.id);
      setData(response);
      setNotes(response.session?.notes ?? notes);
      setConfirmingFinalize(false);
      setCalendarMonth(monthOf(response.businessDate));
      setMessage("Daily close completed. The saved snapshot is now read-only.");
    } catch (err) {
      // Stay in the confirmation dialog so the failure is visible next to the retry action.
      setFinalizeError(err instanceof Error ? err.message : "Could not finalize the daily close.");
    } finally {
      setSaving(null);
    }
  };

  const selectedLocation = locationOptions.find((entry) => entry.id === selectedLocationId) ?? currentLocation ?? null;
  const squareSnapshotReady = !loading && Boolean(snapshot?.square);
  const squareStatus = squareSnapshotReady ? String(snapshot?.square?.squareStatus ?? "Not connected") : "Checking Square…";
  const squareSynced = squareSnapshotReady && Boolean(snapshot?.square?.squareSynced);
  const locationMapped = squareSnapshotReady && Boolean(snapshot?.square?.locationMapped);
  const squareConnected = squareSnapshotReady && squareStatus.toLowerCase() === "connected";
  const squareFreshness = snapshot?.square?.freshness as { state?: string } | undefined;
  // Clover locations return provider "clover" and no Square block; Square snapshots never carry a provider key.
  const isClover = snapshot?.provider === "clover";
  const salesUnavailable = !isClover && sales.salesStatus === "unavailable";
  const cloverStatus = isClover ? String(sales.cloverStatus ?? "Not connected") : "";
  const cloverConnected = cloverStatus.toLowerCase() === "connected";
  const providerMapped = isClover ? Boolean(sales.locationMapped) : locationMapped;
  const moneyOrUnavailable = (value: unknown) => (value == null || value === "" || !Number.isFinite(Number(value)) ? "Unavailable" : formatMoney(Number(value)));
  const foodCost = snapshot?.foodCost;
  const completed = currentSession?.status === "COMPLETED";
  const wide = useWideWorkspace();
  // A different close starts at its top, not wherever the previous one was scrolled to.
  const closePanelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (closePanelRef.current) closePanelRef.current.scrollTop = 0;
  }, [currentSession?.id]);
  const cashReconciliation: CashReconciliation = snapshot?.cashReconciliation ?? { status: "unavailable", mode: null, expectedCash: null, openingFloat: null, cashPayments: null, cashRefunds: null, paidIn: null, paidOut: null, closedCash: null };
  const finiteOrNull = (value: unknown) => (value != null && value !== "" && Number.isFinite(Number(value)) ? Number(value) : null); // Number(null) is 0: never invent a figure
  const expectedCash = finiteOrNull(cashReconciliation.expectedCash);
  const isCashTakingsMode = cashReconciliation.mode === "payments";
  const cashTakings = finiteOrNull(cashReconciliation.expectedCashTakings);
  const countedCashValue = countedCash.trim() === "" ? null : Number(countedCash);
  const partialExpectedCash = expectedCash == null ? finiteOrNull(cashReconciliation.partialExpectedCash) : null;
  const providerClosedRaw = cashReconciliation.providerClosedCash ?? cashReconciliation.closedCash;
  const squareClosedCash = providerClosedRaw != null && Number.isFinite(Number(providerClosedRaw)) ? Number(providerClosedRaw) : null;
  const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
  // Owner policy: variance = staff-counted cash minus verified expected cash. Square's drawer count is evidence only.
  const liveCount = !completed && countedCashValue != null && Number.isFinite(countedCashValue) ? countedCashValue : null;
  const cashDifference = liveCount != null
    ? (expectedCash != null ? round2(liveCount - expectedCash) : null)
    : (cashReconciliation.overShort != null && Number.isFinite(Number(cashReconciliation.overShort)) ? Number(cashReconciliation.overShort) : null);
  const countedForCompare = liveCount ?? (cashReconciliation.countedCash != null ? Number(cashReconciliation.countedCash) : null);
  const squareComparable = squareClosedCash != null && Number(cashReconciliation.unreconciledShiftCount ?? 0) === 0;
  const providerDifference = countedForCompare != null && squareComparable ? round2(countedForCompare - (squareClosedCash as number)) : null;
  const varianceUnavailableReason = expectedCash == null
    ? (cashReconciliation.varianceUnavailableReason ?? cashReconciliation.reason ?? `Expected cash could not be verified from ${isClover ? "Clover" : "Square"} for this business date.`)
    : "Enter the physically counted cash to calculate the variance.";
  const recordedWasteCost = Number(snapshot?.reconciliation?.recordedWasteCost ?? 0);
  const wasteDisplay = describeReconciliation(snapshot?.reconciliation, "recordedWaste", false);
  const adjustmentDisplay = describeReconciliation(snapshot?.reconciliation, "otherAdjustment", true);
  const correctionDisplay = describeReconciliation(snapshot?.reconciliation, "physicalCountCorrection", true);
  const legacyUnits = snapshot?.reconciliation?.unitBasis === "legacy_unitless";
  const wasteLabel = wasteDisplay.kind === "unavailable"
    ? wasteDisplay.text
    : wasteDisplay.kind === "value"
      ? `${recordedWasteCost > 0 ? `${formatMoney(recordedWasteCost)} · ` : ""}${wasteDisplay.text}`
      : recordedWasteCost > 0
        ? `${formatMoney(recordedWasteCost)} recorded`
        : "No recorded entries";

  // A failed or pending load leaves the previous close on screen. Nothing may change it while the selection says otherwise.
  const loadedLocationName = data?.location?.name ?? selectedLocation?.name ?? "";
  const showsOtherLocation = Boolean(data?.location && data.location.id !== selectedLocationId);
  const showsOtherDate = Boolean(data?.businessDate && data.businessDate !== selectedBusinessDate);
  const showsOtherSelection = showsOtherLocation || showsOtherDate;
  const canCorrect = completed && !showsOtherSelection && (membershipRole === "owner" || membershipRole === "manager");
  // Tracks which close is on screen so a slow correction/refresh for close A can never overwrite close B.
  const shownCloseRef = useRef<number | null>(null);
  shownCloseRef.current = currentSession?.id ?? null;
  const submitCorrection = async (payload: CorrectionSubmit) => {
    if (!currentSession) return;
    const targetId = currentSession.id;
    const stillShown = () => shownCloseRef.current === targetId;
    const response = await correctPilotDailyClose(targetId, payload);
    if (!stillShown()) return; // saved server-side; the operator already moved on
    // The correction response is partial (no history/usage), so merge it, then re-fetch authoritative state.
    setData((previous) => (previous && previous.session?.id === targetId ? { ...previous, ...response } : previous));
    try {
      const fresh = await fetchPilotDailyClose(currentSession.locationId, currentSession.businessDate);
      if (stillShown()) setData(fresh);
    } catch {
      if (stillShown()) setMessage("Correction saved, but the page could not refresh. Press Refresh to see the latest figures.");
    }
  };
  const blockers = snapshot?.completion?.blockers ?? [];
  const finalizeBlocked = snapshot?.readyToFinalize === false || blockers.length > 0;
  const finalizeSummary = {
    locationName: loadedLocationName,
    businessDate: data?.businessDate ? formatDate(data.businessDate) : "",
    netSales: salesUnavailable ? "Unavailable (not verified)" : moneyOrUnavailable(sales.netSales),
    countedCash: countedCashValue == null ? "Not entered" : formatMoney(countedCashValue),
    overShort: cashDifference == null ? "Unavailable" : cashDifference === 0 ? "Balanced" : cashDifference > 0 ? `${formatMoney(cashDifference)} over` : `${formatMoney(Math.abs(cashDifference))} short`,
    notes: notes.trim(),
  };
  const openHistorySession = (sessionDate: string) => {
    setSelectedBusinessDate(sessionDate);
    void load(selectedLocationId ?? undefined, sessionDate);
  };

  const saveNotesButton = (
    <button
      className="daily-close-secondary-action inline-flex min-h-10 items-center justify-center gap-2 rounded-xl border border-line bg-white px-3 py-2 text-sm font-semibold text-ink disabled:cursor-not-allowed disabled:opacity-50"
      type="button"
      disabled={saving !== null || showsOtherSelection}
      onClick={() => void saveNotes()}
    >
      <Save className="h-4 w-4" />
      Save notes
    </button>
  );

  return (
    <div className="workspace-page pilot-daily-close-page">
      <WorkspacePageHeader title="Daily Close" metrics={[]} className="xl:sr-only" />

      <Card className="compact-form p-3 xl:flex xl:flex-wrap xl:items-center xl:gap-x-4 xl:gap-y-2" data-testid="daily-close-toolbar">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between xl:flex-auto">
          <div className={`flex flex-wrap items-center gap-2 xl:min-w-0 xl:flex-nowrap ${locationOptions.length > 1 && !showsOtherSelection ? "xl:sr-only" : ""}`}>
            <p className="text-xs font-bold uppercase tracking-wide text-muted">Location</p>
            <h2 className="text-base font-bold text-ink xl:max-w-[14rem] xl:truncate" title={loadedLocationName}>{loadedLocationName || "No location selected"}</h2>
            <p className={`text-xs text-muted ${data?.businessDate && !showsOtherSelection ? "xl:sr-only" : ""}`}>
              {data?.businessDate ? `Business date ${formatDate(data.businessDate)}` : "Choose a location to start the close."}
            </p>
          </div>

          <div className="grid gap-2 sm:grid-cols-2 lg:min-w-[24rem] xl:flex xl:min-w-0 xl:flex-wrap xl:items-center xl:gap-3">
            {locationOptions.length > 1 ? (
              <label className="block xl:flex xl:items-center xl:gap-2">
                <span className="whitespace-nowrap text-sm font-semibold text-ink">Workspace location</span>
                <select
                  className="input mt-1 xl:mt-0 xl:w-48"
                  value={selectedLocationId ?? ""}
                  onChange={(event) => {
                    const nextLocationId = Number(event.target.value);
                    if (!Number.isFinite(nextLocationId) || nextLocationId <= 0) {
                      return;
                    }
                    setSelectedLocationId(nextLocationId);
                    void load(nextLocationId, selectedBusinessDate);
                  }}
                >
                  <option value="" disabled>
                    Select a location
                  </option>
                  {locationOptions.map((location) => (
                    <option key={location.id} value={location.id}>
                      {location.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <label className="block xl:flex xl:items-center xl:gap-2">
              <span className="whitespace-nowrap text-sm font-semibold text-ink">Business date</span>
              <ThemedDateTimeInput
                className="input mt-1 xl:mt-0"
                type="date"
                value={selectedBusinessDate}
                onChange={(event) => {
                  const nextBusinessDate = event.target.value;
                  setSelectedBusinessDate(nextBusinessDate);
                  void load(selectedLocationId ?? undefined, nextBusinessDate);
                }}
              />
            </label>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-line pt-3 xl:mt-0 xl:border-t-0 xl:pt-0">
          {currentSession && !completed ? (
            <>
              <button className="inline-flex min-h-10 items-center justify-center gap-2 rounded-xl bg-ink px-3 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50" type="button" disabled={saving !== null || loading || finalizeBlocked || showsOtherSelection} onClick={() => { setFinalizeError(null); setConfirmingFinalize(true); }}>
                <Lock className="h-4 w-4" />
                Complete close
              </button>
              {wide ? saveNotesButton : null}
            </>
          ) : !currentSession ? (
            <button className="inline-flex min-h-10 items-center justify-center gap-2 rounded-xl bg-ink px-3 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50" type="button" disabled={!selectedLocationId || saving !== null || loadFailed || loading || showsOtherSelection} onClick={() => void openClose()}>
              <RefreshCw className="h-4 w-4" />
              Start close
            </button>
          ) : null}
          {completed && currentSession ? (
            <button
              className="inline-flex min-h-10 items-center justify-center gap-2 rounded-xl bg-ink px-3 py-2 text-sm font-semibold text-white"
              type="button"
              onClick={() => downloadDailyCloseCsv(currentSession, loadedLocationName)}
            >
              <Download className="h-4 w-4" />
              Download close CSV
            </button>
          ) : null}
          {completed ? <Badge tone="success"><Lock className="mr-1 h-3.5 w-3.5" /> Completed snapshot</Badge> : null}
          {showsOtherSelection && !loading ? (
            <p className="text-sm text-amber-900" role="status" data-testid="daily-close-stale">
              Still showing {loadedLocationName} for {formatDate(data!.businessDate)}. Load your selection before making changes.
            </p>
          ) : null}
          {currentSession && !completed && finalizeBlocked ? (
            <p className="text-sm text-amber-900" role="status" data-testid="finalize-blocked">
              Cannot complete yet: {blockers.length ? blockers.map((b) => b.message).join(" ") : "Flowtally has not verified this day's figures."}
            </p>
          ) : null}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2 text-sm xl:mt-0" data-testid="daily-close-provider-status">
          <p className="text-xs font-bold uppercase tracking-wide text-muted">{isClover ? "Clover" : "Square"}</p>
          {isClover ? (
            <>
              <Badge tone={cloverConnected ? "success" : "neutral"}>{cloverStatus}</Badge>
              <Badge tone={providerMapped ? "success" : "warning"}>{providerMapped ? "Location mapped" : "Location unmapped"}</Badge>
            </>
          ) : (
            <>
              <Badge tone={squareConnected ? "success" : "neutral"}>{squareStatus}</Badge>
              <Badge tone={!squareSnapshotReady ? "neutral" : locationMapped ? "success" : "warning"}>{!squareSnapshotReady ? "Checking mapping…" : locationMapped ? "Location mapped" : "Location unmapped"}</Badge>
              {squareSynced ? <Badge tone="neutral">Synced</Badge> : null}
            </>
          )}
        </div>
        <div className="mt-3 flex flex-wrap gap-2 xl:ml-auto xl:mt-0">
          <Link className="daily-close-secondary-action inline-flex min-h-10 items-center justify-center gap-2 rounded-xl border border-line bg-white px-3 py-2 text-sm font-semibold text-ink" to="/app/square">
            <ExternalLink className="h-4 w-4" />
            {isClover ? "Open Clover settings" : squareSnapshotReady ? (squareConnected ? "Open Square" : "Connect Square") : "Checking Square…"}
          </Link>
          <button className="daily-close-secondary-action inline-flex min-h-10 items-center justify-center gap-2 rounded-xl border border-line bg-white px-3 py-2 text-sm font-semibold text-ink" type="button" onClick={() => void load()}>
            <RefreshCw className="h-4 w-4" />
            Refresh
          </button>
        </div>
      </Card>

      {error ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm leading-6 text-rose-900" role="alert">
          <span>{error}</span>
          {loadFailed && !loading ? (
            <button className="inline-flex min-h-10 items-center justify-center gap-2 rounded-xl border border-rose-300 bg-white px-3 py-2 text-sm font-semibold text-rose-900" type="button" onClick={() => void load()}>
              <RefreshCw className="h-4 w-4" />
              Try again
            </button>
          ) : null}
        </div>
      ) : null}
      {message ? <div className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm leading-6 text-emerald-900">{message}</div> : null}
      {loading ? <div className="rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm leading-6 text-muted" aria-busy="true">Loading daily close…</div> : null}

      <div className="grid gap-4 xl:min-h-0 xl:flex-1 xl:grid-cols-[minmax(0,1fr)_23rem] xl:grid-rows-[minmax(0,1fr)] 2xl:grid-cols-[minmax(0,1fr)_26rem]">
        <div
          ref={closePanelRef}
          className="workspace-card rounded-2xl border border-line bg-white shadow-soft xl:min-h-0 xl:overflow-y-auto"
          data-testid="daily-close-panel"
          {...(wide ? { role: "region", "aria-label": "Close details", tabIndex: 0 } : {})}
        >
          <SectionHeader
            title={completed ? "Completed daily close" : currentSession ? "Active daily close" : "Start a daily close"}
            description={
              completed
                ? "This saved close is read-only and kept as a historical snapshot."
                : "Use notes for unusual items and finalize once the numbers are ready."
            }
          />

          {currentSession ? (
            <div className="mt-5 space-y-5">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={statusTone(snapshot?.healthStatus ?? currentSession.status)}>{snapshot?.healthStatus ?? currentSession.status}</Badge>
                {isClover ? <Badge tone="neutral">Clover</Badge> : null}
                <Badge tone={isClover ? (cloverConnected ? "success" : "orange") : squareSynced ? "success" : "orange"}>{isClover ? cloverStatus : squareStatus}</Badge>
                <Badge tone={providerMapped ? "success" : "orange"}>{providerMapped ? "Mapped" : "Unmapped"}</Badge>
                {Number(cashReconciliation.openShiftCount ?? 0) > 0 ? <Badge tone="orange">{cashReconciliation.openShiftCount} cash drawer open</Badge> : null}
                {completed ? (
                  <Badge tone="neutral">
                    <Lock className="mr-1 h-3.5 w-3.5" />
                    Read only
                  </Badge>
                ) : null}
              </div>
              {completed ? (
                <DailyCloseCorrections
                  key={currentSession.id}
                  originalCountedCash={finiteOrNull(cashReconciliation.countedCash)}
                  originalOverShort={finiteOrNull(cashReconciliation.overShort)}
                  originalNotes={currentSession.notes ?? ""}
                  expectedCash={expectedCash}
                  corrections={data?.corrections ?? []}
                  effective={data?.effectiveSnapshot ?? null}
                  canCorrect={canCorrect}
                  onSubmit={submitCorrection}
                />
              ) : null}

              {squareFreshness?.state === "temporarily_unavailable" ? (
                <p className="text-sm text-muted">Square is temporarily unavailable. This close is showing the last known sales information.</p>
              ) : squareFreshness?.state === "stale" ? (
                <p className="text-sm text-muted">Square sales are waiting for an update. Flowtally will reconcile them automatically when a secure connection is available.</p>
              ) : null}

              {isClover ? (
                <p className="text-sm text-muted" data-testid="clover-data-basis">Clover figures use the orders already fetched into Flowtally for this business date. Fetch recent orders in Clover settings if sales look incomplete.</p>
              ) : null}

              <div>
                <div className="rounded-3xl border border-line bg-slate-50 p-4">
                  <p className="text-xs font-bold uppercase tracking-wide text-muted">Sales snapshot</p>
                  {isClover ? (
                    <dl className="mt-3 space-y-2 text-sm" data-testid="clover-sales">
                      <div className="flex items-center justify-between gap-3">
                        <dt className="text-muted">Net sales (excl. tax and tips)</dt>
                        <dd className="font-semibold text-ink" data-testid="clover-net-sales">{moneyOrUnavailable(sales.netSales)}</dd>
                      </div>
                      <div className="flex items-center justify-between gap-3">
                        <dt className="text-muted">Orders</dt>
                        <dd className="font-semibold text-ink">{formatNumber(Number(sales.orders ?? 0))}</dd>
                      </div>
                      <div className="flex items-center justify-between gap-3">
                        <dt className="text-muted">Tips</dt>
                        <dd className="font-semibold text-ink">{moneyOrUnavailable(sales.tips)}</dd>
                      </div>
                      <div className="flex items-center justify-between gap-3">
                        <dt className="text-muted">Delivery orders</dt>
                        <dd className="font-semibold text-ink">{formatNumber(Number(sales.deliveryOrders ?? 0))}</dd>
                      </div>
                      <div className="flex items-center justify-between gap-3">
                        <dt className="text-muted">Orders needing review</dt>
                        <dd className="font-semibold text-ink">{formatNumber(Number(sales.excludedOrders ?? 0))}</dd>
                      </div>
                      <div className="flex items-center justify-between gap-3">
                        <dt className="text-muted">Food cost</dt>
                        <dd className="font-semibold text-ink" data-testid="clover-food-cost">{foodCost?.available && foodCost.percent != null ? `${foodCost.percent}%` : "Unavailable"}</dd>
                      </div>
                      {!foodCost?.available && foodCost?.unavailableReason ? <p className="text-xs text-muted" data-testid="clover-food-cost-reason">{foodCost.unavailableReason}</p> : null}
                    </dl>
                  ) : (
                  salesUnavailable ? (
                  <div className="mt-3 space-y-2 text-sm" data-testid="square-sales-unavailable" role="status">
                    <p className="font-semibold text-ink">Sales unavailable</p>
                    <p className="text-muted" data-testid="square-sales-unavailable-reason">{String(sales.salesUnavailableReason || "Sales cannot be verified for this business date yet.")}</p>
                    {completed ? (
                      <p className="text-xs text-muted" data-testid="square-sales-unavailable-completed">Sales were recorded as unavailable when this close was completed. This is not a $0 day, and the saved record stays as it was.</p>
                    ) : (
                      <p className="text-xs text-muted">This is not a $0 day. Fetch Square sales again once the connection is healthy.</p>
                    )}
                  </div>
                  ) : (
                  <dl className="mt-3 space-y-2 text-sm">
                    <div className="flex items-center justify-between gap-3">
                      <dt className="text-muted">Net sales</dt>
                      <dd className="font-semibold text-ink">{formatMoney(Number(sales.netSales ?? 0))}</dd>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <dt className="text-muted">Orders</dt>
                      <dd className="font-semibold text-ink">{formatNumber(Number(sales.orders ?? 0))}</dd>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <dt className="text-muted">Refunds</dt>
                      <dd className="font-semibold text-ink">{formatMoney(Number(sales.refunds ?? 0))}</dd>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <dt className="text-muted">Cancelled</dt>
                      <dd className="font-semibold text-ink">{formatNumber(Number(sales.cancelledOrders ?? 0))}</dd>
                    </div>
                  </dl>
                  )
                  )}
                </div>

              </div>


              <div className="rounded-3xl border border-line bg-slate-50 p-4">
                <SectionHeader title={isCashTakingsMode ? "Cash takings" : "Cash reconciliation"} description={isCashTakingsMode ? "Square cash takings for this business date." : "Close the cash drawer against the sales data available for this business date."} />
                {isCashTakingsMode ? (
                  <>
                    <p className="mt-4 text-lg font-semibold text-ink">Square cash takings: {cashTakings == null ? "Unavailable" : formatMoney(cashTakings)}</p>
                    <p className="mt-2 text-sm text-muted">Full drawer reconciliation requires Square Cash Drawer access.</p>
                    {cashReconciliation.reconnectRequired ? <Link className="mt-2 inline-flex font-semibold text-ink underline" to="/app/square">Reconnect Square →</Link> : null}
                  </>
                ) : (
                <>
                <div className="mt-4 grid gap-3 sm:grid-cols-3">
                  <div>
                    <p className="text-xs font-bold uppercase tracking-wide text-muted">Expected cash</p>
                    <p className="mt-1 text-lg font-semibold text-ink">{expectedCash == null ? "Unavailable" : formatMoney(expectedCash)}</p>
                  </div>
                  <label className="block">
                    <span className="text-xs font-bold uppercase tracking-wide text-muted">Counted cash</span>
                    <input
                      className="input mt-1"
                      type="number"
                      inputMode="decimal"
                      min="0"
                      step="0.01"
                      value={countedCash}
                      disabled={completed}
                      onChange={(event) => setCountedCash(event.target.value)}
                      placeholder="0.00"
                    />
                  </label>
                  <div>
                    <p className="text-xs font-bold uppercase tracking-wide text-muted">Over / short</p>
                    <p className={`mt-1 text-lg font-semibold ${cashDifference == null ? "text-muted" : cashDifference === 0 ? "text-emerald-700" : "text-amber-700"}`}>
                      {cashDifference == null ? "Variance unavailable" : cashDifference === 0 ? "Balanced" : cashDifference > 0 ? `${formatMoney(cashDifference)} over` : `${formatMoney(Math.abs(cashDifference))} short`}
                    </p>
                  </div>
                </div>
                {cashDifference == null ? (
                  <div className="mt-3 rounded-2xl border border-dashed border-line px-3 py-2 text-sm text-muted" data-testid="variance-unavailable">
                    <p>{varianceUnavailableReason}</p>
                    {partialExpectedCash != null ? <p className="mt-1" data-testid="partial-expected-cash">Observed so far in Square: {formatMoney(partialExpectedCash)}. This is not a verified expected cash for the day, so no variance is shown.</p> : null}
                    {cashReconciliation.reconnectRequired ? <Link className="mt-2 inline-flex font-semibold text-ink underline" to="/app/square">Reconnect Square →</Link> : null}
                  </div>
                ) : null}
                {squareClosedCash != null ? (
                  <p className="mt-3 text-sm text-muted" data-testid="square-drawer-count">Square drawer count (provider-reported): {formatMoney(squareClosedCash)}. This does not replace the cash your team counted.</p>
                ) : null}
                {providerDifference != null && Math.abs(providerDifference) >= 0.01 ? (
                  <div className="mt-3 rounded-2xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950" data-testid="count-disagreement">
                    <p className="font-semibold">Your count differs from Square&apos;s drawer count</p>
                    <p>You counted {formatMoney(countedForCompare as number)}; Square reported {formatMoney(squareClosedCash as number)} ({providerDifference > 0 ? "+" : "-"}{formatMoney(Math.abs(providerDifference))}).</p>
                  </div>
                ) : null}
                {cashDifference != null && cashDifference !== 0 ? (
                  <div className="mt-4 rounded-2xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950">
                    {cashReconciliation.possibleMatches?.length ? (
                      <>
                        <p className="font-semibold">Possible matches</p>
                        <ul className="mt-2 space-y-2">
                          {cashReconciliation.possibleMatches.map((match, index) => (
                            <li key={`${match.shiftId ?? "shift"}-${match.createdAt ?? index}-${match.type}`} className="flex items-start justify-between gap-3">
                              <span>{match.description ?? match.type.replaceAll("_", " ")}{match.createdAt ? ` · ${formatDateTime(match.createdAt)}` : ""}</span>
                              <span className="shrink-0 font-semibold">{formatMoney(match.amount)}</span>
                            </li>
                          ))}
                        </ul>
                      </>
                    ) : (
                      <>
                        <p className="font-semibold">Likely causes</p>
                        <ul className="mt-2 list-disc space-y-1 pl-5">
                          <li>Check for a missed cash sale or incorrect tender type.</li>
                          <li>Review paid-out, float, refund, and change entries.</li>
                          <li>Confirm the counted amount and add a note before completing the close.</li>
                        </ul>
                      </>
                    )}
                  </div>
                ) : null}
                </>
                )}
              </div>
              {displayAttentionItems.length ? (
                <div className="daily-close-exceptions rounded-3xl border border-amber-200 bg-amber-50 p-4">
                  <p className="text-sm font-bold text-amber-900">Needs attention</p>
                  <ul className="mt-3 space-y-2 text-sm leading-6 text-amber-950">
                    {displayAttentionItems.map((item) => (
                      <li key={`${item.type}-${item.title}`} className="flex items-start justify-between gap-3">
                        <div className="flex items-start gap-2"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /><span><strong>{item.title}</strong>{item.detail ? ` — ${item.detail}` : ""}</span></div>
                        {item.href ? <Link className="shrink-0 font-semibold text-amber-900 underline" to={item.href}>{item.label ?? (item.type === "usage_variance" ? "Review usage" : item.type === "unmapped_square_sales" ? "Review mappings" : "Review sales")} →</Link> : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <div className="daily-close-no-blockers rounded-3xl border border-line bg-slate-50 p-3 text-sm text-muted"><p className="font-semibold text-ink">No current exceptions.</p></div>
              )}

              <div className="rounded-3xl border border-line bg-white p-4">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-bold text-ink">Notes</p>
                  <span className="text-xs font-semibold uppercase tracking-wide text-muted">{completed ? `Read only · Completed ${formatDateTime(currentSession.completedAt)}` : "Draft"}</span>
                </div>
                <textarea
                  className="input mt-3 min-h-10 w-full"
                  rows={1}
                  value={notes}
                  disabled={completed}
                  onChange={(event) => setNotes(event.target.value)}
                  placeholder="Add context for unusual sales, waste, or count discrepancies."
                />
                {currentSession && !completed && !wide ? <div className="mt-3">{saveNotesButton}</div> : null}
              </div>

              <div className="rounded-3xl border border-line bg-slate-50 p-4">
                <SectionHeader title="Additional context" description="Optional operational context for this close." />
                {legacyUnits ? <p className="mt-2 text-xs text-muted" data-testid="close-legacy-units">Older close: quantities were recorded without units.</p> : null}
                <div className="mt-4 grid gap-3 text-sm sm:grid-cols-3">
                  <div><p className="text-xs font-bold uppercase tracking-wide text-muted">Waste</p><p className="mt-1 font-semibold text-ink">{wasteLabel}</p></div>
                  {adjustmentDisplay.kind !== "none" ? <div data-testid="close-adjustments"><p className="text-xs font-bold uppercase tracking-wide text-muted">Adjustments</p><p className="mt-1 font-semibold text-ink">{adjustmentDisplay.text}</p></div> : null}
                  {correctionDisplay.kind !== "none" ? <div data-testid="close-count-corrections"><p className="text-xs font-bold uppercase tracking-wide text-muted">Count corrections</p><p className="mt-1 font-semibold text-ink">{correctionDisplay.text}</p></div> : null}
                  <div><p className="text-xs font-bold uppercase tracking-wide text-muted">Physical comparison</p><p className="mt-1 font-semibold text-ink">{usage?.totals?.actualUsage == null ? "Not available for this date" : "Available"}</p></div>
                </div>
              </div>
            </div>
          ) : (
            <div className="mt-5 rounded-3xl border border-dashed border-line bg-slate-50 p-6 text-sm leading-6 text-muted">
              <p className="font-semibold text-ink">Start a daily close for this location.</p>
              <p className="mt-2">
                Flowtally will snapshot sales, usage, and exceptions so you can review the day before marking it complete.
              </p>
              <div className="mt-4 flex flex-wrap gap-3">
                <Link className="inline-flex min-h-11 items-center justify-center rounded-2xl border border-line bg-white px-4 py-2 text-sm font-semibold text-ink transition hover:bg-slate-50" to="/app/square">
                  {isClover ? "Review Clover" : "Review Square"}
                </Link>
              </div>
            </div>
          )}
        </div>

        <div
          className="space-y-4 xl:min-h-0 xl:overflow-y-auto"
          data-testid="daily-close-side-column"
          {...(wide ? { role: "region", "aria-label": "Calendar and history", tabIndex: 0 } : {})}
        >
          <Card className="workspace-card">
            <div className="xl:sr-only">
              <SectionHeader title="Calendar" />
            </div>
            <div className="mt-1 xl:mt-0">
              <DailyCloseCalendar
                month={calendarMonth}
                sessions={history}
                selectedDate={selectedBusinessDate}
                today={currentBusinessDate(selectedLocation?.timezone ?? data?.location?.timezone)}
                disabled={loading || saving !== null}
                onMonthChange={setCalendarMonth}
                onSelectDate={openHistorySession}
              />
            </div>
          </Card>

          <Card className="workspace-card">
            <SectionHeader title="History" description="Completed and draft closes for this location." />
            <ul className="mt-3 divide-y divide-line rounded-2xl border border-line" data-testid="daily-close-history-list">
              {history.length ? (
                history.slice(0, 6).map((session) => (
                  <li key={session.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2">
                    <div className="min-w-0 flex-1 basis-40">
                      <p className="text-sm font-semibold text-ink">{formatDate(session.businessDate)}</p>
                      <p className="truncate text-xs text-muted">
                        {session.status === "COMPLETED" ? `Completed ${formatDateTime(session.completedAt)}` : "Draft"}
                      </p>
                      {session.notes ? <p className="truncate text-xs text-slate-700">{session.notes}</p> : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Badge tone={statusTone(session.status)}>{session.status}</Badge>
                      <button
                        className="inline-flex min-h-10 items-center justify-center rounded-xl border border-line bg-white px-3 py-2 text-xs font-semibold text-ink transition hover:bg-slate-50"
                        type="button"
                        aria-label={`Open ${formatDate(session.businessDate)}`}
                        onClick={() => openHistorySession(session.businessDate)}
                      >
                        Open
                      </button>
                    </div>
                  </li>
                ))
              ) : (
                <li className="px-4 py-4 text-sm text-muted">No daily close history yet.</li>
              )}
            </ul>
          </Card>
        </div>
      </div>
      {confirmingFinalize ? (
        <DailyCloseFinalizeDialog
          summary={finalizeSummary}
          busy={saving === "finalize"}
          error={finalizeError}
          onConfirm={() => void finalizeClose()}
          onCancel={() => setConfirmingFinalize(false)}
        />
      ) : null}
    </div>
  );
}
