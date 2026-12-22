import { Pencil } from "lucide-react";
import { useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import { SectionHeader } from "../../components/SectionHeader";
import type { PilotDailyCloseCorrection, PilotDailyCloseEffectiveSnapshot } from "../pilotApi";
import { formatDateTime, formatMoney } from "../workspace/pilotWorkspaceUtils";

export const MIN_REASON = 10;

export interface CorrectionSubmit {
  reason: string;
  countedCash?: number | null;
  notes?: string;
  idempotencyKey: string;
}

const money = (value: number | null | undefined) => (value == null || !Number.isFinite(Number(value)) ? "Not recorded" : formatMoney(Number(value)));
const overShortText = (value: number | null | undefined) =>
  value == null || !Number.isFinite(Number(value)) ? "Unavailable" : Number(value) === 0 ? "Balanced" : Number(value) > 0 ? `${formatMoney(Number(value))} over` : `${formatMoney(Math.abs(Number(value)))} short`;

function newKey() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `dc-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Original-versus-corrected presentation plus the audited correction form for a completed close.
 * The original snapshot is never edited: corrections append. The idempotency key is created once per
 * attempt and reused on retry; editing any field starts a new attempt (new key).
 */
export function DailyCloseCorrections({
  originalCountedCash,
  originalOverShort,
  originalNotes,
  expectedCash,
  corrections,
  effective,
  canCorrect,
  onSubmit,
}: {
  originalCountedCash: number | null;
  originalOverShort: number | null;
  originalNotes: string;
  expectedCash: number | null;
  corrections: PilotDailyCloseCorrection[];
  effective: PilotDailyCloseEffectiveSnapshot | null;
  canCorrect: boolean;
  onSubmit: (payload: CorrectionSubmit) => Promise<void>;
}) {
  const current = corrections.length ? corrections[corrections.length - 1].after : null;
  const currentCash = current && "countedCash" in current ? current.countedCash ?? null : originalCountedCash;
  const currentNotes = current && "notes" in current ? current.notes ?? "" : originalNotes;
  const [open, setOpen] = useState(false);
  const [cash, setCash] = useState("");
  const [notes, setNotes] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const keyRef = useRef<string | null>(null);

  const edit = (apply: () => void) => {
    apply();
    keyRef.current = null; // changed values are a different correction
    setError(null);
    setDone(null);
  };
  const begin = () => {
    setCash(currentCash == null ? "" : String(currentCash));
    setNotes(currentNotes);
    setReason("");
    setError(null);
    setDone(null);
    keyRef.current = null;
    setOpen(true);
  };

  const cashNumber = cash.trim() === "" ? null : Number(cash);
  const cashInvalid = cashNumber != null && (!Number.isFinite(cashNumber) || cashNumber < 0);
  const cashChanged = (cashNumber ?? null) !== (currentCash ?? null);
  const notesChanged = notes.trim() !== currentNotes.trim();
  const reasonOk = reason.trim().length >= MIN_REASON;
  const canSubmit = !busy && !cashInvalid && (cashChanged || notesChanged) && reasonOk;

  const submit = async () => {
    if (!canSubmit) return;
    keyRef.current ??= newKey();
    setBusy(true);
    setError(null);
    try {
      await onSubmit({
        reason: reason.trim(),
        ...(cashChanged ? { countedCash: cashNumber } : {}),
        ...(notesChanged ? { notes: notes.trim() } : {}),
        idempotencyKey: keyRef.current,
      });
      keyRef.current = null;
      setOpen(false);
      setDone("Correction saved. The original close is kept and the correction is recorded in the audit trail.");
    } catch (err) {
      // Keep the key: retrying the same values is safe even if the first request did commit.
      setError(err instanceof Error ? err.message : "Could not save the correction. Retry is safe and will not record it twice.");
    } finally {
      setBusy(false);
    }
  };

  if (!corrections.length && !canCorrect) return null;

  return (
    <div className="rounded-3xl border border-line bg-white p-4" data-testid="daily-close-corrections">
      <SectionHeader title="Corrections" description="Sales, tips and usage stay as completed. Counted cash and notes can be corrected with a recorded reason." />
      {done ? <p className="mt-3 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-900" role="status">{done}</p> : null}
      {corrections.length ? (
        <div className="mt-3 break-words">
          <table className="w-full text-left text-sm" data-testid="original-vs-corrected">
            <thead><tr className="text-xs uppercase tracking-wide text-muted"><th className="py-1 pr-3 font-bold">Figure</th><th className="py-1 pr-3 font-bold">Original</th><th className="py-1 font-bold">Corrected</th></tr></thead>
            <tbody className="align-top">
              <tr className="border-t border-line"><td className="py-2 pr-3 text-muted">Counted cash</td><td className="py-2 pr-3">{money(originalCountedCash)}</td><td className="py-2 font-semibold">{money(currentCash)}</td></tr>
              <tr className="border-t border-line"><td className="py-2 pr-3 text-muted">Over / short</td><td className="py-2 pr-3">{overShortText(originalOverShort)}</td><td className="py-2 font-semibold">{overShortText(effective?.cashReconciliation?.overShort ?? null)}</td></tr>
              <tr className="border-t border-line"><td className="py-2 pr-3 text-muted">Notes</td><td className="py-2 pr-3">{originalNotes || "None"}</td><td className="py-2 font-semibold">{currentNotes || "None"}</td></tr>
            </tbody>
          </table>
          <h3 className="mt-4 text-xs font-bold uppercase tracking-wide text-muted">Audit trail</h3>
          <ol className="mt-2 space-y-2 text-sm" data-testid="correction-audit-trail">
            {corrections.map((entry) => (
              <li key={entry.id} className="rounded-2xl border border-line bg-slate-50 px-3 py-2">
                <p className="font-semibold text-ink">#{entry.sequence} · {formatDateTime(entry.createdAt)}</p>
                <p className="text-muted">Reason: {entry.reason}</p>
                {"countedCash" in entry.after && entry.after.countedCash !== entry.before.countedCash ? <p>Counted cash {money(entry.before.countedCash)} → {money(entry.after.countedCash)}</p> : null}
                {"notes" in entry.after && entry.after.notes !== entry.before.notes ? <p>Notes updated</p> : null}
              </li>
            ))}
          </ol>
        </div>
      ) : null}
      {canCorrect ? (
        <button type="button" className="mt-3 inline-flex min-h-11 items-center gap-2 rounded-2xl bg-ink px-4 text-sm font-semibold text-white" onClick={begin}>
          <Pencil className="h-4 w-4" aria-hidden="true" />
          Correct counted cash or notes
        </button>
      ) : null}
      {canCorrect && open ? (
        <Modal title="Correct completed close" size="small" onClose={() => { if (!busy) setOpen(false); }}>
          <form
            className="space-y-3"
            onSubmit={(event) => { event.preventDefault(); void submit(); }}
            // Focus scrolling ignores the pinned footer; scrollIntoView honours the fields' scroll margins.
            onFocus={(event) => { if (event.target.matches("input, textarea")) event.target.scrollIntoView?.({ block: "nearest" }); }}
            aria-label="Correct completed close"
          >
            <label className="block"><span className="text-sm font-semibold text-ink">Counted cash</span>
              <input className="input mt-1 scroll-mb-48 scroll-mt-16" type="number" inputMode="decimal" min="0" step="0.01" value={cash} disabled={busy} onChange={(e) => edit(() => setCash(e.target.value))} aria-invalid={cashInvalid} />
            </label>
            {expectedCash != null && cashNumber != null && !cashInvalid ? <p className="text-xs text-muted">Over / short will be recalculated by Flowtally against expected cash {formatMoney(expectedCash)}.</p> : null}
            <label className="block"><span className="text-sm font-semibold text-ink">Notes</span>
              <textarea className="input mt-1 w-full scroll-mb-48 scroll-mt-16" rows={2} value={notes} disabled={busy} onChange={(e) => edit(() => setNotes(e.target.value))} />
            </label>
            <label className="block"><span className="text-sm font-semibold text-ink">Reason for correction (required, at least {MIN_REASON} characters)</span>
              <textarea className="input mt-1 w-full scroll-mb-48 scroll-mt-16" rows={2} value={reason} disabled={busy} onChange={(e) => edit(() => setReason(e.target.value))} />
            </label>
            <div className="sticky bottom-0 -mx-3 -mb-3 space-y-2 border-t border-line bg-white p-3 sm:-mx-4 sm:-mb-4 sm:px-4">
              {!cashChanged && !notesChanged ? <p className="text-xs text-muted">Change counted cash or notes to enable saving.</p> : null}
              {error ? <p className="max-h-24 overflow-y-auto rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-900" role="alert">{error}</p> : null}
              <div className="flex flex-wrap justify-end gap-2">
                <button type="button" className="min-h-11 rounded-2xl border border-line bg-white px-4 text-sm font-semibold text-ink disabled:opacity-50" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
                <button type="submit" className="min-h-11 rounded-2xl bg-ink px-4 text-sm font-semibold text-white disabled:opacity-50" disabled={!canSubmit}>{busy ? "Saving correction…" : error ? "Retry correction" : "Save correction"}</button>
              </div>
            </div>
          </form>
        </Modal>
      ) : null}
    </div>
  );
}
