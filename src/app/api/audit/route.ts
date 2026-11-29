import { handleError, intParam, json } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/audit[?claimId=&limit=] — ledger events in chain order; `limit` keeps the most recent. */
export async function GET(req: Request): Promise<Response> {
  try {
    const url = new URL(req.url);
    const claimId = url.searchParams.get("claimId")?.trim() || undefined;
    const limit = intParam(url, "limit", { min: 1, max: 10_000 });
    const events = await getMeridian().listAudit({ claimId, limit });
    return json({ count: events.length, events });
  } catch (err) {
    return handleError(err);
  }
}
