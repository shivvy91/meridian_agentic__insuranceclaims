import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentContext } from "@/core/agent";
import { loadConfig } from "@/core/config";
import { getDatabase, type Database } from "@/core/db";
import type { Integrations, PaymentRail, PayoutResult } from "@/core/integrations";
import { createLedger, type AuditLedger } from "@/core/ledger";
import { createLlmClient } from "@/core/llm";
import { createPolicyRepository } from "@/core/policy-repo";
import { initComplianceState } from "@/core/regulatory";
import type { ClaimRecord, CommunicationKind, CommunicationRecord, ProcessCharter } from "@/core/types";
import { StripeConfigError, createLivePaymentRail, createMockPaymentRail, type StripeMockObject } from "@/integrations/stripe";

// The comms agent is another module; stand in for it, honouring its contract (push the record onto the claim;
// a payment confirmation cites the payout reference).
const comms = vi.hoisted(() => ({
  calls: [] as { kind: CommunicationKind; paymentStatus?: string; outboundPaymentId?: string }[],
}));
vi.mock("@/agents/comms", () => ({
  sendCommunication: vi.fn(async (ctx: AgentContext, kind: CommunicationKind): Promise<CommunicationRecord> => {
    comms.calls.push({ kind, paymentStatus: ctx.claim.payment?.status, outboundPaymentId: ctx.claim.payment?.outboundPaymentId });
    const record: CommunicationRecord = {
      id: `com_${ctx.claim.communications.length + 1}`,
      claimId: ctx.claim.id,
      kind,
      to: "dana.whitfield@example.com",
      from: "claims@test.example",
      subject: kind,
      bodyText: kind === "payment_confirmation" ? `Payment reference ${ctx.claim.payment?.outboundPaymentId ?? ""}` : "",
      bodyHtml: "",
      sentAt: ctx.now().toISOString(),
      provider: "outbox",
      providerMessageId: "msg_1",
      mode: "mock",
      regulatoryRefs: [],
      generatedBy: "simulated",
    };
    ctx.claim.communications.push(record);
    return record;
  }),
}));

const {
  PAYOUT_REVERSED_AFTER_CLOSE,
  PAY_AFTER_DECISION_CONTROL,
  SETTLEMENT_PENDING,
  STATEMENT_DESCRIPTOR,
  completePostedPayout,
  paymentConfirmationSent,
  paymentEligibility,
  paymentStep,
  payoutIdempotencyKey,
  resolvePayee,
} = await import("@/agents/payment");

const NOW = new Date("2026-11-29T15:00:00.000Z");
const ISO = NOW.toISOString();
const CLAIM_ID = "CLM-2026-000042";

/* ───────────────────────────── Fixtures ───────────────────────────── */

function baseClaim(): ClaimRecord {
  return {
    id: CLAIM_ID,
    createdAt: ISO,
    updatedAt: ISO,
    status: "approved",
    submission: {
      channel: "web",
      receivedAt: ISO,
      narrative: "Rear-ended at a red light.",
      claimantName: "Dana Whitfield",
      claimantEmail: "dana.whitfield@example.com",
      policyNumber: "AUTO-TX-100245",
      estimatedLossCents: 318_000,
    },
    intake: {
      claimant: { name: "Dana Whitfield", email: "dana.whitfield@example.com", role: "insured" },
      policyNumber: "AUTO-TX-100245",
      lineOfBusiness: "auto",
      lossType: "collision",
      summary: "Rear-end collision",
      damagedItems: [],
      estimatedLossCents: 318_000,
      injuriesReported: false,
      missingInformation: [],
      completenessScore: 1,
      confidence: 0.95,
      extractedAt: ISO,
      mode: "simulated",
    },
    verification: {
      policyFound: true,
      policyInForceAtLoss: true,
      coverageMatched: { code: "COLL", name: "Collision", limitCents: 3_500_000, deductibleCents: 50_000 },
      covered: true,
      exclusionsTriggered: [],
      fraudSignals: [],
      fraudScore: 0,
      documentChecks: [],
      proofOfLossComplete: true,
      recommendedReserveCents: 268_000,
      recommendedPayoutCents: 268_000,
      recommendation: "approve",
      rationale: "Covered collision.",
      confidence: 0.9,
      verifiedAt: ISO,
      mode: "simulated",
    },
    grades: [],
    decision: { outcome: "approved", payoutCents: 268_000, decidedAt: ISO, decidedBy: { type: "system", id: "straight-through-policy" } },
    crm: { participantIds: [], claimItemIds: [], claimCoverageIds: [], warnings: [] },
    communications: [],
    compliance: initComplianceState({ notificationAt: ISO, jurisdiction: "TX" }),
    run: { charterVersion: "1.0.0", steps: [], trace: [] },
  };
}

