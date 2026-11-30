import { z } from "zod";
import { handleError, json, readJson, requireAdmin } from "@/app/api/_lib/http";
// Runtime before anything else from the agent graph.
import { getMeridian } from "@/core/runtime";
import { summarizeDraftingRun } from "@/insights/sourcebook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const draftRequestSchema = z.strictObject({
  requestedBy: z.string({ error: "requestedBy is required" }).trim().min(1, "requestedBy is required").max(120),
});

/**
 * POST /api/sourcebook/sources/[id]/draft { requestedBy } — draft findings from one source document. One audited
 * task (`charter.draft_from_source`), simulated by a rule-based extractor when no model is configured; every finding
 * is verified in code. It stores a drafting run and changes nothing in the charter.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const { id } = await ctx.params;
    const { requestedBy } = await readJson(req, draftRequestSchema);
    const run = await getMeridian().draftFromSource(id, requestedBy);
    return json({ run, message: `Drafting run ${run.id} from ${run.sourceId}: ${summarizeDraftingRun(run)} Findings are drafts; nothing changed in the charter.` }, 201);
  } catch (err) {
    return handleError(err);
  }
}
