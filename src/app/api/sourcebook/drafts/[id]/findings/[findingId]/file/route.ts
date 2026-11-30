import { z } from "zod";
import { handleError, json, readJson, requireAdmin } from "@/app/api/_lib/http";
// Runtime before anything else from the agent graph.
import { getMeridian } from "@/core/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const fileRequestSchema = z.strictObject({
  proposedBy: z.string({ error: "proposedBy is required" }).trim().min(1, "proposedBy is required").max(120),
});

/**
 * POST /api/sourcebook/drafts/[id]/findings/[findingId]/file { proposedBy } — file one verified control finding of
 * status "new" as a PROPOSED charter amendment (origin "sourcebook", a declared add_control). Nothing is accepted
 * here: a person decides through POST /api/charter/amendments/[id].
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string; findingId: string }> }): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const { id, findingId } = await ctx.params;
    const { proposedBy } = await readJson(req, fileRequestSchema);
    const proposal = await getMeridian().fileFinding(id, findingId, proposedBy);
    return json(
      {
        proposal,
        // Ids as stored, not as they arrived in the path.
        message: `Filed ${proposal.provenance?.findingId ?? "the finding"} of ${proposal.provenance?.draftingRunId ?? "the drafting run"} as ${proposal.id}. It is a proposal: a person must still accept or reject it on the Process Charter page, and an accepted control is declared only.`,
      },
      201,
    );
  } catch (err) {
    return handleError(err);
  }
}
