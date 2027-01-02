import { useSearchParams } from "react-router-dom";
import { LegacyPilotRedirect } from "./LegacyPilotRedirect";
import { PilotModuleGate } from "./PilotModuleGate";
import { PilotReportsPage } from "./PilotReportsPage";

/** /app/reports keeps date ranges. Its old ?view=daily|weekly links still open those Dashboard views. */
export function PilotReportsRoute() {
  const [params] = useSearchParams();
  const view = params.get("view");
  if (view === "daily" || view === "weekly") return <LegacyPilotRedirect view={view} dashboard />;
  return <PilotModuleGate moduleKey="REPORTING" moduleName="Reporting"><PilotReportsPage /></PilotModuleGate>;
}
