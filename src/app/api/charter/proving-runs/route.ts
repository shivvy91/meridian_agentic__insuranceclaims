import { z } from "zod";
import { handleError, json, readJson, requireAdmin } from "@/app/api/_lib/http";
// Runtime before anything else from the agent graph (the charter module below belongs to it).
import { getMeridian } from "@/core/runtime";
import { THRESHOLD_KEYS } from "@/agents/assayer/charter";
import { summarizeRun } from "@/insights/proving-run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const whatIfRequestSchema = z.strictObject({
  key: z.enum(THRESHOLD_KEYS, { error: `key must be one of ${THRESHOLD_KEYS.join(", ")}` }),
  to: z.number({ error: "to must be a number (integer cents for the payout limit)" }),
  requestedBy: z.string({ error: "requestedBy is required" }).trim().min(1, "requestedBy is required").max(120),
});

/** GET /api/charter/proving-runs — recorded proving runs, newest first, with the routing in force. */
export async function GET(): Promise<Response> {
  try {
    const meridian = getMeridian();
    const [runs, routing] = await Promise.all([meridian.listProvingRuns(), meridian.routingInForce()]);
    return json({ count: runs.length, routing, runs });
  } catch (err) {
    return handleError(err);
  }
}

/**
 * POST /api/charter/proving-runs { key, to, requestedBy } — record a what-if proving run for one governed routing
 * threshold. Nothing is proposed or changed; a value that does not tighten the routing in force is recorded as
 * not measurable.
 */
export async function POST(req: Request): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const { key, to, requestedBy } = await readJson(req, whatIfRequestSchema);
    const run = await getMeridian().runProvingRun({ kind: "what_if", key, to }, requestedBy);
    return json({ run, message: `Proving run ${run.id} recorded. ${summarizeRun(run)}` }, 201);
  } catch (err) {
    return handleError(err);
  }
}