const STUB_CHARTER: ProcessCharter = { id: "charter", version: "1.0.0", name: "test", description: "", nodes: [], edges: [], updatedAt: ISO, changelog: [] };

interface Harness {
  ctx: AgentContext;
  db: Database;
  ledger: AuditLedger;
  rail: SpiedRail;
}

type SpiedRail = PaymentRail & {
  ensureRecipient: ReturnType<typeof vi.fn<PaymentRail["ensureRecipient"]>>;
  createPayout: ReturnType<typeof vi.fn<PaymentRail["createPayout"]>>;
  getPayout: ReturnType<typeof vi.fn<PaymentRail["getPayout"]>>;
};

function spy(inner: PaymentRail): SpiedRail {
  return {
    mode: inner.mode,
    provider: inner.provider,
    ensureRecipient: vi.fn<PaymentRail["ensureRecipient"]>((i) => inner.ensureRecipient(i)),
    createPayout: vi.fn<PaymentRail["createPayout"]>((i) => inner.createPayout(i)),
    getPayout: vi.fn<PaymentRail["getPayout"]>((id) => inner.getPayout(id)),
  };
}

function unusedIntegrations(payments: PaymentRail): Integrations {
  const unused = (what: string) => () => Promise.reject(new Error(`${what} is not used by the payment step`));
  return {
    payments,
    crm: { mode: "mock", describeFields: unused("crm"), create: unused("crm"), update: unused("crm"), upsertByExternalId: unused("crm"), findOne: unused("crm"), list: unused("crm") },
    email: { mode: "mock", send: unused("email") },
    deploy: { mode: "mock", createDeployment: unused("deploy"), getDeployment: unused("deploy"), listDeployments: unused("deploy") },
  };
}

function harness(opts: { claim?: ClaimRecord; db?: Database; rail?: (db: Database) => PaymentRail } = {}): Harness {
  const db = opts.db ?? getDatabase(mkdtempSync(join(tmpdir(), "meridian-payment-")));
  const ledger = createLedger(db);
  const rail = spy(opts.rail ? opts.rail(db) : createMockPaymentRail(db, { now: () => new Date(NOW) }));
  const config = loadConfig();
  const ctx: AgentContext = {
    claim: opts.claim ?? baseClaim(),
    step: "payment",
    agent: "payment-agent",
    now: () => new Date(NOW),
    config,
    db,
    llm: createLlmClient(config),
    integrations: unusedIntegrations(rail),
    ledger,
    policies: createPolicyRepository(),
    charter: STUB_CHARTER,
    audit: (input) =>
      ledger.append({ ts: ISO, claimId: ctx.claim.id, step: "payment", actor: { type: "agent", id: "payment-agent" }, action: input.action, category: input.category, mode: input.mode, detail: input.detail ?? {}, regulatoryRefs: input.regulatoryRefs }),
  };
  return { ctx, db, ledger, rail };
}

const actions = async (ledger: AuditLedger) => (await ledger.list({ claimId: CLAIM_ID })).map((e) => e.action);
const outboundPayments = async (db: Database) => (await db.collection<StripeMockObject>("stripe_objects").list()).filter((o) => o.object === "v2.money_management.outbound_payment");

function expectRailUntouched(rail: SpiedRail) {
  expect(rail.ensureRecipient).not.toHaveBeenCalled();
  expect(rail.createPayout).not.toHaveBeenCalled();
  expect(rail.getPayout).not.toHaveBeenCalled();
}

beforeEach(() => {
  comms.calls.length = 0;
});

/* ───────────────────────────── Tests ───────────────────────────── */

