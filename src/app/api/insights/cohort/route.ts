import { handleError, json } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";
import { isSyntheticClaim } from "@/insights/format";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/insights/cohort — the synthetic-cohort marker ({ loaded: false } when none) and how many claims in the
 * store are synthetic versus live, so a client can label a mixed store.
 */
export async function GET(): Promise<Response> {
  try {
    const meridian = getMeridian();
    const [cohort, claims] = await Promise.all([meridian.cohortStatus(), meridian.listClaims()]);
    const synthetic = claims.filter(isSyntheticClaim).length;
    return json({ cohort, claims: { total: claims.length, synthetic, live: claims.length - synthetic } });
  } catch (err) {
    return handleError(err);
  }
}
