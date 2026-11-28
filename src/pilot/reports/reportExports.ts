import type { ReportDateRange } from "./reportDateRange";

type AuditPage = { events: unknown[]; complete: boolean; nextCursor: number | null };

async function readResponse(response: Response) {
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { message?: string; error?: string } | null;
    throw new Error(body?.message ?? body?.error ?? `Export failed (${response.status}).`);
  }
  return response;
}

function rangeQuery(range: ReportDateRange) {
  return new URLSearchParams({ from: range.startDate, to: range.endDate });
}

function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

export async function downloadReportExport(kind: "bookkeeping" | "history" | "audit", range: ReportDateRange) {
  const query = rangeQuery(range);
  if (kind === "bookkeeping" || kind === "history") {
    const endpoint = kind === "bookkeeping" ? "purchases-bookkeeping" : "purchase-history";
    const response = await readResponse(await fetch(`/api/pilot/exports/${endpoint}?${query}`, { credentials: "include" }));
    const disposition = response.headers.get("Content-Disposition") ?? "";
    const filename = disposition.match(/filename="([^"]+)"/)?.[1] ?? `${endpoint}-${range.startDate}-${range.endDate}.csv`;
    download(await response.blob(), filename);
    return;
  }

  const events: unknown[] = [];
  let cursor: number | null = null;
  do {
    const pageQuery = new URLSearchParams(query);
    pageQuery.set("format", "json");
    pageQuery.set("limit", "500");
    if (cursor != null) pageQuery.set("cursor", String(cursor));
    const page = await readResponse(await fetch(`/api/pilot/audit-events/export?${pageQuery}`, { credentials: "include" })).then((response) => response.json() as Promise<AuditPage>);
    events.push(...(Array.isArray(page.events) ? page.events : []));
    cursor = page.complete ? null : page.nextCursor;
    if (!page.complete && cursor == null) throw new Error("Audit export ended before the server marked it complete.");
  } while (cursor != null);
  download(new Blob([JSON.stringify({ complete: true, events }, null, 2)], { type: "application/json" }), `audit-events-${range.startDate}-${range.endDate}.json`);
}
