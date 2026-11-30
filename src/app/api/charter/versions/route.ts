import { handleError, json } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/charter/versions — every published charter version, oldest first, with the changelog entry that
 * produced it, the amendment behind it when the changelog names one, and `active: true` on the version in force.
 * Read-only apart from what every charter read does: the default charter is seeded on first use.
 */
export async function GET(): Promise<Response> {
  try {
    const meridian = getMeridian();
    // Reading the active charter first seeds version 1.0.0 on a fresh store, so the list is never empty here.
    const charter = await meridian.getCharter();
    const versions = await meridian.listCharterVersions();
    return json({ count: versions.length, activeVersion: charter.version, versions });
  } catch (err) {
    return handleError(err);
  }
}
