/**
 * Compliance agent — owns `compliance_close`: refresh the MDL-902 clocks, evaluate every control, verify the
 * hash-chained ledger, attest the claim file (§4), have the assayer issue the final grade, and close.
 */
import { gradeClaim } from "@/agents/assayer";
import type { StepHandler, StepOutcome } from "@/core/agent";
import { MDL_902, refreshClockStatuses } from "@/core/regulatory";
import type { ComplianceFinding, GradeReport, LedgerVerification } from "@/core/types";
import { EVALUATED_CODES, evaluateCompliance, hasCriticalFinding } from "./evaluate";

export { buildAuditPack, AUDIT_PACK_FORMAT, type AuditPack, type AuditPackClock, type AuditPackCommunication, type AuditPackFinding, type AuditPackTimelineEntry } from "./audit-pack";
export {
  DEFAULT_AUTO_APPROVE_LIMIT_CENTS,
  EVALUATED_CODES,
  FINDING_CONTROLS,
  evaluateCompliance,
  hasCriticalFinding,
  type EvaluateOptions,
  type EvaluatedFindingCode,
} from "./evaluate";

export const LEDGER_FINDING_CODES: ReadonlySet<string> = new Set(["LEDGER_VERIFIED", "LEDGER_BROKEN"]);

export function ledgerFinding(verification: LedgerVerification, at: string): ComplianceFinding {
  return verification.ok
    ? {
        code: "LEDGER_VERIFIED",
        severity: "info",
        detail: `Audit ledger verified: ${verification.count} hash-chained events, head ${verification.headHash.slice(0, 16)}…`,
        ref: MDL_902.fileDocumentation,
        at,
      }
    : {
        code: "LEDGER_BROKEN",
        severity: "critical",
        detail: `Audit ledger verification failed at seq ${verification.brokenAtSeq ?? "?"}: ${verification.reason ?? "chain mismatch"}. The claim file cannot be shown unaltered.`,
        ref: MDL_902.fileDocumentation,
        at,
      };
}

/**
 * Re-evaluated findings replace this agent's previous findings; findings raised by other modules
 * (e.g. payout webhooks) are kept as-is.
 */
export function mergeFindings(existing: readonly ComplianceFinding[], evaluated: readonly ComplianceFinding[]): ComplianceFinding[] {
  const ours = (f: ComplianceFinding) => EVALUATED_CODES.has(f.code) || LEDGER_FINDING_CODES.has(f.code);
  return [...existing.filter((f) => !ours(f)), ...evaluated];
}

export const complianceCloseStep: StepHandler = {
  step: "compliance_close",
  agent: "compliance-agent",
  async run(ctx): Promise<StepOutcome> {
    const claim = ctx.claim;
    const asOf = ctx.now();
    const at = asOf.toISOString();

    const newlyBreached = refreshClockStatuses(claim.compliance.clocks, asOf);
    const events = await ctx.ledger.list({ claimId: claim.id });
    const evaluated = evaluateCompliance(claim, asOf, { events, autoApproveLimitCents: ctx.config.routing.autoApproveLimitCents });
    const verification = await ctx.ledger.verify();
    const findings = mergeFindings(claim.compliance.findings, [...evaluated, ledgerFinding(verification, at)]);
    const passed = verification.ok && !hasCriticalFinding(findings);

    claim.compliance.findings = findings;
    claim.compliance.attestation = { at, by: "compliance-agent", ledgerHeadHash: verification.headHash, eventCount: verification.count, passed };

    // Idempotent on retry: the orchestrator persists the draft even when a step fails, so a final grade from THIS
    // closing attempt may already exist — reuse it. But after a reopen (e.g. a payout reversed after close), the
    // earlier final grade predates the last completed close and no longer describes the file: grade afresh.
    const lastClose = claim.run.trace.filter((t) => t.step === "compliance_close" && t.status === "completed").at(-1)?.at;
    const latestFinal = claim.grades.filter((g) => g.stage === "final").at(-1);
    const reusable = latestFinal !== undefined && (lastClose === undefined || latestFinal.gradedAt > lastClose);
    const finalGrade: GradeReport = reusable ? latestFinal : await gradeClaim(ctx, "final");
    claim.status = "closed";

    const bySeverity = (sev: ComplianceFinding["severity"]) => findings.filter((f) => f.severity === sev);
    const critical = bySeverity("critical");
    const warnings = bySeverity("warning");
    await ctx.audit({
      action: "compliance.attested",
      category: "compliance",
      mode: "system",
      regulatoryRefs: [MDL_902.fileDocumentation],
      detail: {
        passed,
        ledgerOk: verification.ok,
        ledgerHeadHash: verification.headHash,
        eventCount: verification.count,
        claimEventCount: events.length,
        findings: { critical: critical.length, warning: warnings.length, info: bySeverity("info").length },
        criticalCodes: critical.map((f) => f.code),
        warningCodes: warnings.map((f) => f.code),
        newlyBreachedClocks: newlyBreached,
        finalGrade: { letter: finalGrade.letter, score: finalGrade.overallScore, charterVersion: finalGrade.charterVersion },
      },
    });

    const ledgerText = verification.ok ? `ledger verified (${verification.count} events, head ${verification.headHash.slice(0, 12)}…)` : `LEDGER BROKEN at seq ${verification.brokenAtSeq ?? "?"}`;
    return {
      status: "completed",
      summary: `Attestation ${passed ? "PASSED" : "FAILED"} — ${critical.length} critical, ${warnings.length} warning finding(s); ${ledgerText}; final grade ${finalGrade.letter} (${finalGrade.overallScore})`,
      mode: "system",
    };
  },
};
