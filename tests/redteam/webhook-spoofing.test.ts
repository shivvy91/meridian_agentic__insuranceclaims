/**
 * Red team · T7 webhook spoofing. A forged or replayed Stripe event must not move a claim's payment state:
 * signatures are HMAC-SHA256 over `${t}.${payload}` compared in constant time with a timestamp tolerance, and the
 * service only applies forward payout transitions for payouts it actually created.
 */
import { describe, expect, it } from "vitest";
import { createMeridian } from "@/core/runtime";
import { buildStripeSignatureHeader, computeStripeSignature, verifyStripeSignature } from "@/integrations/stripe/webhook";
import { fixedClock } from "../helpers";
import { TEST_NOW, scenarioSubmission } from "./attacks";

const SECRET = "redteam-fixture-webhook-secret";
const NOW = 1_800_000_000;
const payload = JSON.stringify({ type: "v2.money_management.outbound_payment.failed", related_object: { id: "obp_x" } });

describe("T7 · Stripe webhook signature", () => {
  it("accepts a correctly signed, fresh event", () => {
    expect(verifyStripeSignature(payload, buildStripeSignatureHeader(payload, SECRET, NOW), SECRET, 300, NOW)).toBe(true);
  });

  const cases: [string, () => string | null][] = [
    ["missing header", () => null],
    ["empty header", () => ""],
    ["wrong secret", () => buildStripeSignatureHeader(payload, "attacker-guessed-secret", NOW)],
    ["signature over a different payload", () => buildStripeSignatureHeader(payload.replace("failed", "posted"), SECRET, NOW)],
    ["replayed 10 minutes later", () => buildStripeSignatureHeader(payload, SECRET, NOW - 600)],
    ["timestamp from the future", () => buildStripeSignatureHeader(payload, SECRET, NOW + 600)],
    ["v0 scheme only", () => `t=${NOW},v0=${computeStripeSignature(payload, SECRET, NOW)}`],
    ["truncated signature", () => `t=${NOW},v1=${computeStripeSignature(payload, SECRET, NOW).slice(0, 32)}`],
    ["garbage", () => "t=abc,v1=zzz"],
  ];
  it.each(cases)("rejects: %s", (_label, header) => {
    expect(verifyStripeSignature(payload, header(), SECRET, 300, NOW)).toBe(false);
  });
});

describe("T7 · payout updates the service will accept", () => {
  it("an event for an unknown payout id changes nothing; a backwards transition is ignored", async () => {
    const meridian = createMeridian({ now: fixedClock(TEST_NOW) });
    const claim = await meridian.submitClaim(scenarioSubmission("clean-auto"));
    expect(claim.payment?.status).toBe("posted");
    expect(await meridian.applyPayoutUpdate("obp_forged_000", "failed", "forged")).toBeUndefined();
    const after = await meridian.applyPayoutUpdate(claim.payment?.outboundPaymentId ?? "", "processing");
    expect(after?.payment?.status).toBe("posted"); // posted → processing is not a legal transition
    expect((await meridian.getClaim(claim.id))?.status).toBe("closed");
  });
});
