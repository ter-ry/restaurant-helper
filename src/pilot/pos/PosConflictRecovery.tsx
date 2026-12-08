import { useRef, useState } from "react";
import { Button } from "../../components/Button";
import { Modal } from "../../components/Modal";
import { deletePilotCloverLocationMapping } from "../pilotApi";

/**
 * Owner-only, explicit recovery for a location that has both Square and Clover active.
 * Calls the existing location-scoped Clover unmap endpoint only after confirmation; Square, other
 * locations and history are untouched. Nothing is ever switched or disconnected implicitly.
 */
export function PosConflictRecovery({ organizationId, locationId, locationName, isOwner, onResolved }: {
  organizationId: number;
  locationId: number;
  locationName: string;
  isOwner: boolean;
  /** Re-resolve the provider from authoritative server state. */
  onResolved: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<"idle" | "pending" | "rechecking">("idle");
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);

  if (!isOwner) {
    return (
      <p className="mt-2" data-testid="pos-conflict-nonowner">
        Only the account owner can resolve this. Ask the owner to open POS for {locationName} and remove the point-of-sale provider this location no longer uses.
      </p>
    );
  }

  const close = () => { if (!inFlight.current) { setOpen(false); setError(null); } };

  async function confirm() {
    if (inFlight.current) return;
    inFlight.current = true;
    setPhase("pending");
    setError(null);
    try {
      await deletePilotCloverLocationMapping(organizationId, locationId);
      setPhase("rechecking");
      onResolved();
    } catch (err) {
      setPhase("idle");
      setError(err instanceof Error && err.message ? err.message : "The request failed.");
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <div className="mt-3">
      <p>Only the Clover link for this one location can be removed here. Square stays connected.</p>
      <Button className="mt-3" type="button" variant="secondary" onClick={() => setOpen(true)} disabled={phase === "rechecking"}>
        Unmap Clover from {locationName}
      </Button>
      {phase === "rechecking" ? <p role="status" className="mt-2 font-semibold">Clover was unmapped from {locationName}. Re-checking the connection…</p> : null}
      {open && phase !== "rechecking" ? (
        <Modal title={`Unmap Clover from ${locationName}?`} onClose={close} size="small">
          <div className="space-y-3 text-sm leading-6 text-ink">
            <p>This removes the Clover link for <strong>{locationName}</strong> only. Square, your other locations and all past sales, usage, inventory movements and Daily Close records are kept.</p>
            <p role="note" className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-amber-950"><strong>This cannot be undone.</strong> The Clover menu-item mappings for {locationName} are deleted and are not restored if Clover is mapped again; they would have to be rebuilt by hand.</p>
            {error ? <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-rose-900">Clover was not unmapped. {error} You can try again.</p> : null}
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button type="button" variant="ghost" onClick={close} disabled={phase === "pending"}>Cancel</Button>
              <Button type="button" onClick={() => void confirm()} disabled={phase === "pending"} aria-busy={phase === "pending"}>
                {phase === "pending" ? "Unmapping…" : error ? "Retry unmap" : "Unmap Clover"}
              </Button>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
