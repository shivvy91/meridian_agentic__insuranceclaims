/**
 * crm_settle — closes the loop in the FSC system of record once the claim is decided (and paid, if approved):
 * updates Claim status/amounts, records the matched coverage as a ClaimCoverage with its reserve, limit and
 * deductible, and — only when a payout exists — a ClaimPaymentSummary referencing the Stripe OutboundPayment.
 * Denied claims get no payment summary. All writes are idempotent upserts / updates by id.
 */
import type { AgentContext, StepOutcome } from "@/core/agent";
import type { SObjectFields } from "@/core/integrations";
import {
  CLAIM_COVERAGE_FIELDS,
  CLAIM_FIELDS,
  CLAIM_PAYMENT_SUMMARY_FIELDS,
  FSC_EXTERNAL_IDS,
  SalesforceApiError,
  buildFields,
  disbursedCents,
  fscClaimStatus,
} from "@/integrations/salesforce";
import { FscSession, claimantAccountId, formatCents, resolveClaimPolicy, type SyncedRecord } from "./sync";

/** Updates the linked Claim by id; if it is missing (no link yet, or deleted in the org) upserts it by external id. */
async function syncClaimRecord(fsc: FscSession, claimId: string, linkedId: string | undefined, fields: SObjectFields): Promise<SyncedRecord> {
  if (linkedId) {
    try {
      return await fsc.update("Claim", linkedId, fields);
    } catch (err) {
      if (!(err instanceof SalesforceApiError && err.status === 404)) throw err;
    }
  }
  return fsc.upsert("Claim", FSC_EXTERNAL_IDS.claim(claimId), fields);
}

export async function runCrmSettle(ctx: AgentContext): Promise<StepOutcome> {
  const fsc = new FscSession(ctx);
  const claim = ctx.claim;
  const decision = claim.decision;
  if (!decision) {
    return { status: "failed", mode: fsc.mode, summary: "Cannot settle FSC records for an undecided claim", error: "crm_settle requires the final decision (human_review must complete first)" };
  }
  const links = claim.crm;
  const status = fscClaimStatus(claim);

  const claimRecord = await syncClaimRecord(fsc, claim.id, links.claimId, buildFields(CLAIM_FIELDS, { claim, accountId: links.accountId, policyId: links.policyId }));
  fsc.link({ claimId: claimRecord.id });
  await fsc.audit("crm.claim.updated", claimRecord, { status, outcome: decision.outcome, payoutCents: decision.payoutCents, provision: decision.provision });
  const parts = [`Claim ${claimRecord.id} → "${status}"`];

  const coverage = claim.verification?.coverageMatched;
  if (coverage) {
    const caseReserveCents = claim.verification?.recommendedReserveCents ?? 0;
    // A denial closes the claim without payment, which releases the case reserve set at verification.
    const reserveCents = decision.outcome === "denied" ? 0 : caseReserveCents;
    const record = await fsc.upsert(
      "ClaimCoverage",
      FSC_EXTERNAL_IDS.coverage(claim.id, coverage.code),
      buildFields(CLAIM_COVERAGE_FIELDS, { claimId: claimRecord.id, coverage, reserveCents }),
    );
    fsc.link({ claimCoverageIds: [record.id] });
    await fsc.audit("crm.coverage.created", record, {
      coverageCode: coverage.code,
      reserveCents,
      caseReserveCents,
      limitCents: coverage.limitCents,
      deductibleCents: coverage.deductibleCents,
    });
    parts.push(`ClaimCoverage ${coverage.code} ${record.id} (reserve ${formatCents(reserveCents)})`);
  } else {
    parts.push("no ClaimCoverage (no coverage matched)");
  }

  const payment = claim.payment;
  if (decision.outcome === "approved" && payment) {
    const policy = await resolveClaimPolicy(ctx);
    const record = await fsc.upsert(
      "ClaimPaymentSummary",
      FSC_EXTERNAL_IDS.paymentSummary(claim.id),
      buildFields(CLAIM_PAYMENT_SUMMARY_FIELDS, {
        claim,
        claimId: claimRecord.id,
        payment,
        payeeAccountId: claimantAccountId(policy, claim.intake, ctx.claim.crm.accountId),
      }),
    );
    fsc.link({ paymentSummaryId: record.id });
    const disbursed = disbursedCents(payment);
    await fsc.audit("crm.payment_summary.created", record, {
      outboundPaymentId: payment.outboundPaymentId,
      amountCents: payment.amountCents,
      disbursedCents: disbursed,
      paymentStatus: payment.status,
      rail: payment.rail,
    });
    parts.push(`ClaimPaymentSummary ${record.id} (${formatCents(disbursed)}, ${payment.outboundPaymentId})`);
  } else {
    parts.push(decision.outcome === "denied" ? "no payment summary (claim denied)" : "no payment summary (no payout issued)");
  }

  fsc.link({ lastSyncAt: ctx.now().toISOString() });
  return { status: "completed", mode: fsc.mode, summary: `Settled FSC records (${fsc.mode}): ${parts.join("; ")}` };
}
