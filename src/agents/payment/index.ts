/**
 * Payment agent — owns the `payment` step: disburses an approved claim through Stripe Global Payouts.
 *
 * Controls:
 *  - CTRL-PAY-AFTER-DECISION (segregation of duties): money moves only after an adjudication decision of
 *    `approved` with a positive payout. Denied, $0 and undecided claims are skipped and the rail is never
 *    touched. The payout must also be whole cents and within the matched coverage limit (defense in depth
 *    behind the HITL validation) — otherwise the step fails rather than pay a wrong amount.
 *  - Idempotency: each payout attempt n is created with the key `${claimId}:payout:v${n}`, and a retry that finds
 *    a live payout (`processing` / `posted`) on file only re-polls it. A crash between create and persist is
 *    covered by the rail's idempotency-key replay, so one attempt can never be paid twice.
 *
 * Settlement:
 *  - `posted` → claim status `paid`, step completed, payment confirmation sent (once per successful payout).
 *  - `processing` (normal for live ACH) → the step WAITS ("Settlement pending"); the claim stays `approved` and
 *    does not close. The Stripe webhook (/api/webhooks/stripe → applyPayoutUpdate) records settlement and resumes
 *    the run; a later advance() re-polls the same payout (never a second one).
 *  - `failed` / `returned` / `canceled` → compliance finding + failed step with the provider's reason. The next
 *    advance() RE-ISSUES: a new attempt (attempt + 1, new idempotency-key version), the failed attempt kept in
 *    `payment.previousAttempts`, audited as `payment.reissued`.
 */
import { sendCommunication } from "@/agents/comms";
import type { AgentContext, StepHandler, StepOutcome } from "@/core/agent";
import { errorMessage } from "@/core/errors";
import type { PaymentRail, PayoutResult } from "@/core/integrations";
import type { ClaimRecord, ComplianceFinding, PaymentRecord, PayoutStatus } from "@/core/types";
import { isTerminalFailure } from "@/integrations/stripe/status";

export const PAYMENT_STEP_AGENT = "payment-agent" as const;
export const STATEMENT_DESCRIPTOR = "MERIDIAN CLM";
export const PAY_AFTER_DECISION_CONTROL = "CTRL-PAY-AFTER-DECISION";
/** Critical finding raised when a payout fails or is returned after the claim was closed and attested. */
export const PAYOUT_REVERSED_AFTER_CLOSE = "PAYOUT_REVERSED_AFTER_CLOSE";
export const SETTLEMENT_PENDING = "Settlement pending — awaiting payout confirmation";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const formatCents = (cents: number) => usd.format(cents / 100);

/** Idempotency key for a claim's payout attempt (§3.2). A new version only for a deliberate re-issue. */
export function payoutIdempotencyKey(claimId: string, attempt = 1): string {
  return `${claimId}:payout:v${attempt}`;
}

/** Payout lifecycle: processing → posted | failed | canceled | returned; posted → returned; others terminal. */
export function isAllowedPayoutTransition(from: PayoutStatus, to: PayoutStatus): boolean {
  if (from === to) return false;
  if (from === "processing") return to !== "processing";
  if (from === "posted") return to === "returned";
  return false;
}

/* ───────────────────────────── Eligibility (pure) ───────────────────────────── */

export type PaymentEligibility = { eligible: true; amountCents: number } | { eligible: false; outcome: "skipped" | "failed"; reason: string };

/** Whether the claim may be paid now, and how much. Pure: the decision and coverage on file decide. */
export function paymentEligibility(claim: ClaimRecord): PaymentEligibility {
  const decision = claim.decision;
  if (!decision) {
    return { eligible: false, outcome: "skipped", reason: `No adjudication decision on file — payment is not permitted before a decision (${PAY_AFTER_DECISION_CONTROL})` };
  }
  if (decision.outcome !== "approved") return { eligible: false, outcome: "skipped", reason: `Claim ${decision.outcome} — no payment is due` };
  const amount = decision.payoutCents;
  if (!Number.isSafeInteger(amount) || amount < 0) {
    return { eligible: false, outcome: "failed", reason: `Approved payout ${String(amount)} is not a non-negative whole number of cents; refusing to disburse` };
  }
  if (amount === 0) return { eligible: false, outcome: "skipped", reason: "Approved at $0.00 — no payment is due" };
  const coverage = claim.verification?.coverageMatched;
  if (coverage && amount > coverage.limitCents) {
    return {
      eligible: false,
      outcome: "failed",
      reason: `Approved payout ${formatCents(amount)} exceeds the ${coverage.name} limit of ${formatCents(coverage.limitCents)}; refusing to disburse`,
    };
  }
  return { eligible: true, amountCents: amount };
}

