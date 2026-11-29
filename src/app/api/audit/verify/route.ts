import { handleError, json } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/audit/verify — recomputes the SHA-256 hash chain and reports the first break, if any. */
export async function GET(): Promise<Response> {
  try {
    return json(await getMeridian().verifyLedger());
  } catch (err) {
    return handleError(err);
  }
}
