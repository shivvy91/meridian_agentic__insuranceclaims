import { handleError, json, readJson, requireAdmin } from "@/app/api/_lib/http";
import { fnolRequestSchema } from "@/app/api/_lib/schemas";
import { getMeridian } from "@/core/runtime";
import { STATUS_LABELS, isClaimStatus } from "@/lib/claims-view";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/claims[?status=] — claim files, newest first. */
export async function GET(req: Request): Promise<Response> {
  try {
    const status = new URL(req.url).searchParams.get("status");
    const claims = await getMeridian().listClaims();
    const filtered = status && isClaimStatus(status) ? claims.filter((c) => c.status === status) : claims;
    return json({ count: filtered.length, claims: filtered });
  } catch (err) {
    return handleError(err);
  }
}

/**
 * POST /api/claims[?autoAdvance=false] — First Notice of Loss. `receivedAt` defaults to now (the
 * notification-of-claim instant that starts the MDL-902 §6A clock). By default the workflow runs until
 * it waits for a human or finishes.
 */
export async function POST(req: Request): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const submission = await readJson(req, fnolRequestSchema());
    const autoAdvance = new URL(req.url).searchParams.get("autoAdvance") !== "false";
    const claim = await getMeridian().submitClaim(submission, { autoAdvance });
    return json({ claim, message: `Claim ${claim.id} received — ${STATUS_LABELS[claim.status]}.` }, 201);
  } catch (err) {
    return handleError(err);
  }
}
