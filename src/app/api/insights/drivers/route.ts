import { handleError, json } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";
import type { Share } from "@/core/types";
import { analyseDrivers, driverCaveats, driversAsOf, driverTargetLabel, driverTargetMeaning, driverTargetPopulation, parseDriverTarget } from "@/insights/drivers";
import { buildEventLog } from "@/insights/event-log";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/insights/drivers[?target=any_deviation|sent_to_human|reviewer_override|sla_breach|rework] — Deviation
 * Drivers: for each value of each case attribute, how often the target occurred among claims with that value and
 * among all the others. Read-only. An unknown target is a 400, decided before the store is read; no target means
 * `any_deviation`.
 *
 * Both sides of a row are counts (`hits` of `n`); `differencePts` is the difference of the two shares in
 * percentage points and should not be shown for small groups. `support` is "anecdotal" when either side has fewer
 * than 5 claims, otherwise "indicative"; neither is a significance claim. Rows compare one attribute at a time.
 */
export async function GET(req: Request): Promise<Response> {
  try {
    // A repeated parameter is passed on as a list, which is not a target name.
    const given = new URL(req.url).searchParams.getAll("target");
    const target = parseDriverTarget(given.length > 1 ? given : given[0]);

    const meridian = getMeridian();
    const [claims, events, charter, calibrations, cohort] = await Promise.all([
      meridian.listClaims(),
      meridian.listAudit(),
      meridian.getCharter(),
      meridian.listCalibrations(),
      meridian.cohortStatus(),
    ]);
    const log = buildEventLog(claims, events, charter);
    const synthetic: Share = { hits: log.cases.filter((c) => c.attributes.synthetic).length, n: log.cases.length };
    // The request boundary is the one place the clock is read: never earlier than the cohort's simulated clock or
    // the last event in the ledger (history written by the demo and the cohort is dated after the wall clock).
    const asOf = driversAsOf(new Date(), cohort, events);
    const drivers = analyseDrivers(log.cases, claims, calibrations, charter, target, asOf);
    return json({
      charterVersion: charter.version,
      cohort,
      synthetic,
      label: driverTargetLabel(target),
      meaning: driverTargetMeaning(target),
      assessedOver: driverTargetPopulation(target),
      drivers,
      caveats: driverCaveats(drivers, { synthetic: synthetic.hits > 0 || cohort?.loaded === true }),
    });
  } catch (err) {
    return handleError(err);
  }
}
