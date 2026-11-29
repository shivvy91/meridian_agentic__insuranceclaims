import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildStripeSignatureHeader,
  computeStripeSignature,
  parseOutboundPaymentEvent,
  parseSignatureHeader,
  verifyStripeSignature,
} from "@/integrations/stripe/webhook";

const SECRET = "whsec_test_meridian_0123456789";
const NOW = 1_790_000_000;
const PAYLOAD = JSON.stringify({ id: "evt_test_1", type: "v2.money_management.outbound_payment.posted", related_object: { id: "obp_test_1", type: "v2.money_management.outbound_payment" } });

const sign = (payload: string, secret = SECRET, t = NOW) => createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex");

describe("verifyStripeSignature", () => {
  it("accepts a valid signature within tolerance", () => {
    expect(verifyStripeSignature(PAYLOAD, `t=${NOW},v1=${sign(PAYLOAD)}`, SECRET, 300, NOW)).toBe(true);
    expect(verifyStripeSignature(PAYLOAD, `t=${NOW - 299},v1=${sign(PAYLOAD, SECRET, NOW - 299)}`, SECRET, 300, NOW)).toBe(true);
  });

  it("matches the reference HMAC construction and builds a verifiable header", () => {
    expect(computeStripeSignature(PAYLOAD, SECRET, NOW)).toBe(sign(PAYLOAD));
    expect(verifyStripeSignature(PAYLOAD, buildStripeSignatureHeader(PAYLOAD, SECRET, NOW), SECRET, 300, NOW)).toBe(true);
  });

  it("rejects a tampered payload", () => {
    const header = `t=${NOW},v1=${sign(PAYLOAD)}`;
    expect(verifyStripeSignature(PAYLOAD.replace("posted", "failed"), header, SECRET, 300, NOW)).toBe(false);
    expect(verifyStripeSignature(`${PAYLOAD} `, header, SECRET, 300, NOW)).toBe(false);
  });

  it("rejects a signature made with a different secret, and an empty secret", () => {
    expect(verifyStripeSignature(PAYLOAD, `t=${NOW},v1=${sign(PAYLOAD, "whsec_other")}`, SECRET, 300, NOW)).toBe(false);
    expect(verifyStripeSignature(PAYLOAD, `t=${NOW},v1=${sign(PAYLOAD, "")}`, "", 300, NOW)).toBe(false);
  });

  it("rejects a tampered timestamp (the signature covers t)", () => {
    expect(verifyStripeSignature(PAYLOAD, `t=${NOW + 1},v1=${sign(PAYLOAD)}`, SECRET, 300, NOW)).toBe(false);
  });

  it("rejects expired and far-future timestamps, and honours tolerance <= 0 as disabled", () => {
    const old = NOW - 301;
    expect(verifyStripeSignature(PAYLOAD, `t=${old},v1=${sign(PAYLOAD, SECRET, old)}`, SECRET, 300, NOW)).toBe(false);
    const future = NOW + 301;
    expect(verifyStripeSignature(PAYLOAD, `t=${future},v1=${sign(PAYLOAD, SECRET, future)}`, SECRET, 300, NOW)).toBe(false);
    expect(verifyStripeSignature(PAYLOAD, `t=${old},v1=${sign(PAYLOAD, SECRET, old)}`, SECRET, 0, NOW)).toBe(true);
  });

  it("uses wall-clock time when nowSec is omitted", () => {
    const t = Math.floor(Date.now() / 1000);
    expect(verifyStripeSignature(PAYLOAD, `t=${t},v1=${sign(PAYLOAD, SECRET, t)}`, SECRET)).toBe(true);
    const ancient = 1_000_000_000; // 2001
    expect(verifyStripeSignature(PAYLOAD, `t=${ancient},v1=${sign(PAYLOAD, SECRET, ancient)}`, SECRET)).toBe(false);
  });

  it("accepts when any of several v1 signatures matches (secret rotation), ignoring v0 and unknown keys", () => {
    const header = `t=${NOW},v1=${sign(PAYLOAD, "whsec_old")},v0=${"a".repeat(64)},v1=${sign(PAYLOAD)},x=1`;
    expect(verifyStripeSignature(PAYLOAD, header, SECRET, 300, NOW)).toBe(true);
    expect(verifyStripeSignature(PAYLOAD, `t=${NOW}, v1=${sign(PAYLOAD).toUpperCase()}`, SECRET, 300, NOW)).toBe(true);
  });

  it.each([
    ["null header", null],
    ["empty header", ""],
    ["no timestamp", `v1=${"0".repeat(64)}`],
    ["no v1 signature", `t=${NOW}`],
    ["only a v0 signature", `t=${NOW},v0=${"0".repeat(64)}`],
    ["non-numeric timestamp", `t=abc,v1=${"0".repeat(64)}`],
    ["negative timestamp", `t=-5,v1=${"0".repeat(64)}`],
    ["conflicting timestamps", `t=${NOW},t=${NOW - 10},v1=${"0".repeat(64)}`],
    ["short signature", `t=${NOW},v1=abcd`],
    ["non-hex signature", `t=${NOW},v1=${"z".repeat(64)}`],
    ["garbage", "not-a-signature-header"],
    ["separators only", ",,,=,="],
  ])("rejects a malformed header: %s", (_label, header) => {
    expect(verifyStripeSignature(PAYLOAD, header, SECRET, 300, NOW)).toBe(false);
  });

  it("does not throw for a correct-length but wrong signature", () => {
    expect(() => verifyStripeSignature(PAYLOAD, `t=${NOW},v1=${"0".repeat(64)}`, SECRET, 300, NOW)).not.toThrow();
    expect(verifyStripeSignature(PAYLOAD, `t=${NOW},v1=${"0".repeat(64)}`, SECRET, 300, NOW)).toBe(false);
  });
});