describe("paymentStep — approved claim", () => {
  it("is the payment-agent's handler for the payment step", () => {
    expect(paymentStep).toMatchObject({ step: "payment", agent: "payment-agent" });
    expect(payoutIdempotencyKey("CLM-2026-000001")).toBe("CLM-2026-000001:payout:v1");
    expect(payoutIdempotencyKey("CLM-2026-000001", 3)).toBe("CLM-2026-000001:payout:v3");
  });

  it("pays the decision amount once, posts, marks the claim paid, and confirms to the claimant", async () => {
    const h = harness();
    const outcome = await paymentStep.run(h.ctx);

    expect(outcome).toMatchObject({ status: "completed", mode: "mock" });
    expect(outcome.summary).toContain("Paid $2,680.00");
    expect(h.rail.createPayout).toHaveBeenCalledTimes(1);
    expect(h.rail.createPayout.mock.calls[0][0]).toMatchObject({
      claimId: CLAIM_ID,
      amountCents: 268_000,
      currency: "usd",
      idempotencyKey: `${CLAIM_ID}:payout:v1`,
      statementDescriptor: "MERIDIAN CLM",
    });
    expect(h.rail.getPayout).toHaveBeenCalledTimes(1);
    expect(h.ctx.claim.payment).toEqual({
      rail: "stripe_global_payouts",
      mode: "mock",
      recipientId: expect.stringMatching(/^acct_mock_/),
      payoutMethodId: expect.stringMatching(/^usba_mock_/),
      outboundPaymentId: expect.stringMatching(/^obp_mock_/),
      amountCents: 268_000,
      currency: "usd",
      status: "posted",
      idempotencyKey: `${CLAIM_ID}:payout:v1`,
      createdAt: ISO,
      updatedAt: ISO,
      statementDescriptor: STATEMENT_DESCRIPTOR,
      attempt: 1,
    });
    expect(h.ctx.claim.status).toBe("paid");
    expect(comms.calls).toEqual([{ kind: "payment_confirmation", paymentStatus: "posted", outboundPaymentId: h.ctx.claim.payment?.outboundPaymentId }]);
    expect(await actions(h.ledger)).toEqual(["payment.recipient.ensured", "payment.created", "payment.status"]);
  });

  it("audits the payment with decision evidence for CTRL-PAY-AFTER-DECISION and no payee PII", async () => {
    const h = harness();
    await paymentStep.run(h.ctx);
    const events = await h.ledger.list({ claimId: CLAIM_ID });
    const created = events.find((e) => e.action === "payment.created");
    expect(created).toMatchObject({
      category: "payment",
      mode: "mock",
      detail: { amountCents: 268_000, idempotencyKey: `${CLAIM_ID}:payout:v1`, control: PAY_AFTER_DECISION_CONTROL, decisionOutcome: "approved", decidedBy: "straight-through-policy" },
    });
    expect(events.find((e) => e.action === "payment.status")?.detail).toMatchObject({ from: "processing", status: "posted" });
    expect(JSON.stringify(events)).not.toContain("dana.whitfield");
  });

  it("is idempotent on retry: re-polls the existing payout, never creates another or re-sends the letter", async () => {
    const h = harness();
    await paymentStep.run(h.ctx);
    const first = structuredClone(h.ctx.claim.payment);
    h.rail.createPayout.mockClear();
    h.rail.ensureRecipient.mockClear();
    h.rail.getPayout.mockClear();

    const again = await paymentStep.run(h.ctx);
    expect(again.status).toBe("completed");
    expect(again.summary).toContain("re-polled existing payout");
    expect(h.rail.ensureRecipient).not.toHaveBeenCalled();
    expect(h.rail.createPayout).not.toHaveBeenCalled();
    expect(h.rail.getPayout).toHaveBeenCalledWith(first?.outboundPaymentId);
    expect(h.ctx.claim.payment?.outboundPaymentId).toBe(first?.outboundPaymentId);
    expect(comms.calls).toHaveLength(1);
    expect(await outboundPayments(h.db)).toHaveLength(1);
  });

  it("survives a crash between payout creation and persisting the claim (idempotency-key replay)", async () => {
    const h = harness();
    await paymentStep.run(h.ctx);
    const paidId = h.ctx.claim.payment?.outboundPaymentId;

    // The claim draft was lost: no payment, no letter on file — but the rail already has the payout.
    const retry = harness({ db: h.db, claim: baseClaim() });
    const outcome = await paymentStep.run(retry.ctx);
    expect(outcome.status).toBe("completed");
    expect(retry.ctx.claim.payment?.outboundPaymentId).toBe(paidId);
    expect(await outboundPayments(h.db)).toHaveLength(1);
  });

  it("uses an adjusted human decision amount, not the recommendation", async () => {
    const claim = baseClaim();
    claim.decision = { outcome: "approved", payoutCents: 200_000, decidedAt: ISO, decidedBy: { type: "human", id: "adjuster.lee" } };
    const h = harness({ claim });
    await paymentStep.run(h.ctx);
    expect(h.ctx.claim.payment?.amountCents).toBe(200_000);
    expect((await outboundPayments(h.db))[0]).toMatchObject({ amount: { value: 200_000 } });
  });
});

