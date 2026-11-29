import { handleError, json, requireAdmin } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/demo/seed — submits every demo scenario; claims needing a person stay in the review queue. */
export async function POST(req: Request): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const seeded = await getMeridian().seedDemo();
    const waiting = seeded.filter((c) => c.status === "awaiting_human" || c.status === "info_requested").length;
    return json(
      {
        message: `Loaded ${seeded.length} demo claims — ${waiting} waiting for human review.`,
        claims: seeded.map((c) => ({ id: c.id, status: c.status, scenario: c.submission.scenario })),
      },
      201,
    );
  } catch (err) {
    return handleError(err);
  }
}
