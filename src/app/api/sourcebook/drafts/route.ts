import { handleError, json } from "@/app/api/_lib/http";
// Runtime before anything else from the agent graph.
import { getMeridian } from "@/core/runtime";
import { ValidationError } from "@/core/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/sourcebook/drafts[?sourceId=SRC-001] — drafting runs, newest first; optionally those of one source. */
export async function GET(req: Request): Promise<Response> {
  try {
    const raw = new URL(req.url).searchParams.get("sourceId");
    const sourceId = raw === null || raw.trim() === "" ? undefined : raw.trim();
    if (sourceId !== undefined && sourceId.length > 64) throw new ValidationError("sourceId is at most 64 characters", [{ path: "sourceId", message: "too long" }]);
    const runs = await getMeridian().listDraftingRuns(sourceId);
    return json({ count: runs.length, runs });
  } catch (err) {
    return handleError(err);
  }
}
