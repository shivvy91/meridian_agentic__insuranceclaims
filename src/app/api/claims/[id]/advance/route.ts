import { handleError, json, requireAdmin } from "@/app/api/_lib/http";
import { NotFoundError } from "@/core/errors";
import { getMeridian } from "@/core/runtime";
import { STATUS_LABELS } from "@/lib/claims-view";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/claims/[id]/advance — resume (or retry) the claim's run until it waits, fails, or completes. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const { id } = await ctx.params;
    const meridian = getMeridian();
    if (!(await meridian.getClaim(id))) throw new NotFoundError(`Claim ${id} not found`);
    const claim = await meridian.advance(id);
    const failed = claim.run.steps.find((s) => s.status === "failed");
    const message = failed
      ? `Run halted at ${failed.id}: ${failed.error ?? "step failed"}`
      : `Claim ${claim.id} advanced — ${STATUS_LABELS[claim.status]}.`;
    return json({ claim, message });
  } catch (err) {
    return handleError(err);
  }
}
