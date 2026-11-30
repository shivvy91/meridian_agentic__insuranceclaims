import { handleError, json } from "@/app/api/_lib/http";
// Runtime before anything else from the agent graph (the insight modules below import the charter module).
import { getMeridian } from "@/core/runtime";
import { NotFoundError, ValidationError, type ValidationIssue } from "@/core/errors";
import type { ProcessCharter } from "@/core/types";
import { buildEventLog } from "@/insights/event-log";
import { diffCharters } from "@/insights/redline";
import { compareVersionCohorts } from "@/insights/version-cohorts";
import { MAX_VERSION_CHARS, compareVersions } from "@/insights/versions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Both parameters are required; each is a version string of bounded length. Throws ValidationError (400). */
function versionParams(url: URL): { from: string; to: string } {
  const issues: ValidationIssue[] = [];
  const read = (name: "from" | "to"): string => {
    const value = (url.searchParams.get(name) ?? "").trim();
    if (value === "") issues.push({ path: name, message: "required" });
    else if (value.length > MAX_VERSION_CHARS) issues.push({ path: name, message: `must be at most ${MAX_VERSION_CHARS} characters` });
    return value;
  };
  const from = read("from");
  const to = read("to");
  if (issues.length > 0) throw new ValidationError(`from and to are both required charter versions (${issues.map((i) => `${i.path}: ${i.message}`).join("; ")})`, issues);
  return { from, to };
}

/**
 * GET /api/charter/diff?from=&to= — the Charter Redline between two published versions and the comparison of the
 * claims graded under each.
 *
 *   redline: changes the accepted amendments explain (`deltas`, each with the amendment, resolver and version behind
 *            it) and changes none explains (`unattributed`, which should be empty).
 *   cohorts: the two version cohorts as counts; `verdict` is "insufficient_data" unless both hold at least
 *            `minCohort` graded claims, and a caller must not print a percentage in that case.
 *
 * 400 when a parameter is missing or `from` is a later version than `to` (attribution reads forward only);
 * 404 when a version has no published snapshot. Nothing is written.
 */
export async function GET(req: Request): Promise<Response> {
  try {
    const { from, to } = versionParams(new URL(req.url));
    const meridian = getMeridian();
    const active = await meridian.getCharter();

    const snapshot = async (version: string): Promise<ProcessCharter> => {
      const charter = await meridian.getCharterVersion(version);
      // A snapshot stored under one version that states another is not that version.
      if (!charter || charter.version !== version) throw new NotFoundError(`Charter version ${version} not found`);
      return charter;
    };
    const a = await snapshot(from);
    const b = await snapshot(to);
    if (compareVersions(from, to) > 0) {
      throw new ValidationError(`from (${from}) is a later version than to (${to}); put the older version first`, [{ path: "from", message: "must not be later than to" }]);
    }

    const [amendments, claims, calibrations, events, provingRuns] = await Promise.all([
      meridian.listAmendments(),
      meridian.listClaims(),
      meridian.listCalibrations(),
      meridian.listAudit(),
      meridian.listProvingRuns(),
    ]);
    const redline = diffCharters(a, b, amendments);
    const log = buildEventLog(claims, events, active);
    const cohorts = compareVersionCohorts(claims, calibrations, log, from, to, provingRuns, { charter: b, amendments });
    return json({ from, to, activeVersion: active.version, redline, cohorts });
  } catch (err) {
    return handleError(err);
  }
}
