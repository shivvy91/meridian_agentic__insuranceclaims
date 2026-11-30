import { z } from "zod";
import { handleError, json, readJson, requireAdmin } from "@/app/api/_lib/http";
// Runtime before anything else from the agent graph.
import { getMeridian } from "@/core/runtime";
import { summarizeSource } from "@/insights/sourcebook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const loadSamplesSchema = z.strictObject({
  addedBy: z.string({ error: "addedBy is required" }).trim().min(1, "addedBy is required").max(120),
});

/**
 * POST /api/sourcebook/samples { addedBy } — add the two shipped synthetic sample documents. Idempotent by content
 * hash: a document already on file is returned as it is, and nothing is added twice.
 */
export async function POST(req: Request): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const { addedBy } = await readJson(req, loadSamplesSchema);
    const sources = await getMeridian().loadSampleSources(addedBy);
    return json({ sources: sources.map(summarizeSource), message: `Sample sources on file: ${sources.map((s) => s.id).join(", ")}. They are synthetic documents written for this repository.` });
  } catch (err) {
    return handleError(err);
  }
}
