import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClaimRecord, PayoutStatus } from "@/core/types";
import { buildStripeSignatureHeader } from "@/integrations/stripe/webhook";

// The route talks to the service singleton; replace it so this test does not load the agent graph.
const applyPayoutUpdate = vi.fn<(id: string, status: PayoutStatus, reason?: string) => Promise<ClaimRecord | undefined>>();
vi.mock("@/core/runtime", () => ({ getMeridian: () => ({ applyPayoutUpdate }) }));

const { POST, runtime, dynamic } = await import("@/app/api/webhooks/stripe/route");

const SECRET = "whsec_route_test_secret";
const ENV_KEYS = ["STRIPE_WEBHOOK_SECRET", "STRIPE_SECRET_KEY", "MERIDIAN_LIVE_INTEGRATIONS"] as const;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

const event = (type: string, id = "obp_mock_ABCDEFGHIJKLMNOP") =>
  JSON.stringify({ id: "evt_test_1", object: "v2.core.event", type, related_object: { id, type: "v2.money_management.outbound_payment" } });

function request(body: string, signature?: string | null): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signature) headers["stripe-signature"] = signature;
  return new Request("http://localhost/api/webhooks/stripe", { method: "POST", body, headers });
}

const signed = (body: string, secret = SECRET) => request(body, buildStripeSignatureHeader(body, secret));

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
  applyPayoutUpdate.mockReset();
  applyPayoutUpdate.mockResolvedValue({ id: "CLM-2026-000001", status: "paid" } as ClaimRecord);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("POST /api/webhooks/stripe", () => {
  it("is a dynamic Node.js route", () => {
    expect(runtime).toBe("nodejs");
    expect(dynamic).toBe("force-dynamic");
  });

  it("applies a correctly signed posted event", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    const res = await POST(signed(event("v2.money_management.outbound_payment.posted")));
    expect(res.status).toBe(200);
    expect(applyPayoutUpdate).toHaveBeenCalledWith("obp_mock_ABCDEFGHIJKLMNOP", "posted", undefined);
    expect(await res.json()).toMatchObject({ received: true, matched: true, claimId: "CLM-2026-000001", claimStatus: "paid", status: "posted", eventId: "evt_test_1", verification: "signature_verified" });
  });

  it("passes the failure reason through for failed events", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    const body = JSON.stringify({
      type: "v2.money_management.outbound_payment.failed",
      data: { object: { id: "obp_test_9", status: "failed", status_details: { failed: { reason: "payout_method_declined" } } } },
    });
    expect((await POST(signed(body))).status).toBe(200);
    expect(applyPayoutUpdate).toHaveBeenCalledWith("obp_test_9", "failed", expect.stringContaining("payout_method_declined"));
  });

  it("rejects a bad signature, a missing signature, and a tampered body with 400", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    const body = event("v2.money_management.outbound_payment.posted");
    expect((await POST(signed(body, "whsec_wrong"))).status).toBe(400);
    expect((await POST(request(body))).status).toBe(400);
    const header = buildStripeSignatureHeader(body, SECRET);
    const tampered = await POST(request(body.replace("posted", "failed"), header));
    expect(tampered.status).toBe(400);
    expect(await tampered.json()).toMatchObject({ error: "invalid_signature" });
    expect(applyPayoutUpdate).not.toHaveBeenCalled();
  });

  it("without a secret, accepts unsigned events in mock mode and says so", async () => {
    const res = await POST(request(event("v2.money_management.outbound_payment.posted")));
    expect(res.status).toBe(200);
    expect((await res.json()).verification).toMatch(/^unverified: STRIPE_WEBHOOK_SECRET is not set/);
    expect(applyPayoutUpdate).toHaveBeenCalledTimes(1);
  });

  it("without a secret, rejects every event when Stripe is live", async () => {
    process.env.MERIDIAN_LIVE_INTEGRATIONS = "stripe";
    process.env.STRIPE_SECRET_KEY = "sk_test_live_mode_on";
    const res = await POST(request(event("v2.money_management.outbound_payment.posted")));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "webhook_secret_not_configured" });
    expect(applyPayoutUpdate).not.toHaveBeenCalled();
  });

  it("returns 400 for a signed body that is not JSON", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    const res = await POST(signed("not json"));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_json" });
  });

  it("acknowledges unrelated events and non-terminal processing updates without applying them", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    const unrelated = await POST(signed(event("v2.core.account.updated", "acct_test_1")));
    expect(unrelated.status).toBe(200);
    expect(await unrelated.json()).toMatchObject({ received: true, ignored: true });

    const processing = JSON.stringify({ type: "v2.money_management.outbound_payment.updated", data: { object: { id: "obp_test_2", status: "processing" } } });
    const res = await POST(signed(processing));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ignored: true, outboundPaymentId: "obp_test_2" });
    expect(applyPayoutUpdate).not.toHaveBeenCalled();
  });

  it("acknowledges a payment that belongs to no claim", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    applyPayoutUpdate.mockResolvedValue(undefined);
    const res = await POST(signed(event("v2.money_management.outbound_payment.returned")));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ received: true, matched: false, claimId: null });
  });

  it("returns 500 (so Stripe redelivers) when applying the update throws, without leaking details", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    applyPayoutUpdate.mockRejectedValue(new Error("disk full at /secret/path"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await POST(signed(event("v2.money_management.outbound_payment.posted")));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("/secret/path");
    spy.mockRestore();
  });

  it("rejects oversized payloads", async () => {
    const res = await POST(request("x".repeat(1_000_001)));
    expect(res.status).toBe(413);
  });
});