describe("paymentStep — CTRL-PAY-AFTER-DECISION", () => {
  it("never pays a denied claim (even one carrying a stray payout amount)", async () => {
    const claim = baseClaim();
    claim.status = "denied";
    claim.decision = { outcome: "denied", payoutCents: 268_000, provision: "PAP Part D — Exclusion 6 (racing)", decidedAt: ISO, decidedBy: { type: "human", id: "a" } };
    const h = harness({ claim });
    const outcome = await paymentStep.run(h.ctx);
    expect(outcome).toMatchObject({ status: "skipped", mode: "system" });
    expect(h.ctx.claim.payment).toBeUndefined();
    expectRailUntouched(h.rail);
    expect(comms.calls).toHaveLength(0);
    expect(await outboundPayments(h.db)).toHaveLength(0);
  });

  it("never pays an undecided claim, even when verification recommends approval — and audits the block", async () => {
    const claim = baseClaim();
    delete claim.decision;
    claim.status = "awaiting_human";
    const h = harness({ claim });
    const outcome = await paymentStep.run(h.ctx);
    expect(outcome.status).toBe("skipped");
    expect(outcome.summary).toContain(PAY_AFTER_DECISION_CONTROL);
    expect(h.ctx.claim.payment).toBeUndefined();
    expect(h.ctx.claim.status).toBe("awaiting_human");
    expectRailUntouched(h.rail);
    const blocked = (await h.ledger.list({ claimId: CLAIM_ID })).find((e) => e.action === "payment.blocked");
    expect(blocked).toMatchObject({ category: "payment", detail: { control: PAY_AFTER_DECISION_CONTROL } });
  });

  it("skips an approval of $0.00", async () => {
    const claim = baseClaim();
    claim.decision = { outcome: "approved", payoutCents: 0, decidedAt: ISO, decidedBy: { type: "human", id: "a" } };
    const h = harness({ claim });
    expect(await paymentStep.run(h.ctx)).toMatchObject({ status: "skipped" });
    expectRailUntouched(h.rail);
  });

  it.each([
    ["fractional cents", 100.5],
    ["negative", -1],
    ["NaN", Number.NaN],
  ])("fails (and pays nothing) for a %s payout", async (_label, payoutCents) => {
    const claim = baseClaim();
    claim.decision = { outcome: "approved", payoutCents, decidedAt: ISO, decidedBy: { type: "human", id: "a" } };
    const h = harness({ claim });
    const outcome = await paymentStep.run(h.ctx);
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain("refusing to disburse");
    expectRailUntouched(h.rail);
  });

  it("fails rather than pay above the matched coverage limit", async () => {
    const claim = baseClaim();
    claim.decision = { outcome: "approved", payoutCents: 3_500_001, decidedAt: ISO, decidedBy: { type: "human", id: "a" } };
    const h = harness({ claim });
    const outcome = await paymentStep.run(h.ctx);
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain("exceeds the Collision limit of $35,000.00");
    expectRailUntouched(h.rail);
    expect(await actions(h.ledger)).toEqual(["payment.blocked"]);
  });

  it("paymentEligibility is pure and explains each outcome", () => {
    const claim = baseClaim();
    expect(paymentEligibility(claim)).toEqual({ eligible: true, amountCents: 268_000 });
    expect(paymentEligibility({ ...claim, decision: undefined })).toMatchObject({ eligible: false, outcome: "skipped" });
    expect(paymentEligibility({ ...claim, decision: { ...claim.decision!, outcome: "denied" } })).toMatchObject({ eligible: false, outcome: "skipped", reason: "Claim denied — no payment is due" });
    expect(paymentEligibility({ ...claim, verification: undefined, decision: { ...claim.decision!, payoutCents: 99_999_999 } })).toEqual({ eligible: true, amountCents: 99_999_999 });
  });
});

