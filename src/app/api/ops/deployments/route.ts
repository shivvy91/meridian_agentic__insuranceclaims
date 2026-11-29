/** GET → recent Vercel deployments, newest first (in-flight ones are polled once per request). */
import { json } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";
import { opsErrorResponse } from "../_lib/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  try {
    const deployments = await getMeridian().listDeployments();
    return json({ deployments });
  } catch (err) {
    return opsErrorResponse(err);
  }
}
