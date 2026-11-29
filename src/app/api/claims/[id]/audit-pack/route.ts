import { buildAuditPack } from "@/agents/compliance";
import { handleError, json } from "@/app/api/_lib/http";
import { NotFoundError } from "@/core/errors";
import { getMeridian } from "@/core/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/claims/[id]/audit-pack — examiner-ready export of the claim file (MDL-902 §4): timeline,
 * letters metadata, clocks, findings, and the ledger chain proof. Served as a download unless `?inline=1`.
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const { id } = await ctx.params;
    const meridian = getMeridian();
    const claim = await meridian.getClaim(id);
    if (!claim) throw new NotFoundError(`Claim ${id} not found`);
    const [events, verification] = await Promise.all([meridian.listAudit({ claimId: id }), meridian.verifyLedger()]);
    const pack = buildAuditPack(claim, events, verification);
    const inline = new URL(req.url).searchParams.get("inline") === "1";
    const filename = `${id.replace(/[^A-Za-z0-9_-]/g, "_")}-audit-pack.json`;
    return json(pack, { headers: inline ? {} : { "Content-Disposition": `attachment; filename="${filename}"` } });
  } catch (err) {
    return handleError(err);
  }
}