describe("paymentStep — payout failures", () => {
  function failingClaim(): ClaimRecord {
    const claim = baseClaim();
    claim.intake!.claimant.email = "dana+fail@example.com";
    return claim;
  }

  it("fails the step with the provider reason, records a finding, and sends no confirmation", async () => {
    const h = harness({ claim: failingClaim() });
    const outcome = await paymentStep.run(h.ctx);
    expect(outcome).toMatchObject({ status: "failed", mode: "mock" });
    expect(outcome.error).toContain("payout_method_declined");
    expect(h.ctx.claim.payment).toMatchObject({ status: "failed", failureReason: expect.stringContaining("payout_method_declined") });
    expect(h.ctx.claim.status).toBe("approved");
    expect(h.ctx.claim.compliance.findings).toEqual([expect.objectContaining({ code: "PAYOUT_FAILED", severity: "warning", at: ISO })]);
    expect(h.ctx.claim.compliance.findings[0].detail).toContain(h.ctx.claim.payment?.outboundPaymentId);
    expect(comms.calls).toHaveLength(0);
  });

  // Previously asserted that a retry of a failed payout only re-polled it, which left a failed payout with no exit.
  it("a retry of a failed payout re-issues it: attempt 2, new idempotency key, failed attempt kept, audited", async () => {
    const h = harness({ claim: failingClaim() });
    await paymentStep.run(h.ctx);
    const first = structuredClone(h.ctx.claim.payment!);
    // Ops fixes the payee's bank details (the mock declines any "+fail" address), then advances the claim.
    h.ctx.claim.intake!.claimant.email = "dana.whitfield@example.com";
    h.rail.createPayout.mockClear();

    const outcome = await paymentStep.run(h.ctx);
    expect(outcome.status).toBe("completed");
    expect(outcome.summary).toContain(`re-issue attempt 2 (attempt 1 ${first.outboundPaymentId} failed)`);
    expect(h.rail.createPayout).toHaveBeenCalledTimes(1);
    expect(h.rail.createPayout.mock.calls[0][0]).toMatchObject({ idempotencyKey: `${CLAIM_ID}:payout:v2`, amountCents: 268_000 });
    const payment = h.ctx.claim.payment!;
    expect(payment).toMatchObject({ attempt: 2, idempotencyKey: `${CLAIM_ID}:payout:v2`, status: "posted" });
    expect(payment.outboundPaymentId).not.toBe(first.outboundPaymentId);
    expect(payment.previousAttempts).toEqual([
      { outboundPaymentId: first.outboundPaymentId, status: "failed", failureReason: first.failureReason, idempotencyKey: `${CLAIM_ID}:payout:v1`, updatedAt: first.updatedAt },
    ]);
    expect(h.ctx.claim.status).toBe("paid");
    // One finding for the failed attempt; one confirmation, for the payout that succeeded.
    expect(h.ctx.claim.compliance.findings.map((f) => f.code)).toEqual(["PAYOUT_FAILED"]);
    expect(comms.calls).toEqual([{ kind: "payment_confirmation", paymentStatus: "posted", outboundPaymentId: payment.outboundPaymentId }]);
    expect(await outboundPayments(h.db)).toHaveLength(2);

    const reissued = (await h.ledger.list({ claimId: CLAIM_ID })).find((e) => e.action === "payment.reissued");
    expect(reissued).toMatchObject({
      category: "payment",
      detail: { attempt: 2, outboundPaymentId: payment.outboundPaymentId, idempotencyKey: `${CLAIM_ID}:payout:v2`, previousOutboundPaymentId: first.outboundPaymentId, previousStatus: "failed", control: PAY_AFTER_DECISION_CONTROL },
    });

    // The re-issued payout is now the live one: a further retry only re-polls it.
    h.rail.createPayout.mockClear();
    expect((await paymentStep.run(h.ctx)).summary).toContain("re-polled existing payout");
    expect(h.rail.createPayout).not.toHaveBeenCalled();
    expect(comms.calls).toHaveLength(1);
  });

  it("keeps re-issuing on each retry while the payout keeps failing, numbering every attempt", async () => {
    const h = harness({ claim: failingClaim() });
    await paymentStep.run(h.ctx);
    expect((await paymentStep.run(h.ctx)).status).toBe("failed");
    const outcome = await paymentStep.run(h.ctx);
    expect(outcome.status).toBe("failed");
    expect(h.ctx.claim.payment).toMatchObject({ attempt: 3, idempotencyKey: `${CLAIM_ID}:payout:v3`, status: "failed" });
    expect(h.ctx.claim.payment?.previousAttempts?.map((a) => [a.idempotencyKey, a.status])).toEqual([
      [`${CLAIM_ID}:payout:v1`, "failed"],
      [`${CLAIM_ID}:payout:v2`, "failed"],
    ]);
    expect(h.ctx.claim.compliance.findings.map((f) => f.code)).toEqual(["PAYOUT_FAILED", "PAYOUT_FAILED", "PAYOUT_FAILED"]);
    expect(comms.calls).toHaveLength(0);
  });

  it("a re-issue that crashed before the claim was saved replays the same attempt (never pays twice)", async () => {
    const h = harness({ claim: failingClaim() });
    await paymentStep.run(h.ctx);
    const failedFile = structuredClone(h.ctx.claim);
    failedFile.intake!.claimant.email = "dana.whitfield@example.com";
    const first = harness({ db: h.db, claim: structuredClone(failedFile) });
    await paymentStep.run(first.ctx);
    // The draft with attempt 2 was lost; the claim file still shows the failed attempt 1.
    const retry = harness({ db: h.db, claim: structuredClone(failedFile) });
    await paymentStep.run(retry.ctx);
    expect(retry.ctx.claim.payment?.outboundPaymentId).toBe(first.ctx.claim.payment?.outboundPaymentId);
    expect(retry.ctx.claim.payment?.idempotencyKey).toBe(`${CLAIM_ID}:payout:v2`);
    expect(await outboundPayments(h.db)).toHaveLength(2);
  });

  it("re-issues a payout returned after it posted, confirms the new payout, and remediates the reversal finding", async () => {
    const h = harness();
    await paymentStep.run(h.ctx);
    const first = structuredClone(h.ctx.claim.payment!);
    // The bank returned it after close (applyPayoutUpdate's effect on the claim file).
    h.ctx.claim.payment = { ...h.ctx.claim.payment!, status: "returned", failureReason: "account_closed" };
    h.ctx.claim.status = "approved";
    h.ctx.claim.compliance.findings.push({ code: PAYOUT_REVERSED_AFTER_CLOSE, severity: "critical", detail: "Returned after close.", at: ISO });

    const outcome = await paymentStep.run(h.ctx);
    expect(outcome.status).toBe("completed");
    const payment = h.ctx.claim.payment!;
    expect(payment).toMatchObject({ attempt: 2, idempotencyKey: `${CLAIM_ID}:payout:v2`, status: "posted" });
    expect(payment.previousAttempts).toEqual([{ outboundPaymentId: first.outboundPaymentId, status: "returned", failureReason: "account_closed", idempotencyKey: `${CLAIM_ID}:payout:v1`, updatedAt: first.updatedAt }]);
    // A second confirmation — for the payout that actually reached the claimant.
    expect(comms.calls.map((c) => c.outboundPaymentId)).toEqual([first.outboundPaymentId, payment.outboundPaymentId]);
    const reversal = h.ctx.claim.compliance.findings.find((f) => f.code === PAYOUT_REVERSED_AFTER_CLOSE);
    expect(reversal).toMatchObject({ severity: "warning" });
    expect(reversal?.detail).toContain(`re-issued as attempt 2 (${payment.outboundPaymentId}), posted`);
    expect((await h.ledger.list({ claimId: CLAIM_ID })).filter((e) => e.action === "compliance.finding_remediated")).toHaveLength(1);
  });
  it("refuses to proceed when the payment on file does not match the decision amount", async () => {
    const h = harness();
    await paymentStep.run(h.ctx);
    h.ctx.claim.decision = { ...h.ctx.claim.decision!, payoutCents: 300_000 };
    h.rail.getPayout.mockClear();
    const outcome = await paymentStep.run(h.ctx);
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain("manual reconciliation required");
    expect(h.rail.getPayout).not.toHaveBeenCalled();
  });
});

