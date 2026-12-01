/**
 * End-to-end through the REAL agents (simulated LLM, mock integrations): the claimant letters when a posted payout is
 * returned by the bank and re-issued — the path the Proving Cohort's planted reversals take.
 */
import { describe, expect, it } from "vitest";
import { createMeridian } from "@/core/runtime";
import { getScenario } from "@/data/scenarios";

const DAY = 86_400_000;
const T0 = new Date("2026-11-30T15:00:00.000Z");

describe("payout returned by the bank and re-issued", () => {
  it("the second payment letter is titled as re-sent and tells the claimant the first payment was returned (regression: an identical second 'Payment sent' letter)", async () => {
    let now = T0.getTime();
    const meridian = createMeridian({ now: () => new Date(now) });
    const claim = await meridian.submitClaim(getScenario("clean-auto")!.buildSubmission(T0));
    const first = claim.payment!;
    expect(first.status).toBe("posted");

    now = T0.getTime() + DAY;
    await meridian.applyPayoutUpdate(first.outboundPaymentId, "returned", "Returned by the receiving bank (scripted cohort reversal)");
    now = T0.getTime() + 2 * DAY;
    const reissued = await meridian.advance(claim.id);
    expect(reissued.status).toBe("closed");
    expect(reissued.payment).toMatchObject({ attempt: 2, status: "posted" });

    const [original, resent] = reissued.communications.filter((m) => m.kind === "payment_confirmation");
    expect(original.subject).toMatch(/^Payment sent for claim /);
    expect(original.bodyText).not.toMatch(/re-sent|returned/i);
    expect(resent.subject).toMatch(/^Payment re-sent for claim /);
    expect(resent.bodyText).toContain("YOUR PAYMENT HAS BEEN RE-SENT");
    expect(resent.bodyText.replace(/\s+/g, " ")).toContain(
      `Your earlier payment (reference ${first.outboundPaymentId}) was returned by your bank on December 1, 2026. This payment replaces it; you have not been paid twice.`,
    );
    expect(resent.bodyText).toContain(`Payment reference: ${reissued.payment!.outboundPaymentId}`);
  });
});
