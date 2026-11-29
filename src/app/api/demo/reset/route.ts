import { handleError, json, requireAdmin } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/demo/reset — wipes all data: claims, audit ledger, calibration log, charter versions, and mock systems. */
export async function POST(req: Request): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    await getMeridian().reset();
    return json({ message: "All data reset. The ledger starts a new chain." });
  } catch (err) {
    return handleError(err);
  }
}
