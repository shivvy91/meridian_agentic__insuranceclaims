import { handleError, json } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";
import { buildEventLog, summarizeEventLog } from "@/insights/event-log";
import { computePaths } from "@/insights/paths";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/insights/paths — Worked Paths: execution variants and directly-follows counts from the Trace Register,
 * set-compared with the active charter's edges. Shares are returned as counts (`cases` of `caseCount`); the caller
 * decides whether the sample is large enough for a percentage. `cohort` says whether the store holds synthetic history.
 */
export async function GET(): Promise<Response> {
  try {
    const meridian = getMeridian();
    const [claims, events, charter, cohort] = await Promise.all([meridian.listClaims(), meridian.listAudit(), meridian.getCharter(), meridian.cohortStatus()]);
    const log = buildEventLog(claims, events, charter);
    return json({ charterVersion: charter.version, cohort, register: summarizeEventLog(log), paths: computePaths(log, charter) });
  } catch (err) {
    return handleError(err);
  }
}