/* ───────────────────────────── Payee ───────────────────────────── */

export interface Payee {
  displayName: string;
  email: string;
}

const clean = (s: string | undefined) => (typeof s === "string" && s.trim() !== "" ? s.trim() : undefined);

/**
 * The claimant is the payee (intake result first, then the FNOL fields). For a first-party claimant,
 * gaps are filled from the policy holder; a third-party claimant is never paid at the insured's address.
 */
export async function resolvePayee(ctx: AgentContext): Promise<Payee | undefined> {
  const { intake, submission } = ctx.claim;
  let displayName = clean(intake?.claimant.name) ?? clean(submission.claimantName);
  let email = clean(intake?.claimant.email) ?? clean(submission.claimantEmail);
  if ((!displayName || !email) && intake?.claimant.role !== "third_party") {
    const policyNumber = clean(intake?.policyNumber) ?? clean(submission.policyNumber);
    const policy = policyNumber ? await ctx.policies.get(policyNumber) : undefined;
    displayName ??= clean(policy?.holderName);
    email ??= clean(policy?.holderEmail);
  }
  return displayName && email ? { displayName, email } : undefined;
}

/* ───────────────────────────── Claim-file updates ───────────────────────────── */

/** Applies a poll result. Never moves a payout backwards (e.g. a stale `processing` read after the webhook posted it). */
function applyPayoutResult(payment: PaymentRecord, result: PayoutResult, at: string): void {
  if (result.status !== payment.status && !isAllowedPayoutTransition(payment.status, result.status)) return;
  payment.status = result.status;
  payment.updatedAt = at;
  if (result.failureReason) payment.failureReason = result.failureReason;
  else if (result.status === "posted" || result.status === "processing") delete payment.failureReason;
}

/** Records the failed payout on the claim file once per OutboundPayment and status. Returns the reason. */
export function recordPayoutFailure(claim: ClaimRecord, payment: PaymentRecord, at: string): string {
  const reason = payment.failureReason ?? `Stripe reported the outbound payment ${payment.status}`;
  const code = `PAYOUT_${payment.status.toUpperCase()}`;
  const already = claim.compliance.findings.some((f) => f.code === code && f.detail.includes(payment.outboundPaymentId));
  if (!already) {
    const finding: ComplianceFinding = {
      code,
      severity: "warning",
      detail: `Outbound payment ${payment.outboundPaymentId} for ${formatCents(payment.amountCents)} ${payment.status}: ${reason}. The approved amount has not reached the claimant; re-issue required.`,
      at,
    };
    claim.compliance.findings.push(finding);
  }
  if (claim.status === "paid") claim.status = "approved";
  return reason;
}

/**
 * Whether the claimant already has a payment confirmation for this payout. The confirmation letter cites the
 * payout reference (comms contract), which ties a letter to its attempt; for a first attempt any confirmation counts.
 */
export function paymentConfirmationSent(claim: ClaimRecord, payment: PaymentRecord): boolean {
  const letters = claim.communications.filter((c) => c.kind === "payment_confirmation");
  if ((payment.previousAttempts?.length ?? 0) === 0) return letters.length > 0;
  return letters.some((c) => c.bodyText.includes(payment.outboundPaymentId));
}

/** A posted re-issue remediates an earlier reversal: the finding stays on file, no longer critical. */
async function remediateReversal(ctx: AgentContext, payment: PaymentRecord): Promise<void> {
  if ((payment.attempt ?? 1) < 2) return;
  const at = ctx.now().toISOString();
  for (const finding of ctx.claim.compliance.findings) {
    if (finding.code !== PAYOUT_REVERSED_AFTER_CLOSE || finding.severity !== "critical") continue;
    finding.severity = "warning";
    finding.detail = `${finding.detail} Remediated ${at}: re-issued as attempt ${payment.attempt} (${payment.outboundPaymentId}), posted.`;
    await ctx.audit({
      action: "compliance.finding_remediated",
      category: "compliance",
      mode: "system",
      detail: { code: finding.code, severity: finding.severity, outboundPaymentId: payment.outboundPaymentId, attempt: payment.attempt, control: PAY_AFTER_DECISION_CONTROL },
    });
  }
}

