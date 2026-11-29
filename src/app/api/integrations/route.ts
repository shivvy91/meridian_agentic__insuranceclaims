import { handleError, json } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/integrations — each integration's mode, configuration state, and missing env var names (never values). */
export async function GET(): Promise<Response> {
  try {
    return json({ integrations: await getMeridian().integrationStatus() });
  } catch (err) {
    return handleError(err);
  }
}