describe("parseSignatureHeader", () => {
  it("extracts the timestamp and every v1 signature", () => {
    const a = "a".repeat(64);
    const b = "B".repeat(64);
    expect(parseSignatureHeader(`t=${NOW},v1=${a},v1=${b}`)).toEqual({ timestamp: NOW, signatures: [a, b.toLowerCase()] });
    expect(parseSignatureHeader(`t=${NOW},t=${NOW},v1=${a}`)).toEqual({ timestamp: NOW, signatures: [a] });
  });
});

describe("parseOutboundPaymentEvent", () => {
  const thin = (type: string, id = "obp_test_61RV", relatedType = "v2.money_management.outbound_payment") => ({
    id: "evt_test_65R",
    object: "v2.core.event",
    type,
    created: "2026-11-29T12:00:00.000Z",
    livemode: false,
    related_object: { id, type: relatedType, url: `/v2/money_management/outbound_payments/${id}` },
  });

  it.each([
    ["posted", "posted"],
    ["failed", "failed"],
    ["returned", "returned"],
    ["canceled", "canceled"],
  ] as const)("thin %s event → %s", (suffix, status) => {
    const update = parseOutboundPaymentEvent(thin(`v2.money_management.outbound_payment.${suffix}`));
    expect(update?.outboundPaymentId).toBe("obp_test_61RV");
    expect(update?.status).toBe(status);
  });

  it("thin terminal-failure events get a generic failure reason; posted gets none", () => {
    expect(parseOutboundPaymentEvent(thin("v2.money_management.outbound_payment.failed"))?.failureReason).toBe("Stripe reported the outbound payment failed");
    expect(parseOutboundPaymentEvent(thin("v2.money_management.outbound_payment.posted"))).toEqual({ outboundPaymentId: "obp_test_61RV", status: "posted" });
  });

  it("snapshot events take the id from data.object and the reason from status_details", () => {
    const event = {
      id: "evt_1",
      type: "v2.money_management.outbound_payment.returned",
      data: { object: { id: "obp_test_9", object: "v2.money_management.outbound_payment", status: "returned", status_details: { returned: { reason: "payout_method_closed" } } } },
    };
    expect(parseOutboundPaymentEvent(event)).toEqual({
      outboundPaymentId: "obp_test_9",
      status: "returned",
      failureReason: "Stripe reported the outbound payment returned: payout method closed (payout_method_closed)",
    });
  });

  it("updated/created events use the snapshot status; a thin updated event (no status) is ignored", () => {
    const updated = (status: unknown) => ({ type: "v2.money_management.outbound_payment.updated", data: { object: { id: "obp_test_2", status } } });
    expect(parseOutboundPaymentEvent(updated("posted"))).toEqual({ outboundPaymentId: "obp_test_2", status: "posted" });
    expect(parseOutboundPaymentEvent(updated("processing"))).toEqual({ outboundPaymentId: "obp_test_2", status: "processing" });
    expect(parseOutboundPaymentEvent(updated("failed"))?.status).toBe("failed");
    expect(parseOutboundPaymentEvent({ type: "v2.money_management.outbound_payment.created", data: { object: { id: "obp_test_2", status: "processing" } } })?.status).toBe("processing");
    expect(parseOutboundPaymentEvent(updated("teleported"))).toBeNull();
    expect(parseOutboundPaymentEvent(updated(undefined))).toBeNull();
    expect(parseOutboundPaymentEvent(thin("v2.money_management.outbound_payment.updated"))).toBeNull();
  });

  it("the event type wins over a stale snapshot status for terminal events", () => {
    const event = { type: "v2.money_management.outbound_payment.posted", data: { object: { id: "obp_test_3", status: "processing" } } };
    expect(parseOutboundPaymentEvent(event)?.status).toBe("posted");
  });

  it.each([
    ["non-object", "v2.money_management.outbound_payment.posted"],
    ["null", null],
    ["array", []],
    ["missing type", { related_object: { id: "obp_test_1" } }],
    ["unrelated event type", thin("v2.core.account.updated")],
    ["v1-style type", { type: "payout.paid", data: { object: { id: "po_1", status: "paid" } } }],
    ["unknown outbound payment action", thin("v2.money_management.outbound_payment.exploded")],
    ["related object of another type", thin("v2.money_management.outbound_payment.posted", "obp_test_1", "v2.core.account")],
    ["missing id", { type: "v2.money_management.outbound_payment.posted", related_object: { type: "v2.money_management.outbound_payment" } }],
    ["non-string id", { type: "v2.money_management.outbound_payment.posted", related_object: { id: 42 } }],
    ["path-injection id", thin("v2.money_management.outbound_payment.posted", "obp_1/../../v1/charges")],
    ["mismatched related and snapshot ids", { type: "v2.money_management.outbound_payment.posted", related_object: { id: "obp_a1" }, data: { object: { id: "obp_b2" } } }],
    ["snapshot of another object", { type: "v2.money_management.outbound_payment.posted", data: { object: { id: "acct_1", object: "v2.core.account" } } }],
  ])("returns null for %s", (_label, body) => {
    expect(parseOutboundPaymentEvent(body)).toBeNull();
  });
});