function attemptNote(payment: PaymentRecord): string {
  const previous = payment.previousAttempts?.at(-1);
  return previous ? ` — re-issue attempt ${payment.attempt ?? 2} (attempt ${(payment.attempt ?? 2) - 1} ${previous.outboundPaymentId} ${previous.status})` : "";
}

/**
 * Settles a posted payout on the claim: status `paid` (unless already closed), a reversal finding remediated by a
 * re-issue, and the payment confirmation sent once for this payout. Used by the step and by the payout webhook.
 */
export async function completePostedPayout(ctx: AgentContext, note = ""): Promise<StepOutcome> {
  const claim = ctx.claim;
  const payment = claim.payment;
  if (!payment || payment.status !== "posted") throw new Error("invariant: completePostedPayout requires a posted payout on file");
  if (claim.status !== "closed") claim.status = "paid";
  await remediateReversal(ctx, payment);
  if (!paymentConfirmationSent(claim, payment)) await sendCommunication(ctx, "payment_confirmation");
  return {
    status: "completed",
    summary: `Paid ${formatCents(payment.amountCents)} via Stripe Global Payouts (${payment.outboundPaymentId}, posted)${attemptNote(payment)}${note}`,
    mode: payment.mode,
  };
}

/* ───────────────────────────── Rail calls ───────────────────────────── */

async function createPayment(ctx: AgentContext, rail: PaymentRail, amountCents: number, previous?: PaymentRecord): Promise<PaymentRecord | { error: string }> {
  const claim = ctx.claim;
  const payee = await resolvePayee(ctx);
  if (!payee) return { error: "No payee name and email on file for the claimant; the payout recipient cannot be set up" };

  const recipient = await rail.ensureRecipient({ claimId: claim.id, displayName: payee.displayName, email: payee.email });
  await ctx.audit({
    action: "payment.recipient.ensured",
    category: "payment",
    mode: recipient.mode,
    detail: { recipientId: recipient.recipientId, payoutMethodId: recipient.payoutMethodId, provider: rail.provider },
  });

  const attempt = previous ? (previous.attempt ?? 1) + 1 : 1;
  const idempotencyKey = payoutIdempotencyKey(claim.id, attempt);
  const created = await rail.createPayout({
    claimId: claim.id,
    recipientId: recipient.recipientId,
    payoutMethodId: recipient.payoutMethodId,
    amountCents,
    currency: "usd",
    description: `Claim ${claim.id} settlement`,
    idempotencyKey,
    statementDescriptor: STATEMENT_DESCRIPTOR,
  });
  const at = ctx.now().toISOString();
  const payment: PaymentRecord = {
    rail: "stripe_global_payouts",
    mode: created.mode,
    recipientId: recipient.recipientId,
    payoutMethodId: recipient.payoutMethodId,
    outboundPaymentId: created.outboundPaymentId,
    amountCents,
    currency: "usd",
    status: created.status,
    idempotencyKey,
    createdAt: at,
    updatedAt: at,
    ...(created.failureReason ? { failureReason: created.failureReason } : {}),
    statementDescriptor: STATEMENT_DESCRIPTOR,
    attempt,
    ...(previous
      ? {
          previousAttempts: [
            ...(previous.previousAttempts ?? []),
            {
              outboundPaymentId: previous.outboundPaymentId,
              status: previous.status,
              ...(previous.failureReason ? { failureReason: previous.failureReason } : {}),
              idempotencyKey: previous.idempotencyKey,
              updatedAt: previous.updatedAt,
            },
          ],
        }
      : {}),
  };
  // On the claim before polling, so a poll failure (or crash) leaves the payout reference on file.
  claim.payment = payment;
  const decision = claim.decision;
  await ctx.audit({
    action: "payment.created",
    category: "payment",
    mode: created.mode,
    detail: {
      outboundPaymentId: created.outboundPaymentId,
      amountCents,
      currency: "usd",
      status: created.status,
      idempotencyKey,
      attempt,
      recipientId: recipient.recipientId,
      control: PAY_AFTER_DECISION_CONTROL,
      decisionOutcome: decision?.outcome,
      decidedAt: decision?.decidedAt,
      decidedBy: decision?.decidedBy.id,
    },
  });
  if (previous) {
    await ctx.audit({
      action: "payment.reissued",
      category: "payment",
      mode: created.mode,
      detail: {
        attempt,
        outboundPaymentId: created.outboundPaymentId,
        idempotencyKey,
        amountCents,
        previousOutboundPaymentId: previous.outboundPaymentId,
        previousStatus: previous.status,
        previousIdempotencyKey: previous.idempotencyKey,
        previousFailureReason: previous.failureReason,
        control: PAY_AFTER_DECISION_CONTROL,
      },
    });
  }
  return payment;
}

