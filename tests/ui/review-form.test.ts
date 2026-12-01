/**
 * The client-side model of the human-review form (src/components/claim/review-form.ts) mirrors the gate's rules in
 * src/core/hitl.ts. Regression pinned here: a third-party claim could be approved from the review panel (the gate
 * accepted it too) and the payment agent paid the third party under the insured's first-party Collision coverage.
 */
import { describe, expect, it } from "vitest";
import { THIRD_PARTY_PAYMENT_REFUSAL as GATE_REFUSAL } from "@/core/hitl";
import { THIRD_PARTY_PAYMENT_REFUSAL, type ReviewFormState, decisionUnavailableReason, validateReviewForm } from "@/components/claim/review-form";

const form = (overrides: Partial<ReviewFormState> = {}): ReviewFormState => ({
  reviewer: "adjuster.lee",
  decision: "",
  amount: "",
  provision: "",
  checklist: [],
  customItems: "",
  notes: "",
  reasonCode: "",
  ...overrides,
});

describe("review form: a third-party claimant", () => {
  it("shows the server's refusal word for word (the mirror is pinned to src/core/hitl.ts)", () => {
    expect(THIRD_PARTY_PAYMENT_REFUSAL).toBe(GATE_REFUSAL);
  });

  it("marks approve and adjust unavailable before submit; deny and request_info stay available", () => {
    const ctx = { thirdPartyClaimant: true };
    expect(decisionUnavailableReason("approve", ctx)).toBe(THIRD_PARTY_PAYMENT_REFUSAL);
    expect(decisionUnavailableReason("adjust", ctx)).toBe(THIRD_PARTY_PAYMENT_REFUSAL);
    expect(decisionUnavailableReason("deny", ctx)).toBeUndefined();
    expect(decisionUnavailableReason("request_info", ctx)).toBeUndefined();
    for (const decision of ["approve", "adjust", "deny", "request_info"] as const) {
      expect(decisionUnavailableReason(decision, {})).toBeUndefined();
      expect(decisionUnavailableReason(decision, { thirdPartyClaimant: false })).toBeUndefined();
    }
  });

  it("refuses approve and adjust with the reason on the decision field, and builds no input", () => {
    const ctx = { thirdPartyClaimant: true, coverageLimitCents: 3_500_000 };
    expect(validateReviewForm(form({ decision: "approve" }), ctx)).toEqual({ errors: { decision: THIRD_PARTY_PAYMENT_REFUSAL } });
    expect(validateReviewForm(form({ decision: "adjust", amount: "2900.00" }), ctx)).toEqual({ errors: { decision: THIRD_PARTY_PAYMENT_REFUSAL } });
  });

  it("accepts a denial citing the basis and an information request", () => {
    const ctx = { thirdPartyClaimant: true };
    expect(validateReviewForm(form({ decision: "deny", provision: "Liability not established" }), ctx)).toEqual({
      errors: {},
      input: { reviewer: "adjuster.lee", decision: "deny", denialProvision: "Liability not established" },
    });
    expect(validateReviewForm(form({ decision: "request_info", customItems: "A written statement of how the accident happened" }), ctx)).toEqual({
      errors: {},
      input: { reviewer: "adjuster.lee", decision: "request_info", infoRequested: ["A written statement of how the accident happened"] },
    });
  });

  it("an insured claimant can still approve and adjust within the coverage limit", () => {
    expect(validateReviewForm(form({ decision: "approve" }))).toEqual({ errors: {}, input: { reviewer: "adjuster.lee", decision: "approve" } });
    expect(validateReviewForm(form({ decision: "adjust", amount: "2900.00" }), { coverageLimitCents: 3_500_000 })).toEqual({
      errors: {},
      input: { reviewer: "adjuster.lee", decision: "adjust", approvedPayoutCents: 290_000 },
    });
    expect(validateReviewForm(form({ decision: "adjust", amount: "36000" }), { coverageLimitCents: 3_500_000 }).errors.amount).toMatch(/exceeds the matched coverage limit/);
  });
});
