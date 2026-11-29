import { handleError, json } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/review-queue — claims waiting on a person, most urgent regulatory deadline first. */
export async function GET(): Promise<Response> {
  try {
    const claims = await getMeridian().reviewQueue();
    return json({ count: claims.length, claims });
  } catch (err) {
    return handleError(err);
  }
}
