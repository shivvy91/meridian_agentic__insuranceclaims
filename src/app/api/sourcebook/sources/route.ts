import { z } from "zod";
import { handleError, json, readJson, requireAdmin } from "@/app/api/_lib/http";
// Runtime before anything else from the agent graph (the Sourcebook module reaches the charter).
import { getMeridian } from "@/core/runtime";
import { ValidationError } from "@/core/errors";
import { MAX_SOURCE_TITLE_CHARS, SOURCE_KINDS, summarizeSource } from "@/insights/sourcebook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const addSourceSchema = z.strictObject({
  title: z.string({ error: "title is required" }).trim().min(1, "title is required").max(MAX_SOURCE_TITLE_CHARS, `title is at most ${MAX_SOURCE_TITLE_CHARS} characters`),
  kind: z.enum(SOURCE_KINDS, { error: `kind must be one of ${SOURCE_KINDS.join(", ")}` }),
  // The 20,000-character limit is applied by the service after line endings are normalised.
  text: z.string({ error: "text is required" }).min(1, "text is required"),
  addedBy: z.string({ error: "addedBy is required" }).trim().min(1, "addedBy is required").max(120),
});

/**
 * GET /api/sourcebook/sources[?include=text] — source documents, oldest first. Each entry is the document's
 * metadata (id, title, kind, chars, sha256, addedBy, addedAt, synthetic) and is open like every other list.
 *
 * `?include=text` adds the full pasted text and is behind the admin guard: a pasted document is somebody's internal
 * memo or interview notes, and the guard is what keeps it from any caller who can reach the port (and, being the
 * same-origin check too, from a page on another site reading it through a signed-in browser). Any other `include`
 * is a 400, decided before the guard and the store.
 */
export async function GET(req: Request): Promise<Response> {
  try {
    const include = new URL(req.url).searchParams.get("include");
    if (include !== null && include !== "text") throw new ValidationError('include must be "text" when given', [{ path: "include", message: "unsupported value" }]);
    if (include === "text") {
      const denied = requireAdmin(req);
      if (denied) return denied;
    }
    const sources = await getMeridian().listSources();
    return json({ count: sources.length, sources: include === "text" ? sources : sources.map(summarizeSource) });
  } catch (err) {
    return handleError(err);
  }
}

/**
 * POST /api/sourcebook/sources { title, kind, text, addedBy } — add a pasted document. It is hashed and stored;
 * nothing is drafted and nothing in the charter changes. A document added here is never marked synthetic.
 */
export async function POST(req: Request): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const { title, kind, text, addedBy } = await readJson(req, addSourceSchema);
    const source = await getMeridian().addSource({ title, kind, text }, addedBy);
    return json(
      { source: summarizeSource(source), message: `Source ${source.id} added (${source.chars.toLocaleString("en-US")} characters, sha256 ${source.sha256.slice(0, 12)}). Nothing is drafted until you ask for it.` },
      201,
    );
  } catch (err) {
    return handleError(err);
  }
}
