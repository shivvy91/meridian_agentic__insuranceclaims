import { handleError, json } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/calibration — the Calibration Log (agent recommendation vs human decision), newest first. */
export async function GET(): Promise<Response> {
  try {
    const decisions = await getMeridian().listCalibrations();
    return json({ count: decisions.length, decisions });
  } catch (err) {
    return handleError(err);
  }
}
