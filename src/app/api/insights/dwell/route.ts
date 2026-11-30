import { handleError, json } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";
import type { Share } from "@/core/types";
import { computeDwell, dwellCaveats } from "@/insights/dwell";
import { buildEventLog } from "@/insights/event-log";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/insights/dwell — Dwell and Rework Assay over the Trace Register: per-step processing time, wait before
 * start and rework, the review gate's dwell, and the step with the largest median wait. Read-only.
 *
 * Durations are milliseconds; medians and 90th percentiles are nearest-rank (observed values, never interpolated).
 * `dwell.gate.dwell` is queue plus handling: reviewer pick-up time is not recorded, so the two cannot be separated.
 * `processing: null` means not measured (a simulated clock), which is not zero. `caveats` carries these limits as
 * sentences so they travel with the numbers.
 */
export async function GET(): Promise<Response> {
  try {
    const meridian = getMeridian();
    const [claims, events, charter, cohort] = await Promise.all([meridian.listClaims(), meridian.listAudit(), meridian.getCharter(), meridian.cohortStatus()]);
    const log = buildEventLog(claims, events, charter);
    const synthetic: Share = { hits: log.cases.filter((c) => c.attributes.synthetic).length, n: log.cases.length };
    const dwell = computeDwell(log, charter);
    return json({
      charterVersion: charter.version,
      cohort,
      synthetic,
      dwell,
      caveats: dwellCaveats(dwell, { synthetic: synthetic.hits > 0 || cohort?.loaded === true }),
    });
  } catch (err) {
    return handleError(err);
  }
}
