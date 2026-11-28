import { Lock } from "lucide-react";
import { Modal } from "../../components/Modal";

export interface FinalizeSummary {
  locationName: string;
  businessDate: string;
  netSales: string;
  countedCash: string;
  overShort: string;
  notes: string;
}

/** Explicit confirmation before a close becomes an immutable record. */
export function DailyCloseFinalizeDialog({ summary, busy, error, onConfirm, onCancel }: { summary: FinalizeSummary; busy: boolean; error: string | null; onConfirm: () => void; onCancel: () => void }) {
  return (
    <Modal title="Complete this daily close?" size="small" onClose={() => { if (!busy) onCancel(); }}>
      <div className="space-y-4 text-sm" data-testid="finalize-dialog">
        <p className="leading-6 text-muted">
          Completing freezes the sales, usage and cash figures for this day. Afterwards only counted cash and notes can change, through an audited correction with a reason.
        </p>
        <dl className="space-y-2 rounded-2xl border border-line bg-slate-50 p-3">
          {([["Location", summary.locationName], ["Business date", summary.businessDate], ["Net sales", summary.netSales], ["Counted cash", summary.countedCash], ["Over / short", summary.overShort], ["Notes", summary.notes || "None"]] as const).map(([label, value]) => (
            <div key={label} className="flex justify-between gap-3"><dt className="text-muted">{label}</dt><dd className="text-right font-semibold text-ink">{value}</dd></div>
          ))}
        </dl>
        {error ? <p className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-rose-900" role="alert">{error}</p> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="min-h-11 rounded-2xl border border-line bg-white px-4 text-sm font-semibold text-ink disabled:opacity-50" disabled={busy} onClick={onCancel}>Cancel</button>
          <button type="button" className="inline-flex min-h-11 items-center gap-2 rounded-2xl bg-ink px-4 text-sm font-semibold text-white disabled:opacity-50" disabled={busy} onClick={onConfirm}>
            <Lock className="h-4 w-4" />
            {busy ? "Completing…" : error ? "Retry complete close" : "Confirm and complete"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
