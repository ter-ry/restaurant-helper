import type { ReportDateRange } from "./reportDateRange";
import { pilotApiBaseUrl } from "../pilotConfig";

type AuditPage = { events: unknown[]; complete: boolean; nextCursor: number | null };

function buildUrl(path: string) {
  return new URL(path, `${pilotApiBaseUrl}/`).toString();
}

async function readResponse(response: Response, expectedContent: "csv" | "json") {
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { message?: string; error?: string } | null;
    throw new Error(body?.message ?? body?.error ?? `Export failed (${response.status}).`);
  }
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  const bodyPrefix = (await response.clone().text()).trimStart().slice(0, 32).toLowerCase();
  if (contentType.includes("text/html") || bodyPrefix.startsWith("<!doctype html") || bodyPrefix.startsWith("<html")) {
    throw new Error("Export service returned an HTML fallback instead of report data.");
  }
  if (expectedContent === "json" && contentType && !contentType.includes("json")) {
    throw new Error("Audit export returned an unexpected response format.");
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
    const response = await readResponse(await fetch(buildUrl(`/api/pilot/exports/${endpoint}?${query}`), { credentials: "include" }), "csv");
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
    const page = await readResponse(await fetch(buildUrl(`/api/pilot/audit-events/export?${pageQuery}`), { credentials: "include" }), "json").then((response) => response.json() as Promise<AuditPage>);
    events.push(...(Array.isArray(page.events) ? page.events : []));
    cursor = page.complete ? null : page.nextCursor;
    if (!page.complete && cursor == null) throw new Error("Audit export ended before the server marked it complete.");
  } while (cursor != null);
  download(new Blob([JSON.stringify({ complete: true, events }, null, 2)], { type: "application/json" }), `audit-events-${range.startDate}-${range.endDate}.json`);
}
