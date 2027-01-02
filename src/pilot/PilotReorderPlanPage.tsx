import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, Plus, RefreshCcw, Save, Search, Truck } from "lucide-react";
import { useLocation } from "react-router-dom";
import { Badge } from "../components/Badge";
import { Button } from "../components/Button";
import { Card } from "../components/Card";
import { Modal } from "../components/Modal";
import { SectionHeader } from "../components/SectionHeader";
import { sortRows, type SortDirection } from "../components/DataTable";
import {
  completePilotReorderPlan,
  createPilotReorderPlan,
  fetchPilotNegativeStock,
  type PilotNegativeStockPosition,
  fetchPilotReorderPlan,
  fetchPilotReorderPlanDetail,
  fetchPilotReorderPlans,
  preparePilotReorderPlan,
  updatePilotReorderPlan,
  type PilotInventoryResponse,
  type PilotReorderPlan,
  type PilotReorderPlanLine,
  type PilotReorderSuggestion,
} from "./pilotApi";
import { NegativeStockNote, negativeStockByItem } from "./NegativeStockNote";
import { WorkspaceTabs } from "./workspace/WorkspaceTabs";
import { formatConversionFactor, formatMoney, formatNumber, statusTone } from "./workspace/pilotWorkspaceUtils";

type LineDraft = PilotReorderPlanLine;

const WHOLE_PURCHASE_UNITS = new Set(["each", "unit", "pack", "case", "bag", "box", "dozen", "head", "bottle", "can", "carton", "crate", "sleeve", "jar"]);

function purchaseQuantityStep(unit: string) {
  return WHOLE_PURCHASE_UNITS.has(unit.trim().toLowerCase()) ? "1" : "0.01";
}

function provisionalLineCost(line: PilotReorderPlanLine) {
  if (line.estimatedUnitCost == null || !Number.isFinite(Number(line.orderQuantity))) {
    return null;
  }
  return Math.round(Number(line.orderQuantity) * Number(line.estimatedUnitCost) * 100) / 100;
}

function planEstimateLabel(plan: PilotReorderPlan) {
  return plan.estimateStatus === "partial" ? `${formatMoney(plan.includedCost)} known-cost subtotal` : `${formatMoney(plan.includedCost)} estimated total`;
}

function shouldShowConversionLabel(line: PilotReorderPlanLine) {
  const factor = Number(line.conversionFactor);
  return Math.abs(factor - 1) > Number.EPSILON || line.inventoryUnit.trim().toLowerCase() !== line.purchaseUnit.trim().toLowerCase();
}

type RecommendationReviewRow = {
  line: PilotReorderPlanLine;
  suggestion: PilotReorderSuggestion | null;
  safeToApply: boolean;
  reason: string;
  proposedQuantity: number | null;
  proposedCost: number | null;
  savedUnitPrice: number | null;
  currentUnitPrice: number | null;
};

function recommendationReviewRow(line: PilotReorderPlanLine, suggestion: PilotReorderSuggestion | null): RecommendationReviewRow {
  if (!suggestion) {
    return { line, suggestion, safeToApply: false, reason: "No current recommendation — keep this saved line for manager review.", proposedQuantity: null, proposedCost: null, savedUnitPrice: line.estimatedUnitCost, currentUnitPrice: null };
  }
  const proposedQuantity = suggestion.suggestedPurchaseQuantity ?? null;
  const sameUnit = (suggestion.purchaseUnit ?? line.purchaseUnit).trim().toLowerCase() === line.purchaseUnit.trim().toLowerCase();
  const savedConversion = Number(line.conversionFactor);
  const currentConversion = Number(suggestion.conversionFactor);
  const sameConversion = Number.isFinite(savedConversion) && savedConversion > 0 && Number.isFinite(currentConversion) && currentConversion > 0 && Math.abs(currentConversion - savedConversion) < Number.EPSILON;
  const savedUnitPrice = line.estimatedUnitCost == null ? null : Number(line.estimatedUnitCost);
  const currentUnitPrice = suggestion.latestPurchasePrice == null ? null : Number(suggestion.latestPurchasePrice);
  const samePrice = savedUnitPrice != null && Number.isFinite(savedUnitPrice) && savedUnitPrice > 0 && currentUnitPrice != null && Number.isFinite(currentUnitPrice) && currentUnitPrice > 0 && Math.abs(currentUnitPrice - savedUnitPrice) < Number.EPSILON;
  const safeToApply = proposedQuantity != null && Number.isFinite(Number(proposedQuantity)) && Number(proposedQuantity) >= 0 && sameUnit && sameConversion && samePrice;
  const reason = !safeToApply
    ? proposedQuantity == null
      ? "Current purchase quantity is unavailable."
      : !Number.isFinite(Number(proposedQuantity)) || Number(proposedQuantity) < 0
        ? "Current purchase quantity is invalid."
        : currentUnitPrice == null || !Number.isFinite(currentUnitPrice) || currentUnitPrice <= 0
          ? "Current purchase price is unavailable."
          : savedUnitPrice == null || !Number.isFinite(savedUnitPrice) || savedUnitPrice <= 0
            ? "Saved price snapshot is unknown — review the line manually."
            : !samePrice
              ? `Price changed: saved ${formatMoney(savedUnitPrice)}; current ${formatMoney(currentUnitPrice)}. Review manually.`
              : !sameUnit || !sameConversion
                ? "Purchase unit or conversion changed — review the line manually."
                : "Current recommendation values are invalid."
    : "Safe to apply to this draft line.";
  const proposedCost = safeToApply && savedUnitPrice != null ? Math.round(Number(proposedQuantity) * savedUnitPrice * 100) / 100 : null;
  return { line, suggestion, safeToApply, reason, proposedQuantity, proposedCost, savedUnitPrice, currentUnitPrice };
}

function editableDraftSnapshot(plan: PilotReorderPlan | null) {
  if (!plan) return null;
  return JSON.stringify({
    id: plan.id,
    name: plan.name,
    notes: plan.notes,
    lines: plan.lines.map((line) => ({ id: line.id, orderQuantity: line.orderQuantity, excluded: line.excluded, notes: line.notes, supplierNameSnapshot: line.supplierName })),
  });
}