/** Polls the payout once; a poll error leaves the recorded status in place (the webhook reconciles later). */
async function pollPayment(ctx: AgentContext, rail: PaymentRail, payment: PaymentRecord): Promise<string | undefined> {
  const from = payment.status;
  try {
    const result = await rail.getPayout(payment.outboundPaymentId);
    applyPayoutResult(payment, result, ctx.now().toISOString());
    await ctx.audit({
      action: "payment.status",
      category: "payment",
      mode: result.mode,
      detail: { outboundPaymentId: payment.outboundPaymentId, from, status: payment.status, failureReason: payment.failureReason },
    });
    return undefined;
  } catch (err) {
    const pollError = errorMessage(err);
    await ctx.audit({
      action: "payment.status",
      category: "payment",
      mode: rail.mode,
      detail: { outboundPaymentId: payment.outboundPaymentId, from, status: payment.status, pollError },
    });
    return pollError;
  }
}

/* ───────────────────────────── The step ───────────────────────────── */

async function runPayment(ctx: AgentContext): Promise<StepOutcome> {
  const claim = ctx.claim;
  const rail = ctx.integrations.payments;

  const gate = paymentEligibility(claim);
  if (!gate.eligible) {
    if (gate.outcome === "failed" || !claim.decision) {
      await ctx.audit({ action: "payment.blocked", category: "payment", mode: "system", detail: { control: PAY_AFTER_DECISION_CONTROL, reason: gate.reason } });
    }
    return gate.outcome === "failed" ? { status: "failed", summary: gate.reason, mode: "system", error: gate.reason } : { status: "skipped", summary: gate.reason, mode: "system" };
  }

  let payment = claim.payment;
  // A failed / returned / canceled payout on file is never re-polled into success: it is re-issued as a new attempt.
  const reissueOf = payment && isTerminalFailure(payment.status) ? payment : undefined;
  if (reissueOf) payment = undefined;
  const resumed = payment !== undefined;
  if (payment && payment.amountCents !== gate.amountCents) {
    const error = `Payment ${payment.outboundPaymentId} on file is for ${formatCents(payment.amountCents)} but the decision is ${formatCents(gate.amountCents)}; manual reconciliation required`;
    return { status: "failed", summary: error, mode: payment.mode, error };
  }
  if (!payment) {
    const created = await createPayment(ctx, rail, gate.amountCents, reissueOf);
    if ("error" in created) return { status: "failed", summary: created.error, mode: "system", error: created.error };
    payment = created;
  }

  const pollError = await pollPayment(ctx, rail, payment);

  if (isTerminalFailure(payment.status)) {
    const reason = recordPayoutFailure(claim, payment, ctx.now().toISOString());
    const error = `Payout ${payment.outboundPaymentId} ${payment.status}: ${reason}`;
    return { status: "failed", summary: `Payout of ${formatCents(payment.amountCents)} ${payment.status} (${payment.outboundPaymentId})${attemptNote(payment)}`, mode: payment.mode, error };
  }

  if (payment.status === "processing") {
    // Not settled: the claim stays approved and the run waits here — it must not close or attest on money in flight.
    const poll = pollError ? `; status poll failed (${pollError})` : "";
    return {
      status: "waiting",
      summary: `${SETTLEMENT_PENDING} — ${formatCents(payment.amountCents)} issued via Stripe Global Payouts (${payment.outboundPaymentId}, processing)${attemptNote(payment)}${poll}`,
      mode: payment.mode,
    };
  }

  return completePostedPayout(ctx, resumed ? " [re-polled existing payout]" : "");
}

export const paymentStep: StepHandler = {
  step: "payment",
  agent: PAYMENT_STEP_AGENT,
  run: runPayment,
};
