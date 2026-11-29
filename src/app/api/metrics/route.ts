import { handleError, json } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/metrics — dashboard KPIs. */
export async function GET(): Promise<Response> {
  try {
    return json({ metrics: await getMeridian().metrics() });
  } catch (err) {
    return handleError(err);
  }
}