describe("paymentStep — in-flight payouts", () => {
  /** The mock rail, except that retrieving a payout is answered by `poll`. */
  const processingRail = (poll: (id: string) => Promise<PayoutResult>) => (db: Database): PaymentRail => {
    const inner = createMockPaymentRail(db, { now: () => new Date(NOW) });
    return { mode: inner.mode, provider: inner.provider, ensureRecipient: (i) => inner.ensureRecipient(i), createPayout: (i) => inner.createPayout(i), getPayout: poll };
  };

  // Previously asserted that a still-processing payout completed the step (so the claim closed and attested on
  // money in flight, and the confirmation went out for a payout that could still fail).
  it("waits while the payout is processing: claim stays approved, no confirmation yet", async () => {
    const h = harness({ rail: processingRail(async (id) => ({ outboundPaymentId: id, status: "processing", createdAt: ISO, mode: "mock" })) });
    const outcome = await paymentStep.run(h.ctx);
    expect(outcome).toMatchObject({ status: "waiting", mode: "mock" });
    expect(outcome.summary).toContain(SETTLEMENT_PENDING);
    expect(outcome.summary).toContain("$2,680.00");
    expect(h.ctx.claim.status).toBe("approved");
    expect(h.ctx.claim.payment?.status).toBe("processing");
    expect(comms.calls).toEqual([]);
  });

  it("a re-poll of a processing payout never creates another; it completes (and confirms once) when it posts", async () => {
    let status: "processing" | "posted" = "processing";
    const h = harness({ rail: processingRail(async (id) => ({ outboundPaymentId: id, status, createdAt: ISO, mode: "mock" })) });
    expect((await paymentStep.run(h.ctx)).status).toBe("waiting");
    expect((await paymentStep.run(h.ctx)).status).toBe("waiting");
    status = "posted";
    const done = await paymentStep.run(h.ctx);
    expect(done.status).toBe("completed");
    expect(done.summary).toContain("re-polled existing payout");
    expect(h.rail.createPayout).toHaveBeenCalledTimes(1);
    expect(h.ctx.claim.status).toBe("paid");
    expect(comms.calls).toEqual([expect.objectContaining({ kind: "payment_confirmation", paymentStatus: "posted" })]);
  });

  it("never regresses a payout the webhook already posted when a poll reads a stale processing", async () => {
    const h = harness({ rail: processingRail(async (id) => ({ outboundPaymentId: id, status: "processing", createdAt: ISO, mode: "mock" })) });
    await paymentStep.run(h.ctx);
    h.ctx.claim.payment!.status = "posted";
    const outcome = await paymentStep.run(h.ctx);
    expect(outcome.status).toBe("completed");
    expect(h.ctx.claim.payment?.status).toBe("posted");
  });

  it("keeps the payout on file and waits when the status poll errors", async () => {
    const h = harness({ rail: processingRail(() => Promise.reject(new Error("socket hang up"))) });
    const outcome = await paymentStep.run(h.ctx);
    expect(outcome.status).toBe("waiting");
    expect(outcome.summary).toContain("status poll failed (socket hang up)");
    expect(h.ctx.claim.payment).toMatchObject({ status: "processing", outboundPaymentId: expect.stringMatching(/^obp_mock_/) });
    const status = (await h.ledger.list({ claimId: CLAIM_ID })).find((e) => e.action === "payment.status");
    expect(status?.detail).toMatchObject({ pollError: "socket hang up", status: "processing" });
  });
});

