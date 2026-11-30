import { z } from "zod";
import { handleError, json, readJson, requireAdmin } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";
import { cohortErrors } from "@/insights/cohort";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** A full cohort takes about a minute locally (every ledger append rewrites the audit file); a platform may cap this lower. */
export const maxDuration = 300;

/** Unknown keys are rejected: a typo such as "wave" must not silently seed the default cohort after wiping the store. */
const cohortRequestSchema = z.strictObject({
  seed: z.number().int().min(0).max(0xffff_ffff).optional(),
  waves: z.union([z.literal(1), z.literal(2)]).optional(),
  sample: z.number().int().min(1).max(1_000).optional(),
});

/**
 * POST /api/demo/cohort { seed?, waves?, sample? } — resets the store, then plays the seeded synthetic Proving
 * Cohort through the real pipeline on a simulated clock (simulated LLM and mock integrations are forced).
 * 409 unless every integration is mock, when the store is in-memory, or while another seeding is running.
 */
export async function POST(req: Request): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const opts = await readJson(req, cohortRequestSchema);
    const result = await getMeridian().seedCohort(opts);
    const errors = cohortErrors(result.status).length;
    return json(
      {
        message: `Loaded the Proving Cohort: ${result.claims} synthetic claims, ${result.reviews} scripted reviews, ${result.sweeps} daily sweeps (seed ${result.status.seed ?? "?"}). Ledger ${result.ledgerOk ? "intact" : "BROKEN"}${errors > 0 ? `; ${errors} seeding error(s), see result.status.notes` : ""}.`,
        result,
      },
      201,
    );
  } catch (err) {
    return handleError(err);
  }
}
