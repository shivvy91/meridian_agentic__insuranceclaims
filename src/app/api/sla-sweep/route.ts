import { handleError, json, readJson, requireAdmin } from "@/app/api/_lib/http";
import { slaSweepSchema } from "@/app/api/_lib/schemas";
import { getMeridian } from "@/core/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/sla-sweep { asOf? } — MDL-902 timeliness sweep. A future `asOf` time-travels the demo:
 * clocks are evaluated and §7B status letters are dated as of that instant.
 */
export async function POST(req: Request): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const { asOf } = await readJson(req, slaSweepSchema);
    const result = await getMeridian().slaSweep(asOf);
    const letters = result.statusLettersSent.length;
    const message = `Swept ${result.examined} open claim${result.examined === 1 ? "" : "s"}: ${letters} status letter${letters === 1 ? "" : "s"} sent, ${result.breaches.length} breach${result.breaches.length === 1 ? "" : "es"} outstanding.`;
    return json({ result, message });
  } catch (err) {
    return handleError(err);
  }
}
