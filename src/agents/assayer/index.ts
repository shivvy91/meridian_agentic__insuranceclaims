/**
 * Assayer agent — Meridian's governance agent. It owns the governed Process Charter, replays each claim's
 * execution trace against it (conformance), grades the run across six weighted dimensions, routes the claim
 * (straight-through vs human review), and turns human corrections into proposed charter changes through the
 * Calibration Log.
 *
 * Owns the `grade` step (pre-decision grade + routing); the compliance agent calls gradeClaim(ctx, "final")
 * during `compliance_close`.
 */
import type { StepHandler } from "@/core/agent";
import { formatCents } from "./format";
import { gradeClaim } from "./grading";

export * from "./conformance";
export * from "./calibration-log";
export * from "./grading";
export * from "./charter";
export * from "./overlay";
export { GRADING_SYSTEM_PROMPT, GradingNarrativeSchema, MAX_LLM_DEDUCTION, type GradingNarrative } from "./prompt";

export const gradeStep: StepHandler = {
  step: "grade",
  agent: "assayer-agent",
  async run(ctx) {
    const report = await gradeClaim(ctx, "pre_decision");
    const critical = report.deviations.filter((d) => d.severity === "critical").length;
    const route =
      report.routing.decision === "straight_through"
        ? `straight-through (payout ${formatCents(ctx.claim.verification?.recommendedPayoutCents ?? 0)})`
        : `to human review — ${report.routing.reasons.join("; ")}`;
    return {
      status: "completed",
      summary: `Grade ${report.letter} (${report.overallScore}/100) against charter v${report.charterVersion}; ${report.deviations.length} deviation(s), ${critical} critical; routed ${route}`,
      mode: report.mode,
    };
  },
};
