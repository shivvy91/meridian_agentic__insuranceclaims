import { handleError, json } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/charter — the active Process Charter and its amendments. */
export async function GET(): Promise<Response> {
  try {
    const meridian = getMeridian();
    const [charter, amendments] = await Promise.all([meridian.getCharter(), meridian.listAmendments()]);
    return json({ charter, amendments });
  } catch (err) {
    return handleError(err);
  }
}
