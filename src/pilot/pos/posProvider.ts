import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { CustomerApiError } from "../../lib/customerAuth";
import { PilotApiError, fetchPilotCloverStatus, fetchPilotPosLocationStatus, fetchPilotSquareStatus, type PilotPosLocationStatus } from "../pilotApi";
import { usePilotSession } from "../PilotSessionProvider";

/**
 * Per-location POS provider resolution for the provider-neutral /app/pos entry.
 *
 * The provider for a location comes only from the server (GET /api/pilot/pos/location-status, which
 * applies the backend rule in backend/pos_provider.py): no client-side inference. Any error,
 * unauthorized, unknown/mismatched location or inconsistent answer fails closed. Org-level
 * Square/Clover status is read only for onboarding copy. Nothing here connects, disconnects or switches a provider.
 */
export type PosProviderKind = "square" | "clover" | "unconnected" | "conflict";

export interface PosProviderResolution {
  kind: PosProviderKind;
  locationId: number;
  /** The Square module is enabled for this organization (Clover access never depends on it). */
  squareModuleEnabled: boolean;
  /** Square is connected for the organization (it may not be mapped to this location). */
  squareOrgConnected: boolean;
  /** Clover is enabled for this organization (allowlisted and configured). */
  cloverAvailable: boolean;
  /** Clover status is owner-only; true when the signed-in user cannot read it. */
  cloverRestricted: boolean;
  cloverOrgConnected: boolean;
  /** Server-authoritative: this user may resolve a conflict (owner) at this location. */
  canManage: boolean;
}

export interface PosProviderInputs {
  locationId: number;
  squareModuleEnabled?: boolean;
  /** Authoritative per-location answer from GET /api/pilot/pos/location-status. */
  locationStatus: PilotPosLocationStatus;
  squareConnection: { status: string } | null;
  clover: { enabled: boolean; restricted: boolean; connection: { status: string } | null };
}

const KNOWN_PROVIDERS = ["square", "clover"];

/**
 * Derives the provider from the server's per-location answer and fails closed (throws) on anything
 * unknown, inconsistent or addressed to another location. Connection flags only drive onboarding copy.
 */
export function resolvePosProvider(input: PosProviderInputs): PosProviderResolution {
  const s = input.locationStatus;
  const providers = Array.isArray(s.activeProviders) ? s.activeProviders : null;
  if (!s || s.locationId !== input.locationId || !providers || providers.some((p) => !KNOWN_PROVIDERS.includes(p)) || new Set(providers).size !== providers.length) {
    throw new Error("The server returned an unrecognised point-of-sale status for this location.");
  }
  const expected: PosProviderKind = providers.length > 1 ? "conflict" : providers.length === 1 ? (providers[0] as PosProviderKind) : "unconnected";
  if (s.status !== expected) throw new Error("The server returned an inconsistent point-of-sale status for this location.");
  return {
    kind: expected,
    locationId: input.locationId,
    squareModuleEnabled: input.squareModuleEnabled ?? true,
    squareOrgConnected: input.squareConnection?.status === "connected",
    cloverAvailable: input.clover.enabled,
    cloverRestricted: input.clover.restricted,
    cloverOrgConnected: Boolean(input.clover.enabled && input.clover.connection?.status === "connected"),
    canManage: s.canManage === true,
  };
}

export type PosProviderState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "no-location" }
  | { status: "ready"; resolution: PosProviderResolution; key: string };

export function usePosProvider(): PosProviderState & { reload: () => void } {
  const { organization, currentLocation, user, enabledModuleKeys } = usePilotSession();
  const squareModuleEnabled = enabledModuleKeys.includes("SQUARE_INTEGRATION");
  const routerLocation = useLocation();
  // Every visit to the /app/pos entry re-resolves, so a connect/disconnect/mapping change made inside a
  // workspace is reflected without a browser reload. Child routes keep the last entry key (no extra fetch).
  const entryKey = useRef(routerLocation.key);
  if (routerLocation.pathname.replace(/\/+$/, "") === "/app/pos") entryKey.current = routerLocation.key;
  const key = entryKey.current;
  const [state, setState] = useState<PosProviderState>({ status: "loading" });
  const requestId = useRef(0);
  const organizationId = organization?.id ?? null;
  const locationId = currentLocation?.id ?? null;
  const userId = user?.id ?? null;

  const load = useCallback(async () => {
    const id = ++requestId.current;
    if (!organizationId) return;
    if (!locationId) {
      setState({ status: "no-location" });
      return;
    }
    setState({ status: "loading" });
    try {
      const [serverStatus, square, cloverStatus] = await Promise.all([
        fetchPilotPosLocationStatus(locationId),
        // POS access is provider-neutral: without the Square module Square is simply "not available" and is never
        // queried, while Clover keeps its own allowlist/role checks on the server.
        squareModuleEnabled
          ? fetchPilotSquareStatus(organizationId).then(
              (status) => status.connection,
              (err: unknown) => {
                // Square can be restricted (403/404) while Clover is available: that is "no Square", not a failure.
                // fetchPilotSquareStatus delegates to the customer API client, which throws CustomerApiError (not PilotApiError).
                if ((err instanceof CustomerApiError || err instanceof PilotApiError) && (err.status === 403 || err.status === 404)) return null;
                throw err;
              },
            )
          : Promise.resolve(null),
        fetchPilotCloverStatus(organizationId).then(
          (status) => ({ status, restricted: false }),
          (err: unknown) => {
            // Clover status is owner-only; a 403 means "cannot see", not "not connected".
            if (err instanceof PilotApiError && err.status === 403) return { status: null, restricted: true };
            throw err;
          },
        ),
      ]);
      if (requestId.current !== id) return;
      setState({
        status: "ready",
        key,
        resolution: resolvePosProvider({
          locationId,
          squareModuleEnabled,
          locationStatus: serverStatus,
          squareConnection: square,
          clover: {
            enabled: Boolean(cloverStatus.status?.enabled),
            restricted: cloverStatus.restricted,
            connection: cloverStatus.status?.connection ?? null,
          },
        }),
      });
    } catch (err) {
      if (requestId.current !== id) return;
      setState({ status: "error", message: err instanceof Error ? err.message : "Could not determine the point-of-sale provider." });
    }
  }, [organizationId, locationId, key, squareModuleEnabled]);

  useEffect(() => {
    void load();
    return () => {
      requestId.current += 1;
    };
  }, [load, userId]);

  // A resolution from an earlier entry visit is never trusted: show "loading" until the fresh one lands.
  const current: PosProviderState = state.status === "ready" && state.key !== key ? { status: "loading" } : state;
  return { ...current, reload: () => void load() };
}