export function PilotReorderPlanPage() {
  const location = useLocation();
  const [currentSuggestions, setCurrentSuggestions] = useState<PilotReorderSuggestion[]>([]);
  const [currentGroups, setCurrentGroups] = useState<PilotInventoryResponse["reorderPlan"]["groupedBySupplier"]>([]);
  const [negativeStock, setNegativeStock] = useState<Map<number, PilotNegativeStockPosition>>(new Map());
  const [inventoryItems, setInventoryItems] = useState<NonNullable<Awaited<ReturnType<typeof fetchPilotReorderPlan>>["inventoryItems"]>>([]);
  const [activeInventoryItemCount, setActiveInventoryItemCount] = useState(0);
  const [recommendationsRefreshedAt, setRecommendationsRefreshedAt] = useState<string | null>(null);
  const [plans, setPlans] = useState<PilotReorderPlan[]>([]);
  const [selectedPlanId, setSelectedPlanId] = useState<number | null>(null);
  const [draft, setDraft] = useState<PilotReorderPlan | null>(null);
  const [savedDraft, setSavedDraft] = useState<PilotReorderPlan | null>(null);
  const [loading, setLoading] = useState(true);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [creating, setCreating] = useState(false);
  const [pendingAction, setPendingAction] = useState<"save" | "prepare" | "complete" | null>(null);
  const [workflowTab, setWorkflowTab] = useState<"live" | "history">("live");
  const [search, setSearch] = useState("");
  const [inventorySearch, setInventorySearch] = useState("");
  const [suggestionSearch, setSuggestionSearch] = useState("");
  const [suggestionSort, setSuggestionSort] = useState<{ key: "item" | "supplier" | "current" | "suggested" | "purchase" | "estimate" | "status"; direction: SortDirection } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmCompletion, setConfirmCompletion] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [historySearch, setHistorySearch] = useState("");
  const [recommendationReview, setRecommendationReview] = useState<RecommendationReviewRow[] | null>(null);
  const [selectedRecommendationIds, setSelectedRecommendationIds] = useState<Set<number>>(new Set());
  const [loadingRecommendations, setLoadingRecommendations] = useState(false);
  const recommendationRequestRef = useRef(0);
  const backgroundRevalidationRef = useRef(0);
  const draftRef = useRef<PilotReorderPlan | null>(null);
  const requestedPlanId = useMemo(() => {
    const value = new URLSearchParams(location.search).get("planId");
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }, [location.search]);

  const draftIsDirty = draft?.status === "Draft" && editableDraftSnapshot(draft) !== editableDraftSnapshot(savedDraft);
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  const adoptDraft = (next: PilotReorderPlan | null) => {
    setDraft(next);
    setSavedDraft(next);
  };

  const load = async (preferredPlanId: number | null = requestedPlanId, options?: { preserveMessage?: boolean; preserveSelection?: boolean; allowDirty?: boolean }) => {
    if (draftIsDirty && !options?.allowDirty) {
      setMessage("Save the draft before refreshing or opening another plan.");
      return;
    }
    setLoading(true);
    setError(null);
    if (!options?.preserveMessage) {
      setMessage(null);
    }
    if (!options?.preserveSelection) {
      setSelectedPlanId(null);
      adoptDraft(null);
    }

    try {
      const [suggestionsResponse, plansResponse, negativeResponse] = await Promise.all([fetchPilotReorderPlan(), fetchPilotReorderPlans(), fetchPilotNegativeStock().catch(() => null)]);
      setNegativeStock(negativeStockByItem(negativeResponse?.items));
      setCurrentSuggestions(suggestionsResponse.suggestions);
      setCurrentGroups(suggestionsResponse.groupedBySupplier);
      setInventoryItems(suggestionsResponse.inventoryItems ?? []);
      setActiveInventoryItemCount(suggestionsResponse.activeInventoryItemCount ?? 0);
      setRecommendationsRefreshedAt(suggestionsResponse.refreshedAt ?? null);
      setPlans(plansResponse.plans);
      const selected = preferredPlanId
        ? plansResponse.plans.find((plan) => plan.id === preferredPlanId) ?? null
        : selectedPlanId !== null
          ? plansResponse.plans.find((plan) => plan.id === selectedPlanId && plan.status !== "Completed") ?? null
          : null;
      if (selected) {
        setSelectedPlanId(selected.id);
        adoptDraft(selected);
      } else {
        setSelectedPlanId(null);
        adoptDraft(null);
      }
      setHasLoaded(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the reorder plan.");
    } finally {
      setLoading(false);
    }
  };

  // Mutations return the authoritative plan, so the UI adopts it immediately and the
  // list/recommendations are revalidated in the background. Any newer mutation or
  // revalidation invalidates an in-flight one, so a slow stale response cannot overwrite
  // fresher state, and the open draft is never touched (unsaved edits are preserved).
  const upsertPlan = (plan: PilotReorderPlan) => {
    setPlans((current) => current.some((entry) => entry.id === plan.id) ? current.map((entry) => entry.id === plan.id ? plan : entry) : [plan, ...current]);
  };

  const revalidateInBackground = async () => {
    const requestId = ++backgroundRevalidationRef.current;
    try {
      const [suggestionsResponse, plansResponse, negativeResponse] = await Promise.all([fetchPilotReorderPlan(), fetchPilotReorderPlans(), fetchPilotNegativeStock().catch(() => null)]);
      if (requestId !== backgroundRevalidationRef.current) return;
      setNegativeStock(negativeStockByItem(negativeResponse?.items));
      setCurrentSuggestions(suggestionsResponse.suggestions);
      setCurrentGroups(suggestionsResponse.groupedBySupplier);
      setInventoryItems(suggestionsResponse.inventoryItems ?? []);
      setActiveInventoryItemCount(suggestionsResponse.activeInventoryItemCount ?? 0);
      setRecommendationsRefreshedAt(suggestionsResponse.refreshedAt ?? null);
      setPlans(plansResponse.plans);
      setHasLoaded(true);
    } catch {
      // The saved result above is already authoritative; the next explicit refresh reconciles.
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedPlanId]);

  const currentUrgentCount = useMemo(() => currentSuggestions.filter((item) => item.stockStatus === "Out of stock" || item.stockStatus === "Reorder now").length, [currentSuggestions]);
  const currentUnknownPriceCount = useMemo(() => currentSuggestions.filter((item) => item.latestPurchasePrice === null || item.estimatedCost === null).length, [currentSuggestions]);

  const draftLinesBySupplier = useMemo(() => {
    const lines = draft?.lines ?? [];
    return lines
      .filter((line) => line.inventoryItemName.toLowerCase().includes(search.toLowerCase()) || line.supplierName.toLowerCase().includes(search.toLowerCase()) || line.category.toLowerCase().includes(search.toLowerCase()))
      .reduce<Record<string, LineDraft[]>>((groups, line) => {
        const supplier = line.supplierName || "Unassigned supplier";
        groups[supplier] = groups[supplier] ? [...groups[supplier], line] : [line];
        return groups;
      }, {});
  }, [draft?.lines, search]);

  const draftPlanCount = plans.filter((plan) => plan.status === "Draft").length;
  const preparedPlanCount = plans.filter((plan) => plan.status === "Prepared").length;
  const completedPlanCount = plans.filter((plan) => plan.status === "Completed").length;
  const livePlans = useMemo(() => plans.filter((plan) => plan.status !== "Completed"), [plans]);
  const historyPlans = useMemo(() => plans.filter((plan) => plan.status === "Completed"), [plans]);
  const visibleHistoryPlans = useMemo(() => {
    const needle = historySearch.trim().toLowerCase();
    return needle ? historyPlans.filter((plan) => `${plan.name} ${plan.status}`.toLowerCase().includes(needle)) : historyPlans;
  }, [historyPlans, historySearch]);
  const visiblePlans = workflowTab === "history" ? historyPlans : livePlans;
  const showCompactEmptyState = workflowTab === "live" && currentSuggestions.length === 0 && draftPlanCount === 0 && preparedPlanCount === 0;
  const initialLoading = loading && !hasLoaded;
  const sortedSuggestions = useMemo(() => {
    const matchingSuggestions = currentSuggestions.filter((suggestion) => `${suggestion.inventoryItemName} ${suggestion.supplier} ${suggestion.category} ${suggestion.stockStatus}`.toLowerCase().includes(suggestionSearch.trim().toLowerCase()));
    if (!suggestionSort) return matchingSuggestions;
    const value = (suggestion: PilotReorderSuggestion) => {
      switch (suggestionSort.key) {
        case "item": return suggestion.inventoryItemName;
        case "supplier": return suggestion.supplier || "Unassigned supplier";
        case "current": return suggestion.currentQuantity;
        case "suggested": return suggestion.suggestedQuantity;
        case "purchase": return suggestion.suggestedPurchaseQuantity;
        case "estimate": return suggestion.estimatedCost;
        case "status": return suggestion.stockStatus;
      }
    };
    return sortRows(matchingSuggestions, value, suggestionSort.direction, suggestionSort.key === "status" ? ["Out of stock", "Reorder now", "Low stock", "In stock"] : undefined);
  }, [currentSuggestions, suggestionSearch, suggestionSort]);

  const cycleSuggestionSort = (key: NonNullable<typeof suggestionSort>["key"]) => {
    setSuggestionSort((current) => current?.key !== key ? { key, direction: "asc" } : current.direction === "asc" ? { key, direction: "desc" } : null);
  };

  const suggestionSortLabel = (key: NonNullable<typeof suggestionSort>["key"]) => suggestionSort?.key === key ? suggestionSort.direction === "asc" ? "ascending" : "descending" : "none";

  const openPlan = async (planId: number) => {
    if (saving || creating || loading || loadingRecommendations) {
      return;
    }
    if (draftIsDirty) {
      setMessage("Save the draft before opening another plan.");
      return;
    }
    setSaving(true);
    setPendingAction(null);
    setMessage(null);
    setError(null);
    try {
      const plan = await fetchPilotReorderPlanDetail(planId);
      setSelectedPlanId(plan.id);
      adoptDraft(plan);
      setMessage(plan.status === "Draft" ? "Draft reorder plan opened." : "Read-only reorder snapshot opened.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not open the reorder plan.");
    } finally {
      setSaving(false);
    }
  };

  const createDraft = async () => {
    if (creating || saving || loading) {
      return;
    }
    if (draftIsDirty) {
      setMessage("Save the draft before starting or reopening another plan.");
      return;
    }
    setCreating(true);
    setPendingAction(null);
    setMessage(null);
    setError(null);
    try {
      backgroundRevalidationRef.current += 1;
      const plan = await createPilotReorderPlan();
      upsertPlan(plan);
      setSelectedPlanId(plan.id);
      adoptDraft(plan);
      setMessage(plan.lineCount ? "Draft reorder plan opened." : "Draft reorder plan created.");
      void revalidateInBackground();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start a reorder plan.");
    } finally {
      setCreating(false);
    }
  };

  const closeEditor = () => {
    setConfirmDiscard(false);
    setConfirmCompletion(false);
    setSelectedPlanId(null);
    adoptDraft(null);
    setSearch("");
    setInventorySearch("");
  };

  // One plan dialog at a time. Closing with unsaved edits asks first; a save in flight cannot be dismissed.
  const requestCloseEditor = () => {
    if (saving || creating) return;
    if (draftIsDirty) {
      setConfirmDiscard(true);
      return;
    }
    closeEditor();
  };

  const addItemsToDraft = async (items: Array<{ id: number; suggestedQuantity?: number; suggestedPurchaseQuantity?: number | null }>) => {
    if ((creating || saving || loading) || !items.length) return;
    setCreating(!draft || draft.status !== "Draft");
    setPendingAction(null);
    setMessage(null);
    setError(null);
    backgroundRevalidationRef.current += 1;
    try {
      const workingDraft = draft && draft.status === "Draft" ? draft : await createPilotReorderPlan();
      setSelectedPlanId(workingDraft.id);
      adoptDraft(workingDraft);
      setPlans((current) => current.some((plan) => plan.id === workingDraft.id) ? current.map((plan) => plan.id === workingDraft.id ? workingDraft : plan) : [workingDraft, ...current]);
      const additions = items.filter((item) => !workingDraft.lines.some((line) => line.inventoryItemId === item.id));
      if (!additions.length) {
        setMessage("Those items are already in the working order plan.");
        return;
      }
      setCreating(false);
      setSaving(true);
      const saved = await updatePilotReorderPlan(workingDraft.id, {
        lines: [
          ...workingDraft.lines.map((line) => ({ id: line.id, orderQuantity: line.orderQuantity, excluded: line.excluded, notes: line.notes })),
          ...additions.map((item) => ({ inventoryItemId: item.id, ...(item.suggestedPurchaseQuantity != null ? { orderQuantity: item.suggestedPurchaseQuantity } : item.suggestedQuantity != null ? { orderQuantity: item.suggestedQuantity } : {}) })),
        ],
      });
      adoptDraft(saved);
      setPlans((current) => current.map((plan) => plan.id === saved.id ? saved : plan));
      setMessage(`${items.length === 1 ? "Item" : "Items"} added to the working order plan.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add items to the reorder plan.");
    } finally {
      setCreating(false);
      setSaving(false);
    }
  };

  const addRecommendations = () => void addItemsToDraft(currentSuggestions.map((suggestion) => ({ id: suggestion.inventoryItemId, suggestedQuantity: suggestion.suggestedQuantity, suggestedPurchaseQuantity: suggestion.suggestedPurchaseQuantity })));

  const updateLine = (lineId: number, updater: (line: LineDraft) => LineDraft) => {
    setDraft((current) =>
      current
        ? {
            ...current,
            lines: current.lines.map((line) => (line.id === lineId ? updater(line) : line)),
          }
        : current,
    );
  };

  const saveDraft = async () => {
    if (!draft) {
      return;
    }
    setSaving(true);
    setPendingAction("save");
    setMessage(null);
    setError(null);
    backgroundRevalidationRef.current += 1;
    try {
      const saved = await updatePilotReorderPlan(draft.id, {
        name: draft.name,
        notes: draft.notes,
        lines: draft.lines.map((line) => ({
          id: line.id,
          orderQuantity: line.orderQuantity,
          excluded: line.excluded,
          notes: line.notes,
          supplierNameSnapshot: line.supplierName,
        })),
      });
      upsertPlan(saved);
      setSelectedPlanId(saved.id);
      adoptDraft(saved);
      setMessage(`Saved draft ${saved.name}. It remains editable until you prepare it.`);
      void revalidateInBackground();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the reorder plan.");
    } finally {
      setSaving(false);
      setPendingAction(null);
    }
  };

  const prepareDraft = async () => {
    if (!draft) {
      return;
    }
    setSaving(true);
    setPendingAction("prepare");
    setMessage(null);
    setError(null);
    backgroundRevalidationRef.current += 1;
    try {
      const saved = await updatePilotReorderPlan(draft.id, {
        name: draft.name,
        notes: draft.notes,
        lines: draft.lines.map((line) => ({
          id: line.id,
          orderQuantity: line.orderQuantity,
          excluded: line.excluded,
          notes: line.notes,
        })),
      });
      const prepared = await preparePilotReorderPlan(saved.id);
      upsertPlan(prepared);
      setSelectedPlanId(prepared.id);
      adoptDraft(prepared);
      setMessage(`Prepared reorder plan ${prepared.name}. It is now review-only until completed.`);
      void revalidateInBackground();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not prepare the reorder plan.");
    } finally {
      setSaving(false);
      setPendingAction(null);
    }
  };

  const completeDraft = async () => {
    if (!draft || draft.status !== "Prepared") {
      return;
    }
    setSaving(true);
    setPendingAction("complete");
    setMessage(null);
    setError(null);
    backgroundRevalidationRef.current += 1;
    try {
      const completed = await completePilotReorderPlan(draft.id);
      upsertPlan(completed);
      setSelectedPlanId(null);
      adoptDraft(null);
      setMessage(`Completed reorder plan ${completed.name}. It is now locked in history.`);
      setConfirmCompletion(false);
      void revalidateInBackground();
    } catch (err) {
      setConfirmCompletion(false);
      setError(err instanceof Error ? err.message : "Could not complete the reorder plan.");
    } finally {
      setSaving(false);
      setPendingAction(null);
    }
  };

  const reviewRecommendationChanges = async () => {
    if (!draft || draft.status !== "Draft") return;
    if (draftIsDirty) {
      setMessage("Save the draft before reviewing current recommendations.");
      return;
    }
    const requestId = ++recommendationRequestRef.current;
    const planId = draft.id;
    const savedDraftSnapshot = editableDraftSnapshot(draft);
    setLoadingRecommendations(true);
    setMessage(null);
    setError(null);
    try {
      const [response, negativeResponse] = await Promise.all([fetchPilotReorderPlan(), fetchPilotNegativeStock().catch(() => null)]);
      const latestDraft = draftRef.current;
      if (requestId !== recommendationRequestRef.current || !latestDraft || latestDraft.id !== planId || latestDraft.status !== "Draft" || editableDraftSnapshot(latestDraft) !== savedDraftSnapshot) {
        setMessage("The draft changed while recommendations were loading. Review again to compare safely.");
        return;
      }
      setCurrentSuggestions(response.suggestions);
      setCurrentGroups(response.groupedBySupplier);
      setNegativeStock(negativeStockByItem(negativeResponse?.items));
      setRecommendationsRefreshedAt(response.refreshedAt ?? null);
      const suggestionByItem = new Map(response.suggestions.map((suggestion) => [suggestion.inventoryItemId, suggestion]));
      const rows = latestDraft.lines.map((line) => recommendationReviewRow(line, suggestionByItem.get(line.inventoryItemId) ?? null));
      const changedRows = rows.filter((row) => !row.suggestion || row.proposedQuantity !== row.line.orderQuantity || row.proposedCost !== provisionalLineCost(row.line) || !row.safeToApply);
      setRecommendationReview(changedRows);
      setSelectedRecommendationIds(new Set());
      if (!changedRows.length) setMessage("The saved draft already matches current recommendations.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not review current recommendations.");
    } finally {
      if (requestId === recommendationRequestRef.current) setLoadingRecommendations(false);
    }
  };

  const applyRecommendationChanges = () => {
    if (!draft || draft.status !== "Draft" || !recommendationReview) return;
    setDraft((current) => current ? {
      ...current,
      lines: current.lines.map((line) => {
        const row = recommendationReview.find((candidate) => candidate.line.id === line.id);
        if (!row || !selectedRecommendationIds.has(line.id) || !row.safeToApply || row.proposedQuantity == null) return line;
        return { ...line, orderQuantity: row.proposedQuantity };
      }),
    } : current);
    setRecommendationReview(null);
    setSelectedRecommendationIds(new Set());
    setMessage("Selected recommendation changes applied locally. Save draft to persist them.");
  };

  const draftIncludedCost = draft?.lines.reduce((sum, line) => {
    if (line.excluded) {
      return sum;
    }
    return sum + Number(provisionalLineCost(line) || 0);
  }, 0) ?? 0;
  const draftExcludedCount = draft?.lines.filter((line) => line.excluded).length ?? 0;
  const unknownPriceCount = draft?.lines.filter((line) => !line.excluded && line.estimatedUnitCost === null).length ?? 0;
  const availableItems = inventoryItems.filter((item) => !draft?.lines.some((line) => line.inventoryItemId === item.id) && `${item.name} ${item.category} ${item.preferredSupplierName} ${item.stockUnit}`.toLowerCase().includes(inventorySearch.toLowerCase()));

  return (
    <div className="workspace-page pilot-reorder-page">
      <Card className="surface-panel workspace-card reorder-header">
        <div className="reorder-title flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="max-w-3xl">
            <p className="reorder-eyebrow text-xs font-bold uppercase tracking-[0.24em] text-brand-700">Reorder</p>
            <h1 className="mt-2 text-2xl font-bold tracking-tight text-ink sm:text-3xl">What to buy</h1>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button icon={<Plus className="h-4 w-4" />} type="button" onClick={() => void createDraft()} disabled={creating || saving || loading}>
              {creating ? "Starting..." : "Start / reopen draft"}
            </Button>
            <Button
              variant="secondary"
              icon={<RefreshCcw className="h-4 w-4" />}
              type="button"
              onClick={() => void load(draft?.status === "Draft" ? selectedPlanId : null)}
              disabled={loading || saving || creating}
            >
              Refresh
            </Button>
          </div>
        </div>

        {loading ? <div className="mt-5 rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-muted">{initialLoading ? "Loading reorder plans…" : "Refreshing reorder plans…"}</div> : null}
        {error && !draft ? <div role="alert" className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"><span>{error}</span><Button variant="secondary" type="button" onClick={() => void load()} disabled={loading}>Retry</Button></div> : null}
        {message && !draft ? <div aria-live="polite" className="mt-5 rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">{message}</div> : null}

        <div className="reorder-metrics mt-3 flex flex-wrap items-center gap-2 border-t border-line pt-3">
          {[
            { label: "Needs reorder", value: hasLoaded ? formatNumber(currentSuggestions.length) : "—", helper: hasLoaded ? `${formatNumber(currentUrgentCount)} urgent (at/below minimum) + ${formatNumber(currentSuggestions.length - currentUrgentCount)} running low (below PAR)` : "Loading" },
            { label: "Cost unavailable", value: hasLoaded ? formatNumber(currentUnknownPriceCount) : "—", helper: "estimate unavailable" },
            { label: "Draft plans", value: hasLoaded ? formatNumber(draftPlanCount) : "—", helper: hasLoaded ? `${formatNumber(preparedPlanCount)} prepared` : "Loading" },
            { label: "Completed plans", value: hasLoaded ? formatNumber(completedPlanCount) : "—", helper: "history preserved" },
          ].map((metric) => (
            <div key={metric.label} className={`flex items-center gap-2 rounded-full border px-3 py-1.5 ${metric.label === "Current suggestions" || metric.label === "Draft plans" ? "border-brand-200 bg-brand-50/50" : "border-line bg-white"}`}>
              <span className="text-[11px] font-bold uppercase tracking-wide text-muted">{metric.label}</span>
              <span className="text-sm font-bold text-ink">{metric.value}</span>
              <span className="text-xs text-muted">{metric.helper}</span>
            </div>
          ))}
        </div>
        <div className="reorder-tabs mt-6">
          <WorkspaceTabs
            tabs={[
              { id: "live", label: "Live planning", badge: livePlans.length },
              { id: "history", label: "History", badge: historyPlans.length },
            ]}
            value={workflowTab}
            onChange={(value) => setWorkflowTab(value as "live" | "history")}
          />
        </div>
      </Card>

      <div className="reorder-body flex flex-col gap-4">
      {workflowTab === "history" ? (
        <Card className="workspace-card reorder-history">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <SectionHeader title="Completed plans" description="Each completed plan appears once. Open one to review its saved snapshot." />
            <label className="flex min-w-[14rem] items-center gap-2 rounded-2xl border border-line bg-white px-3 py-2">
              <Search className="h-4 w-4 text-muted" aria-hidden="true" />
              <input aria-label="Search completed plans" className="w-full bg-transparent text-sm outline-none" placeholder="Search completed plans" value={historySearch} onChange={(event) => setHistorySearch(event.target.value)} />
            </label>
          </div>
          <div className="mt-3 max-h-[28rem] overflow-auto rounded-2xl border border-line" data-testid="reorder-history-list">
            <table className="w-full min-w-[40rem] text-left text-sm">
              <thead className="sticky top-0 bg-slate-50 text-[11px] uppercase tracking-wide text-muted">
                <tr>
                  <th scope="col" className="px-3 py-2">Plan</th>
                  <th scope="col" className="px-3 py-2">Status</th>
                  <th scope="col" className="px-3 py-2">Lines / suppliers</th>
                  <th scope="col" className="px-3 py-2">Estimate</th>
                  <th scope="col" className="px-3 py-2">Excluded</th>
                  <th scope="col" className="px-3 py-2"><span className="sr-only">Action</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {visibleHistoryPlans.map((plan) => (
                  <tr key={plan.id}>
                    <th scope="row" className="px-3 py-2 font-semibold text-ink">{plan.name}</th>
                    <td className="px-3 py-2"><Badge tone={statusTone(plan.status)}>{plan.status}</Badge></td>
                    <td className="px-3 py-2 text-muted">{plan.lineCount} lines · {plan.supplierCount} suppliers</td>
                    <td className="px-3 py-2 text-muted">{planEstimateLabel(plan)}</td>
                    <td className="px-3 py-2 text-muted">{plan.excludedCount} excluded</td>
                    <td className="px-3 py-2 text-right"><Button variant="secondary" type="button" disabled={creating || saving || loading} onClick={() => void openPlan(plan.id)} aria-label={`Open ${plan.name}`}>Open</Button></td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!loading && hasLoaded && !historyPlans.length ? <p className="px-4 py-8 text-sm text-muted">No completed plans yet.</p> : null}
            {!loading && hasLoaded && historyPlans.length > 0 && !visibleHistoryPlans.length ? <p className="px-4 py-8 text-sm text-muted">No completed plans match this search.</p> : null}
          </div>
        </Card>
      ) : !hasLoaded || loading ? (
        <Card className="workspace-card text-sm text-muted">{initialLoading ? "Loading reorder recommendations…" : "Refreshing reorder recommendations…"}</Card>
      ) : showCompactEmptyState ? (
        <div className="space-y-4">
          <Card className="workspace-card border-brand-200 bg-brand-50/30">
            <SectionHeader title="No items currently need reorder." />
            <div className="mt-4 rounded-2xl border border-brand-100 bg-white px-4 py-3 text-sm leading-6 text-slate-700">
              Checked <span className="font-bold text-ink">{formatNumber(activeInventoryItemCount)} active inventory item{activeInventoryItemCount === 1 ? "" : "s"}</span>. No current reorder pressure was found.
              {recommendationsRefreshedAt ? <span className="block text-xs text-muted">Recommendations refreshed {new Date(recommendationsRefreshedAt).toLocaleString()}</span> : null}
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-3">
              {completedPlanCount > 0 ? <Badge tone="neutral">{completedPlanCount} completed plan{completedPlanCount === 1 ? "" : "s"} available in History</Badge> : null}
              <Button variant="secondary" icon={<Plus className="h-4 w-4" />} type="button" onClick={() => void createDraft()} disabled={creating || saving || loading}>
                Start manual draft
              </Button>
              <Button variant="secondary" type="button" onClick={() => setWorkflowTab("history")}>
                View history
              </Button>
            </div>
          </Card>

        </div>
      ) : (
        <div className="reorder-live grid grid-cols-1 gap-6 xl:grid-cols-[1.18fr_0.82fr]">
          <Card className="reorder-needs p-6">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <SectionHeader title="Needs reorder" />
              <label className="w-full max-w-xs">
                <span className="sr-only">Search reorder recommendations</span>
                <input aria-label="Search reorder recommendations" className="input w-full" placeholder="Search items or suppliers" value={suggestionSearch} onChange={(event) => setSuggestionSearch(event.target.value)} />
              </label>
            </div>
            <div className="reorder-suggestions workspace-table-wrap max-h-[26rem] overflow-y-auto">
              <table className="w-full min-w-[760px] text-left text-sm">
                <thead className="sticky top-0 bg-slate-50 text-[11px] uppercase tracking-wide text-muted">
                  <tr>
                    {([["item", "Item"], ["supplier", "Supplier"], ["current", "On hand / PAR"], ["suggested", "Suggested"], ["purchase", "Order qty"], ["estimate", "Estimate"], ["status", "Status"]] as const).map(([key, label]) => (
                      <th key={key} className="px-3 py-2" aria-sort={suggestionSortLabel(key)}>
                        <button type="button" className="font-semibold hover:text-ink" onClick={() => cycleSuggestionSort(key)}>{label}</button>
                      </th>
                    ))}
                    <th className="px-3 py-2">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {sortedSuggestions.map((suggestion) => {
                    const isInDraft = draft?.status === "Draft" && draft.lines.some((line) => line.inventoryItemId === suggestion.inventoryItemId);
                    return (
                      <tr key={suggestion.id} className="bg-white">
                        <td className="px-3 py-3"><p className="font-semibold text-ink">{suggestion.inventoryItemName}</p>{negativeStock.get(suggestion.inventoryItemId) ? <div className="max-w-[16rem]"><NegativeStockNote position={negativeStock.get(suggestion.inventoryItemId)!} /></div> : null}</td>
                        <td className="px-3 py-3 text-muted">{suggestion.supplier || "Unassigned supplier"}</td>
                        <td className="px-3 py-3 text-ink">{formatNumber(suggestion.currentQuantity)} / {formatNumber(suggestion.parLevel)} {suggestion.unit}</td>
                        <td className="px-3 py-3 font-semibold text-ink">{formatNumber(suggestion.suggestedQuantity)} {suggestion.unit}</td>
                        <td className="px-3 py-3 text-ink">{suggestion.suggestedPurchaseQuantity == null ? "—" : `${formatNumber(suggestion.suggestedPurchaseQuantity)} ${suggestion.purchaseUnit}`}</td>
                        <td className="px-3 py-3 text-ink">{suggestion.estimatedCost === null ? "Unknown" : formatMoney(suggestion.estimatedCost)}</td>
                        <td className="px-3 py-3"><Badge tone={statusTone(suggestion.stockStatus)}>{suggestion.stockStatus}</Badge></td>
                        <td className="px-3 py-3"><Button className="whitespace-nowrap" variant="secondary" type="button" disabled={creating || saving || loading} onClick={() => isInDraft ? setMessage(`${suggestion.inventoryItemName} is already in the working order plan.`) : void addItemsToDraft([{ id: suggestion.inventoryItemId, suggestedQuantity: suggestion.suggestedQuantity, suggestedPurchaseQuantity: suggestion.suggestedPurchaseQuantity }])}>{isInDraft ? "In draft" : "Add to draft"}</Button></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {!currentSuggestions.length ? <p className="rounded-2xl border border-dashed border-line px-4 py-8 text-sm text-muted">Reorder suggestions appear once items drop below PAR or minimum.</p> : !sortedSuggestions.length ? <p className="rounded-2xl border border-dashed border-line px-4 py-8 text-sm text-muted">No reorder recommendations match this search.</p> : null}
            </div>

            <div className="reorder-groups mt-6">
              <SectionHeader title="By supplier" description="All current recommendations" />
              <div className="max-h-[34rem] space-y-3 overflow-y-auto pr-1">
                {currentGroups.map((group) => (
                  <div key={group.supplier} className="rounded-2xl border border-line bg-slate-50 p-4">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <p className="font-semibold text-ink">{group.supplier}</p>
                        <p className="text-sm text-muted">{group.itemCount} items</p>
                      </div>
                      <Badge tone="orange">{formatMoney(group.estimatedOrderTotal)}</Badge>
                    </div>
                    <div className="mt-3 max-h-52 space-y-2 overflow-y-auto pr-1">
                      {group.lines.map((line) => (
                        <div key={line.id} className="flex items-center justify-between rounded-xl border border-line bg-white px-3 py-2 text-sm">
                          <span className="truncate text-ink">{line.inventoryItemName}</span>
                          <span className="text-muted">{formatNumber(line.suggestedPurchaseQuantity ?? line.adjustedQuantity)} {line.purchaseUnit || line.unit}</span>
                        </div>
                      ))}
                    </div>
                    {group.estimateStatus === "partial" ? <p className="mt-2 text-xs text-muted">Partial estimate — some prices are unknown.</p> : null}
                  </div>
                ))}
                {!currentGroups.length ? <p className="rounded-2xl border border-dashed border-line px-4 py-8 text-sm text-muted">Supplier groups appear once items need ordering.</p> : null}
              </div>
            </div>
          </Card>

          <Card className="workspace-card reorder-plans">
            <SectionHeader title="Saved plans" />
            <div className="max-h-[34rem] space-y-2 overflow-y-auto pr-1">
              {visiblePlans.map((plan) => (
                <button
                  key={plan.id}
                  type="button"
                  disabled={creating || saving || loading}
                  onClick={() => void openPlan(plan.id)}
                  className={`w-full rounded-2xl border px-4 py-4 text-left transition hover:-translate-y-0.5 hover:shadow-soft disabled:cursor-not-allowed disabled:opacity-70 ${
                    selectedPlanId === plan.id
                      ? "border-brand-200 bg-brand-50"
                      : plan.status === "Draft"
                        ? "border-brand-100 bg-brand-50/50"
                        : plan.status === "Prepared"
                          ? "border-amber-200 bg-amber-50/70"
                          : "border-line bg-slate-50"
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="font-semibold text-ink">{plan.name}</p>
                      <p className="text-sm text-muted">{plan.lineCount} lines • {plan.supplierCount} suppliers</p>
                    </div>
                    <Badge tone={statusTone(plan.status)}>{plan.status}</Badge>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2 text-xs">
                    <Badge tone={plan.estimateStatus === "partial" ? "warning" : "neutral"}>{planEstimateLabel(plan)}</Badge>
                    <Badge tone={plan.excludedCount > 0 ? "warning" : "neutral"}>{plan.excludedCount} excluded</Badge>
                  </div>
                  <p className="mt-2 text-xs text-muted">
                    {plan.status === "Draft"
                      ? "Editable draft"
                      : plan.status === "Prepared"
                        ? "Prepared snapshot"
                        : "Completed history"}
                  </p>
                </button>
              ))}
              {!loading && hasLoaded && !visiblePlans.length ? <p className="rounded-2xl border border-dashed border-line px-4 py-8 text-sm text-muted">No draft plans yet. Start a draft when you are ready.</p> : null}
            </div>
          </Card>
        </div>
      )}

      {draft ? (
        <Modal title={savedDraft?.name || "Reorder plan"} size="large" onClose={requestCloseEditor}>
          <>
            {error ? <div role="alert" className="mb-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">{error}</div> : null}
            {message ? <div aria-live="polite" className="mb-3 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">{message}</div> : null}
            <div className={`mb-4 rounded-xl border px-3 py-2 ${draft.status === "Draft" ? "border-brand-100 bg-brand-50" : draft.status === "Prepared" ? "border-amber-200 bg-amber-50" : "border-emerald-200 bg-emerald-50"}`}>
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={statusTone(draft.status)}>{draft.status}</Badge>
                <Badge tone="neutral">{draft.status === "Draft" ? "Editable draft" : draft.status === "Prepared" ? "Review-only snapshot" : "Locked history"}</Badge>
              </div>
              <div className="mt-2 flex w-fit flex-wrap gap-1">
                {[
                  { label: "Draft", active: draft.status === "Draft" },
                  { label: "Prepared", active: draft.status === "Prepared" },
                  { label: "Completed", active: draft.status === "Completed" },
                ].map((step) => (
                  <div
                    key={step.label}
                    className={`rounded-full border px-3 py-1 text-xs font-semibold uppercase tracking-wide ${
                      step.active ? "border-ink bg-ink text-white" : "border-line bg-white text-muted"
                    }`}
                  >
                    {step.label}
                  </div>
                ))}
              </div>
              <p className="mt-2 text-sm leading-6 text-muted">
                {draft.status === "Draft"
                  ? "Keep shaping quantities, then mark it prepared when you are ready."
                  : draft.status === "Prepared"
                    ? "Prepared plans are frozen for review. Complete them from this snapshot when the order is final."
                    : "This completed plan is locked for history and cannot be edited."}
              </p>
            </div>
            <div className="grid gap-4 md:grid-cols-2">
              <label className="block">
                <span className="text-sm font-semibold text-ink">Plan name</span>
                <input className={`input mt-1 ${draft.status !== "Draft" ? "cursor-not-allowed border-slate-200 bg-slate-100 text-slate-500" : ""}`} value={draft.name} onChange={(event) => { const { value } = event.target; setDraft((current) => (current ? { ...current, name: value } : current)); }} disabled={draft.status !== "Draft"} />
              </label>
              <label className="block">
                <span className="text-sm font-semibold text-ink">Plan notes</span>
                <textarea className={`input mt-1 min-h-10 ${draft.status !== "Draft" ? "cursor-not-allowed border-slate-200 bg-slate-100 text-slate-500" : ""}`} rows={1} placeholder="Optional plan note" value={draft.notes} onChange={(event) => { const { value } = event.target; setDraft((current) => (current ? { ...current, notes: value } : current)); }} disabled={draft.status !== "Draft"} />
              </label>
            </div>

            {draft.status === "Draft" ? (
              <div className="mt-4 flex flex-wrap gap-2">
                {currentSuggestions.some((suggestion) => !draft.lines.some((line) => line.inventoryItemId === suggestion.inventoryItemId)) ? (
                  <Button variant="secondary" type="button" onClick={addRecommendations} disabled={saving || loading}>Add current recommendations</Button>
                ) : null}
                <Button variant="secondary" type="button" onClick={() => void reviewRecommendationChanges()} disabled={saving || loading || loadingRecommendations}>
                  {loadingRecommendations ? "Reviewing recommendations…" : "Review recommendation changes"}
                </Button>
              </div>
            ) : null}

            {draft.status === "Draft" ? (
              <div className="mt-5 rounded-2xl border border-brand-100 bg-brand-50/50 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="font-semibold text-ink">Add inventory item</p>
                    <p className="mt-1 text-sm text-muted">Choose any active item, even when Flowtally has no current recommendation.</p>
                  </div>
                  <Badge tone="neutral">{availableItems.length} available</Badge>
                </div>
                <div className="mt-3 flex items-center gap-2 rounded-2xl border border-line bg-white px-4 py-3">
                  <Search className="h-4 w-4 text-muted" />
                  <input aria-label="Search inventory to add" className="w-full bg-transparent text-sm outline-none" placeholder="Search inventory to add" value={inventorySearch} onChange={(event) => setInventorySearch(event.target.value)} />
                </div>
              <div className="mt-3 max-h-96 space-y-2 overflow-y-auto pr-1">
                  {availableItems.map((item) => {
                    const suggestion = currentSuggestions.find((candidate) => candidate.inventoryItemId === item.id);
                    return <div key={item.id} className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-white px-3 py-3">
                      <div><p className="font-semibold text-ink">{item.name}</p><p className="text-xs text-muted">{formatNumber(item.currentOnHand)} {item.stockUnit} on hand · PAR {formatNumber(item.parLevel)} · {item.preferredSupplierName || "No supplier"}</p></div>
                      <Button variant="secondary" type="button" onClick={() => void addItemsToDraft([{ id: item.id, suggestedQuantity: suggestion?.suggestedQuantity, suggestedPurchaseQuantity: suggestion?.suggestedPurchaseQuantity }])} disabled={saving}>Add</Button>
                    </div>;
                  })}
                  {!availableItems.length ? (
                    inventorySearch.trim()
                      ? <p className="text-sm text-muted">No inventory items match your search.</p>
                      : inventoryItems.length > 0 && draft.lines.length >= inventoryItems.length
                        ? <p className="text-sm text-muted">All active inventory items are already in this draft.</p>
                        : <p className="text-sm text-muted">No active inventory items match this search.</p>
                  ) : null}
                </div>
              </div>
            ) : null}

            <div className="mt-5">
              <div className="rounded-2xl border border-line bg-slate-50 px-4 py-3">
                <div className="flex items-center gap-2">
                  <Search className="h-4 w-4 text-muted" />
                  <input aria-label="Search items in this plan" className="w-full bg-transparent text-sm outline-none" placeholder="Search items in this plan" value={search} onChange={(event) => setSearch(event.target.value)} />
                </div>
              </div>
            </div>

            <div className="mt-5 space-y-4">
              {Object.entries(draftLinesBySupplier).map(([supplierName, lines]) => (
                <div key={supplierName} className="rounded-2xl border border-line bg-slate-50 p-4">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="font-semibold text-ink">{supplierName}</p>
                      <p className="text-sm text-muted">{lines.length} items</p>
                    </div>
                    <Badge tone="neutral">{lines.some((line) => !line.excluded && line.estimatedUnitCost === null) ? "Some included prices unknown" : "Prices estimated"}</Badge>
                  </div>

                  <div className="mt-3 space-y-3">
                    {lines.map((line) => (
                      <div key={line.id} className={`rounded-2xl border p-4 ${line.excluded ? "border-dashed border-line bg-white" : "border-line bg-white"}`}>
                        <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                          <div>
                            <p className="font-semibold text-ink">{line.inventoryItemName}</p>
                            <p className="text-sm text-muted">{line.category} • {line.currentOnHand} {line.inventoryUnit} on hand • minimum {line.minimumQuantity} / PAR {line.parLevel}</p>
                          </div>
                          <div className="flex flex-wrap gap-2">
                            <Badge tone={line.excluded ? "neutral" : "success"}>{line.excluded ? "Excluded" : "Included"}</Badge>
                            <Badge tone={line.estimatedUnitCost === null ? "warning" : "neutral"}>
                              {line.estimatedUnitCost === null ? "Unknown price" : `${formatMoney(line.estimatedUnitCost)} per ${line.purchaseUnit}`}
                            </Badge>
                          </div>
                        </div>

                        <div className="mt-4 grid gap-3 md:grid-cols-4">
                          <label className="block">
                            <span className="text-xs font-bold uppercase tracking-wide text-muted">Order qty ({line.purchaseUnit})</span>
                            <input className={`input mt-1 w-24 ${draft.status !== "Draft" ? "cursor-not-allowed border-slate-200 bg-slate-100 text-slate-500" : ""}`} min="0" step={purchaseQuantityStep(line.purchaseUnit)} type="number" value={line.orderQuantity} onChange={(event) => { const orderQuantity = Number(event.target.value); updateLine(line.id, (current) => ({ ...current, orderQuantity })); }} disabled={draft.status !== "Draft"} />
                          </label>
                          <label className="block">
                            <span className="text-xs font-bold uppercase tracking-wide text-muted">Exclude</span>
                            <div className={`mt-1 flex h-10 items-center rounded-xl border px-3 ${draft.status !== "Draft" ? "cursor-not-allowed border-slate-200 bg-slate-100 text-slate-500" : "border-line bg-slate-50"}`}>
                              <input checked={line.excluded} disabled={draft.status !== "Draft"} type="checkbox" onChange={(event) => { const { checked: excluded } = event.target; updateLine(line.id, (current) => ({ ...current, excluded })); }} />
                              <span className="ml-2 text-sm text-muted">Do not include in this order</span>
                            </div>
                          </label>
                          <label className="block md:col-span-2">
                            <span className="text-xs font-bold uppercase tracking-wide text-muted">Line notes</span>
                            <input className={`input mt-1 ${draft.status !== "Draft" ? "cursor-not-allowed border-slate-200 bg-slate-100 text-slate-500" : ""}`} value={line.notes} onChange={(event) => { const { value } = event.target; updateLine(line.id, (current) => ({ ...current, notes: value })); }} disabled={draft.status !== "Draft"} />
                          </label>
                        </div>

                        <div className="mt-3 flex flex-wrap gap-2 text-xs">
                          <Badge tone="neutral">Suggested {formatNumber(line.suggestedQuantity)} {line.inventoryUnit}</Badge>
                          {shouldShowConversionLabel(line) ? <Badge tone="neutral">{formatConversionFactor(line.conversionFactor)} {line.inventoryUnit} per {line.purchaseUnit}</Badge> : null}
                          <Badge tone={provisionalLineCost(line) === null ? "warning" : "success"}>
                            {provisionalLineCost(line) === null ? "Estimate unavailable" : `${formatMoney(provisionalLineCost(line) ?? 0)} estimated`}
                          </Badge>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
              {!Object.keys(draftLinesBySupplier).length ? <p className="rounded-2xl border border-dashed border-line px-4 py-8 text-sm text-muted">{draft.lines.length ? "No lines match this search. Clear the plan search to show the full draft." : "This draft has no items yet. Use Add inventory item or Add current recommendations above."}</p> : null}
            </div>
            <div className="sticky -bottom-3 z-10 -mx-3 mt-5 border-t border-line bg-white px-3 py-3 shadow-[0_-6px_12px_-8px_rgba(15,23,42,0.18)] sm:-bottom-4 sm:-mx-4 sm:px-4" data-testid="reorder-plan-footer">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap gap-2 text-xs" aria-label="Plan summary">
                  <Badge tone="neutral">{draft.lines.length} lines</Badge>
                  <Badge tone="neutral">{draft.supplierCount} suppliers</Badge>
                  <Badge tone={draftExcludedCount > 0 ? "warning" : "neutral"}>{draftExcludedCount} excluded</Badge>
                  <Badge tone={unknownPriceCount > 0 ? "warning" : "success"}>{unknownPriceCount} unknown included prices</Badge>
                  <Badge tone="orange">{formatMoney(draftIncludedCost)} {draft.estimateStatus === "partial" ? "known-cost subtotal" : "estimated cost"}</Badge>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {draftIsDirty ? <span role="status" className="text-sm font-semibold text-amber-800">Unsaved changes</span> : null}
                  {draft.status === "Draft" ? (
                    <>
                      <Button disabled={creating || saving || loading || loadingRecommendations} variant="secondary" icon={<Save className="h-4 w-4" />} type="button" onClick={() => void saveDraft()}>
                        {saving && pendingAction === "save" ? "Saving draft..." : "Save draft"}
                      </Button>
                      <Button disabled={creating || saving || loading || loadingRecommendations} variant="primary" icon={<Truck className="h-4 w-4" />} type="button" onClick={() => void prepareDraft()}>
                        {saving && pendingAction === "prepare" ? "Preparing..." : "Mark prepared"}
                      </Button>
                    </>
                  ) : null}
                  {draft.status === "Prepared" ? (
                    <Button disabled={creating || saving || loading} icon={<CheckCircle2 className="h-4 w-4" />} variant="primary" type="button" onClick={() => setConfirmCompletion(true)}>
                      {saving && pendingAction === "complete" ? "Completing..." : "Complete plan"}
                    </Button>
                  ) : null}
                  <Button variant="ghost" type="button" onClick={requestCloseEditor} disabled={saving}>Close</Button>
                </div>
              </div>
            </div>
          </>
        </Modal>
      ) : null}
      {recommendationReview ? (
        <Modal title="Review recommendation changes" size="large" onClose={() => setRecommendationReview(null)}>
          <p className="text-sm text-muted">Compare the saved draft with the latest stock recommendation. Nothing is saved until you apply selections and choose Save draft.</p>
          <div className="mt-4 space-y-3">
            {recommendationReview.map((row) => {
              const suggestion = row.suggestion;
              const checked = selectedRecommendationIds.has(row.line.id);
              return (
                <div key={row.line.id} className="rounded-2xl border border-line bg-slate-50 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <p className="font-semibold text-ink">{row.line.inventoryItemName}</p>
                      <p className="mt-1 text-sm text-muted">Saved draft: {formatNumber(row.line.orderQuantity)} {row.line.purchaseUnit} · {provisionalLineCost(row.line) == null ? "Unknown" : formatMoney(provisionalLineCost(row.line))}</p>
                      {row.line.estimatedLineCost != null && provisionalLineCost(row.line) != null && Math.abs(Number(row.line.estimatedLineCost) - Number(provisionalLineCost(row.line))) > 0.005 ? <p className="mt-1 text-xs text-muted">Using the saved quantity and unit-price snapshot for this estimate.</p> : null}
                      {suggestion ? <p className="mt-1 text-sm text-muted">Current recommendation: {row.proposedQuantity == null ? "Unavailable" : `${formatNumber(row.proposedQuantity)} ${suggestion.purchaseUnit ?? row.line.purchaseUnit}`} · {row.currentUnitPrice == null ? "Unknown price" : `${formatMoney(row.currentUnitPrice)} per ${suggestion.purchaseUnit ?? row.line.purchaseUnit}`} · {row.proposedCost == null ? "No automatic estimate" : `known at saved price: ${formatMoney(row.proposedCost)}`}</p> : <p className="mt-1 text-sm text-muted">Current recommendation: No longer recommended at the current stock level.</p>}
                      {suggestion ? <p className="mt-1 text-xs text-muted">On hand {formatNumber(suggestion.currentQuantity)} {suggestion.unit} · PAR {formatNumber(suggestion.parLevel)} {suggestion.unit} · {suggestion.stockStatus}</p> : null}
                    </div>
                    {row.safeToApply ? <label className="flex items-center gap-2 text-sm font-semibold text-ink"><input type="checkbox" checked={checked} onChange={(event) => { const selected = event.target.checked; setSelectedRecommendationIds((current) => { const next = new Set(current); if (selected) next.add(row.line.id); else next.delete(row.line.id); return next; }); }} /> Apply</label> : <Badge tone="warning">Review manually</Badge>}
                  </div>
                  <p className="mt-2 text-xs text-muted">{row.reason}</p>
                </div>
              );
            })}
          </div>
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <Button variant="secondary" type="button" onClick={() => setRecommendationReview(null)}>Cancel</Button>
            <Button variant="primary" type="button" onClick={applyRecommendationChanges} disabled={!selectedRecommendationIds.size}>Apply selected changes</Button>
          </div>
        </Modal>
      ) : null}
      {confirmDiscard ? (
        <Modal title="Discard unsaved changes?" size="small" onClose={() => setConfirmDiscard(false)}>
          <p className="text-sm leading-6 text-muted">This plan has edits that are not saved. Closing now discards them; the last saved draft is kept.</p>
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="secondary" type="button" onClick={() => setConfirmDiscard(false)}>Keep editing</Button>
            <Button variant="primary" type="button" onClick={closeEditor}>Discard changes</Button>
          </div>
        </Modal>
      ) : null}
      {confirmCompletion ? (
        <Modal title="Complete this reorder plan?" size="small" onClose={() => { if (!saving) setConfirmCompletion(false); }}>
          <p className="text-sm leading-6 text-muted">This saves the current supplier and quantity snapshot as completed history. It does not receive inventory or place an order.</p>
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="secondary" type="button" onClick={() => setConfirmCompletion(false)} disabled={saving}>Cancel</Button>
            <Button variant="primary" type="button" onClick={() => void completeDraft()} disabled={saving}>{saving ? "Completing..." : "Confirm completion"}</Button>
          </div>
        </Modal>
      ) : null}
      </div>
    </div>
  );
}
