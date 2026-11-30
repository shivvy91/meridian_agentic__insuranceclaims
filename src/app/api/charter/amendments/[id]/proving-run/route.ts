import { z } from "zod";
import { handleError, json, readJson, requireAdmin } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";
import { summarizeRun } from "@/insights/proving-run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const provingRunRequestSchema = z.strictObject({
  requestedBy: z.string({ error: "requestedBy is required" }).trim().min(1, "requestedBy is required").max(120),
});

/**
 * POST /api/charter/amendments/[id]/proving-run { requestedBy } — replay the stored claims against a PROPOSED
 * amendment and record the result. Read-only for claims and the charter; it stores one proving run and one audit event.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const { id } = await ctx.params;
    const { requestedBy } = await readJson(req, provingRunRequestSchema);
    const run = await getMeridian().runProvingRun({ kind: "amendment", amendmentId: id }, requestedBy);
    return json({ run, message: `Proving run ${run.id} recorded. ${summarizeRun(run)}` }, 201);
  } catch (err) {
    return handleError(err);
  }
}
