import { z } from "zod";
import { handleError, json, readJson, requireAdmin } from "@/app/api/_lib/http";
// Runtime before anything else from the agent graph (the charter module below belongs to it).
import { getMeridian } from "@/core/runtime";
import { THRESHOLD_KEYS, formatThreshold } from "@/agents/assayer/charter";
import { ConflictError } from "@/core/errors";
import type { ProvingRun } from "@/core/types";
import { assertTightening } from "@/insights/proving-run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const impactAmendmentRequestSchema = z.strictObject({
  key: z.enum(THRESHOLD_KEYS, { error: `key must be one of ${THRESHOLD_KEYS.join(", ")}` }),
  to: z.number({ error: "to must be a number (integer cents for the payout limit)" }),
  proposedBy: z.string({ error: "proposedBy is required" }).trim().min(1, "proposedBy is required").max(120),
  provingRunId: z.string().trim().min(1).max(64).optional(),
});

/**
 * POST /api/charter/impact-amendments { key, to, proposedBy, provingRunId? } — file a tighten-only threshold change
 * as a PROPOSED charter amendment (source "impact_study"). Without `provingRunId` the what-if is replayed and
 * recorded first, so the proposal always carries the proving run it was filed with. Nothing is accepted here: a
 * person still decides through POST /api/charter/amendments/[id].
 */
export async function POST(req: Request): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const { key, to, proposedBy, provingRunId } = await readJson(req, impactAmendmentRequestSchema);
    const meridian = getMeridian();
    let run: ProvingRun | undefined;
    if (provingRunId === undefined) {
      // Refuse before recording a run: a loosening or out-of-range value (400), or a change already awaiting a decision (409).
      const [routing, charter, amendments] = await Promise.all([meridian.routingInForce(), meridian.getCharter(), meridian.listAmendments()]);
      assertTightening(key, to, routing.operator, charter);
      const open = amendments.find((p) => p.status === "proposed" && p.source === "impact_study" && p.change.kind === "adjust_threshold" && p.change.key === key && p.change.to === to);
      if (open) throw new ConflictError(`${open.id} already proposes ${key} at ${formatThreshold(key, to)} and is awaiting a decision`);
      run = await meridian.runProvingRun({ kind: "what_if", key, to }, proposedBy);
    }
    const proposal = await meridian.proposeThresholdAmendment({ key, to, proposedBy, provingRunId: provingRunId ?? run?.id });
    return json(
      {
        proposal,
        ...(run ? { run } : {}),
        message: `Filed ${proposal.id}${proposal.provingRunId ? ` with proving run ${proposal.provingRunId}` : ""}. It is a proposal: a person must still accept or reject it on the Process Charter page.`,
      },
      201,
    );
  } catch (err) {
    return handleError(err);
  }
}
