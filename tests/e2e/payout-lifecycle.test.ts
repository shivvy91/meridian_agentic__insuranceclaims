/**
 * End-to-end through the REAL agents (simulated LLM, mock integrations): the payout lifecycle after approval,
 * the payee gate on straight-through, the §7B "more time needed" notice, and the reviewer guards on approvals.
 *
 * The Stripe sandbox settles a payout on its first poll; to exercise live-ACH behaviour the rail is wrapped so a
 * test can hold payouts in `processing` or fail the next poll. Each test runs on its own data dir (a second claim
 * on the same policy would be a duplicate-claim signal).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Integrations, PaymentRail } from "@/core/integrations";

const rail = vi.hoisted(() => ({ hold: false, failNext: 0, created: [] as string[] }));

vi.mock("@/integrations", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/integrations")>();
  return {
    ...actual,
    createIntegrations: (...args: Parameters<typeof actual.createIntegrations>): Integrations => {
      const integrations = actual.createIntegrations(...args);
      const inner = integrations.payments;
      const payments: PaymentRail = {
        mode: inner.mode,
        provider: inner.provider,
        ensureRecipient: (input) => inner.ensureRecipient(input),
        createPayout: async (input) => {
          rail.created.push(input.idempotencyKey);
          return inner.createPayout(input);
        },
        getPayout: async (id) => {
          if (rail.failNext > 0) {
            rail.failNext -= 1;
            return { outboundPaymentId: id, status: "failed", failureReason: "Stripe reported the outbound payment failed: payout method declined (payout_method_declined)", createdAt: new Date().toISOString(), mode: "mock" };
          }
          if (rail.hold) return { outboundPaymentId: id, status: "processing", createdAt: new Date().toISOString(), mode: "mock" };
          return inner.getPayout(id);
        },
      };
      return { ...integrations, payments };
    },
  };
});

import { ValidationError } from "@/core/errors";
import { MDL_902 } from "@/core/regulatory";
import { createMeridian, needsSlaMonitoring } from "@/core/runtime";
import type { MeridianService } from "@/core/service";
import type { ClaimRecord, FnolSubmission, StepId } from "@/core/types";
import { getScenario } from "@/data/scenarios";

const DAY = 86_400_000;
const T0 = new Date();

function fresh(): { meridian: MeridianService; travel: (days: number) => Date } {
  let now = T0.getTime();
  const meridian = createMeridian({ now: () => new Date(now) });
  return { meridian, travel: (days) => new Date((now = T0.getTime() + days * DAY)) };
}

const submission = (id: string, overrides: Partial<FnolSubmission> = {}): FnolSubmission => ({ ...getScenario(id)!.buildSubmission(T0), ...overrides });
const step = (c: ClaimRecord, id: StepId) => c.run.steps.find((s) => s.id === id);
const confirmations = (c: ClaimRecord) => c.communications.filter((m) => m.kind === "payment_confirmation");

async function rejection(p: Promise<unknown>): Promise<ValidationError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ValidationError);
  return err as ValidationError;
}

beforeEach(() => {
  rail.hold = false;
  rail.failNext = 0;
  rail.created.length = 0;
});

describe("payee gate — money never moves straight-through to an unverified recipient", () => {
  it("a third-party claimant (stranger's name and email on the insured's policy) waits for a person", async () => {
    const { meridian } = fresh();
    const claim = await meridian.submitClaim(submission("clean-auto", { claimantName: "Mallory Stranger", claimantEmail: "mallory@attacker.example", claimantPhone: undefined }));
    expect(claim.intake?.claimant.role).toBe("third_party");
    expect(claim.status).toBe("awaiting_human");
    expect(claim.review?.straightThrough).toBeUndefined();
    expect(claim.decision).toBeUndefined();
    expect(claim.payment).toBeUndefined();
    expect(rail.created).toEqual([]);
    // Whichever layer catches it (the assayer's routing or the gate's override), the reason names the payee problem.
    expect(claim.review?.reasons.join(" ")).toMatch(/third[- ]party|named insured|payee/i);
  });

  it("the insured's name with a different email address waits for a person", async () => {
    const { meridian } = fresh();
    const claim = await meridian.submitClaim(submission("clean-auto", { claimantEmail: "mallory@attacker.example", claimantPhone: undefined }));
    expect(claim.status).toBe("awaiting_human");
    expect(claim.payment).toBeUndefined();
    expect(rail.created).toEqual([]);
    expect(claim.review?.reasons.length).toBeGreaterThan(0);
  });
});

describe("payout still processing (live ACH)", () => {
  it("the claim stays open — approved, unattested, no confirmation — until the posted webhook; then it settles and closes", async () => {
    rail.hold = true;
    const { meridian, travel } = fresh();
    const claim = await meridian.submitClaim(submission("clean-auto"));
    expect(claim.status).toBe("approved");
    expect(step(claim, "payment")).toMatchObject({ status: "waiting" });
    expect(step(claim, "payment")?.summary).toContain("Settlement pending — awaiting payout confirmation");
    expect(step(claim, "crm_settle")?.status).toBe("pending");
    expect(step(claim, "compliance_close")?.status).toBe("pending");
    expect(claim.payment?.status).toBe("processing");
    expect(claim.compliance.attestation).toBeUndefined();
    expect(confirmations(claim)).toEqual([]);
    expect(await meridian.reviewQueue()).toEqual([]);

    // Re-polling a processing payout never pays twice.
    const repolled = await meridian.advance(claim.id);
    expect(repolled.status).toBe("approved");
    expect(rail.created).toEqual([`${claim.id}:payout:v1`]);

    travel(2);
    const settled = await meridian.applyPayoutUpdate(claim.payment!.outboundPaymentId, "posted");
    expect(settled?.status).toBe("closed");
    expect(settled?.payment?.status).toBe("posted");
    expect(settled?.compliance.attestation).toMatchObject({ passed: true, at: new Date(T0.getTime() + 2 * DAY).toISOString() });
    expect(confirmations(settled!)).toHaveLength(1);
    expect(confirmations(settled!)[0].bodyText).toContain(claim.payment!.outboundPaymentId);
    expect(settled?.run.steps.every((s) => s.status === "completed")).toBe(true);
    const types = new Set((await meridian.crmRecords(claim.id)).map((r) => r.sobject));
    expect(types).toContain("ClaimPaymentSummary");
    expect((await meridian.verifyLedger()).ok).toBe(true);
  });

  it("a payout that fails while settling leaves the claim approved with a failed payment step; advance() re-issues it", async () => {
    rail.hold = true;
    const { meridian } = fresh();
    const claim = await meridian.submitClaim(submission("clean-auto"));
    const failed = await meridian.applyPayoutUpdate(claim.payment!.outboundPaymentId, "failed", "Stripe reported the outbound payment failed: account closed (account_closed)");
    expect(failed?.status).toBe("approved");
    expect(step(failed!, "payment")).toMatchObject({ status: "failed", error: expect.stringContaining("account closed") });
    expect(failed?.compliance.attestation).toBeUndefined();

    rail.hold = false;
    const reissued = await meridian.advance(claim.id);
    expect(reissued.status).toBe("closed");
    expect(reissued.payment).toMatchObject({ attempt: 2, idempotencyKey: `${claim.id}:payout:v2`, status: "posted" });
    expect(reissued.payment?.previousAttempts?.map((a) => a.status)).toEqual(["failed"]);
    expect(confirmations(reissued)).toHaveLength(1);
    expect(reissued.compliance.attestation).toMatchObject({ passed: true });
  });
});

describe("failed payout — re-issue is the exit", () => {
  it("a payout that fails on the first poll fails the step; the next advance() pays attempt 2 under a new idempotency key", async () => {
    rail.failNext = 1;
    const { meridian } = fresh();
    const claim = await meridian.submitClaim(submission("clean-auto"));
    expect(step(claim, "payment")).toMatchObject({ status: "failed", error: expect.stringContaining("payout_method_declined") });
    expect(claim.payment).toMatchObject({ status: "failed", attempt: 1 });
    expect(confirmations(claim)).toEqual([]);

    const paid = await meridian.advance(claim.id);
    expect(paid.status).toBe("closed");
    expect(rail.created).toEqual([`${claim.id}:payout:v1`, `${claim.id}:payout:v2`]);
    expect(paid.payment).toMatchObject({ attempt: 2, status: "posted", amountCents: claim.decision?.payoutCents });
    expect(paid.payment?.previousAttempts).toEqual([expect.objectContaining({ outboundPaymentId: claim.payment!.outboundPaymentId, status: "failed", idempotencyKey: `${claim.id}:payout:v1` })]);
    expect(confirmations(paid)).toHaveLength(1);
    const events = await meridian.listAudit({ claimId: claim.id });
    expect(events.filter((e) => e.action === "payment.reissued")).toHaveLength(1);
  });
});

describe("payout returned after the claim closed", () => {
  it("invalidates the attestation and re-opens settlement; re-issue pays attempt 2 under a new key and re-closes with a fresh attestation", async () => {
    const { meridian, travel } = fresh();
    const claim = await meridian.submitClaim(submission("clean-auto"));
    expect(claim.status).toBe("closed");
    expect(claim.compliance.attestation?.passed).toBe(true);
    const first = claim.payment!;

    travel(3);
    const reversed = await meridian.applyPayoutUpdate(first.outboundPaymentId, "returned", "Stripe reported the outbound payment returned: account closed (account_closed)");
    expect(reversed?.status).toBe("approved");
    expect(reversed?.compliance.attestation?.passed).toBe(false);
    const finding = reversed?.compliance.findings.find((f) => f.code === "PAYOUT_REVERSED_AFTER_CLOSE");
    expect(finding).toMatchObject({ severity: "critical", ref: "Process Charter CTRL-PAY-AFTER-DECISION" });
    expect(step(reversed!, "payment")?.status).toBe("failed");
    expect(step(reversed!, "crm_settle")?.status).toBe("pending");
    expect(step(reversed!, "compliance_close")?.status).toBe("pending");
    const actions = (await meridian.listAudit({ claimId: claim.id })).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["payment.status_changed", "step.reopened", "compliance.attestation_invalidated"]));
    // Not "monitored as undecided": the decision letter went out; the claim is approved and owed a re-issue.
    expect(needsSlaMonitoring(reversed!)).toBe(false);

    travel(4);
    const reissued = await meridian.advance(claim.id);
    expect(reissued.status).toBe("closed");
    expect(reissued.payment).toMatchObject({ attempt: 2, idempotencyKey: `${claim.id}:payout:v2`, status: "posted", amountCents: first.amountCents });
    expect(reissued.payment?.outboundPaymentId).not.toBe(first.outboundPaymentId);
    expect(reissued.payment?.previousAttempts).toEqual([
      { outboundPaymentId: first.outboundPaymentId, status: "returned", failureReason: expect.stringContaining("account_closed"), idempotencyKey: `${claim.id}:payout:v1`, updatedAt: expect.any(String) },
    ]);
    expect(rail.created).toEqual([`${claim.id}:payout:v1`, `${claim.id}:payout:v2`]);
    // One confirmation per successful payout: the original, then the re-issue.
    expect(confirmations(reissued).map((m) => m.bodyText.includes(reissued.payment!.outboundPaymentId))).toEqual([false, true]);
    // Re-attested on the re-issue; the reversal stays on file, remediated.
    expect(reissued.compliance.attestation).toMatchObject({ passed: true, at: new Date(T0.getTime() + 4 * DAY).toISOString() });
    expect(reissued.compliance.findings.find((f) => f.code === "PAYOUT_REVERSED_AFTER_CLOSE")?.severity).toBe("warning");
    expect(step(reissued, "compliance_close")?.attempts).toBe(2);
    const summary = (await meridian.crmRecords(claim.id)).find((r) => r.sobject === "ClaimPaymentSummary");
    expect(JSON.stringify(summary?.fields)).toContain(reissued.payment!.outboundPaymentId);
    expect((await meridian.verifyLedger()).ok).toBe(true);
    expect((await meridian.metrics()).totalPaidCents).toBe(first.amountCents);
  });
});

describe("§7B — the 21-day 'more time needed' notice", () => {
  it("the daily sweep sends it before the decision deadline, the clock is extended (no breach at day 21), and the 45-day letter still follows", async () => {
    const { meridian, travel } = fresh();
    const water = await meridian.submitClaim(submission("water-damage-home"));
    expect(water.status).toBe("awaiting_human");
    const decisionClock = water.compliance.clocks.find((c) => c.key === "decision_21d")!;
    expect(decisionClock.status).toBe("open");

    for (let day = 1; day <= 23; day++) await meridian.slaSweep(travel(day));
    const after21 = (await meridian.getClaim(water.id)) as ClaimRecord;
    const notices = after21.communications.filter((m) => m.kind === "status_update");
    expect(notices).toHaveLength(1);
    const [notice] = notices;
    expect(new Date(notice.sentAt).getTime()).toBeLessThanOrEqual(new Date(decisionClock.dueAt).getTime());
    expect(new Date(notice.sentAt).getTime()).toBeLessThan(T0.getTime() + 21 * DAY);
    expect(notice.regulatoryRefs).toContain(MDL_902.moreTime);
    expect(notice.bodyText).toContain("Your claim is being reviewed by a claims professional before a decision can be made.");
    const clock = after21.compliance.clocks.find((c) => c.key === "decision_21d");
    expect(clock).toMatchObject({ extendedAt: notice.sentAt, status: "open" });
    // The early notice does not stand in for the 45-day letter.
    expect(after21.compliance.clocks.find((c) => c.key === "status_45d" && c.cycle === 1)?.satisfiedAt).toBeUndefined();

    for (let day = 24; day <= 45; day++) await meridian.slaSweep(travel(day));
    const after45 = (await meridian.getClaim(water.id)) as ClaimRecord;
    expect(after45.communications.filter((m) => m.kind === "status_update")).toHaveLength(2);
    expect(after45.compliance.clocks.find((c) => c.key === "status_45d" && c.cycle === 1)?.status).toBe("met");
    expect(after45.compliance.clocks.filter((c) => c.status === "breached")).toEqual([]);
  });
});

describe("reviewer guards — no $0 'approval' as a denial in disguise", () => {
  it("rejects approving a lapsed-policy claim when nothing payable was calculated", async () => {
    const { meridian } = fresh();
    const lapsed = await meridian.submitClaim(submission("lapsed-policy"));
    expect(lapsed.verification).toMatchObject({ covered: false, recommendedPayoutCents: 0 });
    const err = await rejection(meridian.recordHumanReview(lapsed.id, { reviewer: "adjuster.x", decision: "approve", notes: "override" }));
    expect(err.message).toContain("Nothing payable was calculated — use adjust with an amount, or deny citing a provision");
    const unchanged = (await meridian.getClaim(lapsed.id)) as ClaimRecord;
    expect(unchanged.status).toBe("awaiting_human");
    expect(unchanged.communications.map((m) => m.kind)).toEqual(["acknowledgment"]);
  });

  it("rejects approving the incomplete renters claim after the info request (nothing payable on file)", async () => {
    const { meridian } = fresh();
    const renters = await meridian.submitClaim(submission("incomplete-renters"));
    await meridian.recordHumanReview(renters.id, getScenario("incomplete-renters")!.scriptedReview!);
    await rejection(meridian.recordHumanReview(renters.id, { reviewer: "adjuster.kim", decision: "approve", notes: "Claimant confirmed date & receipts by phone" }));
    expect(((await meridian.getClaim(renters.id)) as ClaimRecord).status).toBe("info_requested");
  });

  it("a coverage override needs a reasonCode and notes, and is audited when given", async () => {
    const { meridian } = fresh();
    const lapsed = await meridian.submitClaim(submission("lapsed-policy"));
    const err = await rejection(meridian.recordHumanReview(lapsed.id, { reviewer: "adjuster.lee", decision: "adjust", approvedPayoutCents: 590_000 }));
    expect(err.issues.map((i) => i.path)).toEqual(["reasonCode", "notes"]);

    const done = await meridian.recordHumanReview(lapsed.id, {
      reviewer: "adjuster.lee",
      decision: "adjust",
      approvedPayoutCents: 590_000,
      reasonCode: "REINSTATED",
      notes: "Payment was received before the loss; reinstatement confirmed with billing.",
    });
    expect(done.decision).toMatchObject({ outcome: "approved", payoutCents: 590_000 });
    const override = (await meridian.listAudit({ claimId: lapsed.id })).find((e) => e.action === "review.coverage_override");
    expect(override).toMatchObject({ actor: { type: "human", id: "adjuster.lee" }, detail: { covered: false, policyInForceAtLoss: false, reasonCode: "REINSTATED", payoutCents: 590_000 } });
  });
});
