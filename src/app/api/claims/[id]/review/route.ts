import { handleError, json, readJson, requireAdmin } from "@/app/api/_lib/http";
import { humanReviewSchema } from "@/app/api/_lib/schemas";
import { getMeridian } from "@/core/runtime";
import { STATUS_LABELS } from "@/lib/claims-view";
import { formatCents } from "@/lib/format";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/claims/[id]/review — record a human-in-the-loop decision (HumanReviewInput) and resume the run.
 * 400 on invalid input (e.g. a denial without a provision, MDL-902 §7A), 404 unknown claim, 409 not awaiting review.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const { id } = await ctx.params;
    const input = await readJson(req, humanReviewSchema);
    const claim = await getMeridian().recordHumanReview(id, input);
    const outcome =
      input.decision === "request_info"
        ? `Information request sent (${input.infoRequested?.length ?? 0} item${input.infoRequested?.length === 1 ? "" : "s"}).`
        : claim.decision?.outcome === "denied"
          ? "Denial recorded."
          : `Approved ${formatCents(claim.decision?.payoutCents)}.`;
    return json({ claim, message: `${outcome} Claim ${claim.id} is now ${STATUS_LABELS[claim.status].toLowerCase()}.` });
  } catch (err) {
    return handleError(err);
  }
}
