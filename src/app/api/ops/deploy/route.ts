/**
 * POST { target: "preview" | "production", reason } → trigger a Vercel deployment (admin-guarded).
 * Production is refused with 409 unless the latest ops check is recent and has no failing checks;
 * Vercel API errors surface as 502 with the (token-free) upstream message.
 */
import { DeployRequestSchema } from "@/agents/ops";
import { json, readJson, requireAdmin } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";
import { opsErrorResponse } from "../_lib/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const { target, reason } = await readJson(req, DeployRequestSchema);
    const deployment = await getMeridian().triggerDeployment(target, reason);
    const simulated = deployment.mode === "mock" ? " (simulated)" : "";
    const message = `${target === "production" ? "Production" : "Preview"} deployment ${deployment.id} ${deployment.state.toLowerCase()}${simulated}.`;
    return json({ deployment, message }, { status: 202 });
  } catch (err) {
    return opsErrorResponse(err);
  }
}