describe("completePostedPayout / paymentConfirmationSent (shared with the payout webhook)", () => {
  it("marks the claim paid, confirms once per payout, and refuses a payout that has not posted", async () => {
    const h = harness();
    await paymentStep.run(h.ctx);
    expect(paymentConfirmationSent(h.ctx.claim, h.ctx.claim.payment!)).toBe(true);
    const again = await completePostedPayout(h.ctx, " — via webhook");
    expect(again).toMatchObject({ status: "completed", mode: "mock" });
    expect(again.summary).toMatch(/^Paid \$2,680\.00 via Stripe Global Payouts \(obp_mock_\w+, posted\) — via webhook$/);
    expect(comms.calls).toHaveLength(1);

    // A later attempt needs its own confirmation (matched by the payout reference the letter cites).
    const reissued = { ...h.ctx.claim.payment!, outboundPaymentId: "obp_mock_SECOND", attempt: 2, previousAttempts: [{ outboundPaymentId: "obp_x", status: "returned" as const, idempotencyKey: "k1", updatedAt: ISO }] };
    expect(paymentConfirmationSent(h.ctx.claim, reissued)).toBe(false);

    h.ctx.claim.payment = { ...h.ctx.claim.payment!, status: "processing" };
    await expect(completePostedPayout(h.ctx)).rejects.toThrow(/requires a posted payout/);
  });
});

