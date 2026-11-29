import { handleError, json } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/communications[?claimId=] — claimant correspondence, newest first. */
export async function GET(req: Request): Promise<Response> {
  try {
    const claimId = new URL(req.url).searchParams.get("claimId")?.trim() || undefined;
    const communications = await getMeridian().listCommunications(claimId);
    return json({ count: communications.length, communications });
  } catch (err) {
    return handleError(err);
  }
}
