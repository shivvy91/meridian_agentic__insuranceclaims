/**
 * Vercel Cron → daily NAIC MDL-902 timeliness sweep (schedule in vercel.json).
 * Auth: `Authorization: Bearer $CRON_SECRET` when CRON_SECRET is set; without it, allowed only outside
 * production (see src/agents/ops/cron-auth.ts). The secret is never echoed.
 */
import { authorizeCronRequest } from "@/agents/ops/cron-auth";
import { handleError, json } from "@/app/api/_lib/http";
import { loadConfig } from "@/core/config";
import { getMeridian } from "@/core/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request): Promise<Response> {
  const auth = authorizeCronRequest({
    authorization: req.headers.get("authorization"),
    cronSecret: loadConfig().security.cronSecret,
    vercelEnv: process.env.VERCEL_ENV,
    deployment: process.env.MERIDIAN_DEPLOYMENT,
  });
  if (!auth.ok) return json({ error: "Unauthorized", reason: auth.reason }, { status: auth.status });

  try {
    const result = await getMeridian().slaSweep();
    const message = `SLA sweep as of ${result.asOf}: examined ${result.examined} claim(s), sent ${result.statusLettersSent.length} status letter(s), ${result.breaches.length} open breach(es).`;
    return json({ ok: true, message, result });
  } catch (err) {
    return handleError(err);
  }
}
