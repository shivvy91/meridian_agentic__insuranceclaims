import { handleError, json, readJson, requireAdmin } from "@/app/api/_lib/http";
import { proposalResolutionSchema } from "@/app/api/_lib/schemas";
import { getMeridian } from "@/core/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/charter/amendments/[id] { status: "accepted" | "rejected", reviewer } — resolve a Process Charter change proposal. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const { id } = await ctx.params;
    const { status, reviewer } = await readJson(req, proposalResolutionSchema);
    const proposal = await getMeridian().resolveAmendment(id, status, reviewer);
    const message = status === "accepted" ? `Proposal accepted — the Process Charter has a new version.` : "Proposal rejected.";
    return json({ proposal, message });
  } catch (err) {
    return handleError(err);
  }
}
