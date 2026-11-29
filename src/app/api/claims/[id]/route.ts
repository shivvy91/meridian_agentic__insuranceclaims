import { handleError, json } from "@/app/api/_lib/http";
import { NotFoundError } from "@/core/errors";
import { getMeridian } from "@/core/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/claims/[id] — the full claim file. */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const { id } = await ctx.params;
    const claim = await getMeridian().getClaim(id);
    if (!claim) throw new NotFoundError(`Claim ${id} not found`);
    return json({ claim });
  } catch (err) {
    return handleError(err);
  }
}
