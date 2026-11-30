import { beforeEach, describe, expect, it, vi } from "vitest";
import { downloadReportExport } from "../../src/pilot/reports/reportExports";

vi.mock("../../src/pilot/pilotConfig", () => ({ pilotApiBaseUrl: "https://pilot.example.test/" }));

const range = { preset: "custom" as const, startDate: "2026-10-05", endDate: "2026-10-11" };

describe("pilot report exports", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal("fetch", vi.fn());
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:report");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  });

  it("uses the configured API origin for CSV exports and rejects an HTML fallback", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("<html>SPA fallback</html>", { status: 200, headers: { "content-type": "text/html" } }));
    await expect(downloadReportExport("bookkeeping", range)).rejects.toThrow("HTML fallback");
    expect(fetch).toHaveBeenCalledWith("https://pilot.example.test/api/pilot/exports/purchases-bookkeeping?from=2026-10-05&to=2026-10-11", { credentials: "include" });
  });

  it("uses the configured API origin for every audit page and follows the cursor", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(JSON.stringify({ events: [{ id: 1 }], complete: false, nextCursor: 25 }), { headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ events: [{ id: 2 }], complete: true, nextCursor: null }), { headers: { "content-type": "application/json" } }));
    await downloadReportExport("audit", range);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
      "https://pilot.example.test/api/pilot/audit-events/export?from=2026-10-05&to=2026-10-11&format=json&limit=500",
      "https://pilot.example.test/api/pilot/audit-events/export?from=2026-10-05&to=2026-10-11&format=json&limit=500&cursor=25",
    ]);
  });

  it("rejects an HTML fallback for audit JSON pages", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("<!doctype html><html></html>", { status: 200, headers: { "content-type": "text/html" } }));
    await expect(downloadReportExport("audit", range)).rejects.toThrow("HTML fallback");
  });
});