describe("paymentStep — payee and live mode", () => {
  it("falls back to the policy holder for a first-party claimant with no email on the claim", async () => {
    const claim = baseClaim();
    delete claim.intake!.claimant.email;
    delete claim.submission.claimantEmail;
    const h = harness({ claim });
    expect(await resolvePayee(h.ctx)).toEqual({ displayName: "Dana Whitfield", email: "dana.whitfield@example.com" });
    expect((await paymentStep.run(h.ctx)).status).toBe("completed");
  });

  it("does not pay a third-party claimant at the insured's address", async () => {
    const claim = baseClaim();
    claim.intake!.claimant = { name: "Third Party", role: "third_party" };
    delete claim.submission.claimantEmail;
    const h = harness({ claim });
    const outcome = await paymentStep.run(h.ctx);
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain("No payee");
    expectRailUntouched(h.rail);
  });

  it("propagates a clear live-mode onboarding error without recording a payment", async () => {
    const config = loadConfig().stripe;
    const fetchSpy = vi.fn<typeof fetch>();
    const h = harness({ rail: () => createLivePaymentRail({ ...config, live: true, secretKey: "sk_test_x", apiVersion: "2026-01-28.preview" }, { fetch: fetchSpy }) });
    await expect(paymentStep.run(h.ctx)).rejects.toBeInstanceOf(StripeConfigError);
    expect(h.ctx.claim.payment).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("runs against the live adapter (fake fetch) and records mode live", async () => {
    const config = loadConfig().stripe;
    const bodies: unknown[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      const status = init?.method === "POST" ? "processing" : "posted";
      return new Response(JSON.stringify({ id: "obp_test_61Live", status, created: ISO }), { status: 200 });
    });
    const live = {
      ...config,
      live: true,
      secretKey: "sk_test_x",
      apiVersion: "2026-01-28.preview",
      financialAccountId: "fa_test_1",
      defaultRecipientId: "acct_test_1",
      defaultPayoutMethodId: "usba_test_1",
    };
    const h = harness({ rail: () => createLivePaymentRail(live, { fetch: fetchImpl }) });
    const outcome = await paymentStep.run(h.ctx);
    expect(outcome).toMatchObject({ status: "completed", mode: "live" });
    expect(h.ctx.claim.payment).toMatchObject({ mode: "live", outboundPaymentId: "obp_test_61Live", recipientId: "acct_test_1", status: "posted" });
    expect(h.ctx.claim.status).toBe("paid");
    expect(bodies).toEqual([expect.objectContaining({ amount: { value: 268_000, currency: "usd" }, to: { recipient: "acct_test_1", payout_method: "usba_test_1", currency: "usd" } })]);
    expect((await h.ledger.list({ claimId: CLAIM_ID })).every((e) => e.mode === "live")).toBe(true);
  });
});
