import { handleError, json, requireAdmin } from "@/app/api/_lib/http";
// Runtime before anything else from the agent graph.
import { getMeridian } from "@/core/runtime";
import { ValidationError } from "@/core/errors";
import { summarizeDraftingRunFindings } from "@/insights/sourcebook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/sourcebook/drafts[?sourceId=SRC-001][&include=text] — drafting runs, newest first; optionally those of
 * one source.
 *
 * By default a finding carries its id, kind, step, offsets, status and control kind, and neither its `quote` nor its
 * `statement`: a quotation is a passage of the pasted document word for word (up to 25 passages a run), so a run with
 * its findings is most of the document. `?include=text` returns the findings whole and is behind the admin guard,
 * like `GET /api/sourcebook/sources?include=text`. Any other `include` is a 400, decided before the guard and the
 * store.
 */
export async function GET(req: Request): Promise<Response> {
  try {
    const params = new URL(req.url).searchParams;
    const raw = params.get("sourceId");
    const sourceId = raw === null || raw.trim() === "" ? undefined : raw.trim();
    if (sourceId !== undefined && sourceId.length > 64) throw new ValidationError("sourceId is at most 64 characters", [{ path: "sourceId", message: "too long" }]);
    const include = params.get("include");
    if (include !== null && include !== "text") throw new ValidationError('include must be "text" when given', [{ path: "include", message: "unsupported value" }]);
    if (include === "text") {
      const denied = requireAdmin(req);
      if (denied) return denied;
    }
    const runs = await getMeridian().listDraftingRuns(sourceId);
    return json({ count: runs.length, runs: include === "text" ? runs : runs.map(summarizeDraftingRunFindings) });
  } catch (err) {
    return handleError(err);
  }
}
