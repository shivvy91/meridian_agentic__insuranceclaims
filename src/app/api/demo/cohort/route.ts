import { z } from "zod";
import { handleError, json, readJson, requireAdmin } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";
import { SEEDING_UNFINISHED_NOTE, cohortErrorCount } from "@/insights/cohort";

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
 * 409 unless every integration is mock, when the store is in-memory, or while another seeding is running; in those
 * cases, and for a 400, nothing has been changed.
 *
 * Any other failure happens after the seeder was let in, and the seeder wipes the store before it plays the plan. The
 * 500 for it is still opaque about the cause (an error id, never a message or a stack) but says what state the store
 * may be in (`code: "cohort_seeding_failed"`, with the claim count, whether the cohort marker is present now and
 * whether it is the provisional one that says seeding did not finish), so a caller is not left believing the data it
 * had is still there. The seeder writes that provisional marker right after the wipe, so synthetic claims written
 * before the failure are labelled as (part of) a cohort, never left looking like real data.
 */
export async function POST(req: Request): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const opts = await readJson(req, cohortRequestSchema);
    const result = await getMeridian().seedCohort(opts);
    const errors = cohortErrorCount(result.status);
    return json(
      {
        message: `Loaded the Proving Cohort: ${result.claims} synthetic claims, ${result.reviews} scripted reviews, ${result.sweeps} daily sweeps (seed ${result.status.seed ?? "?"}). Ledger ${result.ledgerOk ? "intact" : "BROKEN"}${errors > 0 ? `; ${errors} seeding error(s), see result.status.notes` : ""}.`,
        result,
      },
      201,
    );
  } catch (err) {
    const response = handleError(err);
    if (response.status !== 500) return response;
    return seedingFailed(response);
  }
}

/** The opaque 500 of `handleError` (same error id, same server-side log), with the state the store was left in. */
async function seedingFailed(opaque: Response): Promise<Response> {
  const { errorId } = (await opaque.json().catch(() => ({}))) as { errorId?: string };
  let store: { claims: number; cohortMarker: boolean; seedingUnfinished: boolean } | undefined;
  try {
    const meridian = getMeridian();
    const [claims, cohort] = await Promise.all([meridian.listClaims(), meridian.cohortStatus()]);
    store = { claims: claims.length, cohortMarker: cohort.loaded, seedingUnfinished: cohort.loaded && (cohort.notes ?? []).includes(SEEDING_UNFINISHED_NOTE) };
  } catch {
    store = undefined;
  }
  const marker = !store?.cohortMarker ? "no cohort marker" : store.seedingUnfinished ? "a cohort marker that says seeding did not finish" : "a cohort marker";
  const found = store ? `It holds ${store.claims} ${store.claims === 1 ? "claim" : "claims"} now and ${marker}.` : "Its state could not be read.";
  return json(
    {
      error:
        "Seeding the Proving Cohort failed part-way. The store is wiped before the cohort is played, so what it held before may be gone and it may hold part of a cohort. " +
        `${found} Seed the cohort again, or reset the store (POST /api/demo/reset).`,
      code: "cohort_seeding_failed",
      ...(errorId ? { errorId } : {}),
      ...(store ? { store } : {}),
    },
    500,
  );
}
