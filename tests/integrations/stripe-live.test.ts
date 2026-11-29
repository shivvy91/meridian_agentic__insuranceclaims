import { describe, expect, it } from "vitest";
import type { CreatePayoutInput } from "@/core/integrations";
import { StripeApiError, StripeConfigError, createLivePaymentRail, outboundPaymentToResult, redactSecrets, type StripeLiveConfig } from "@/integrations/stripe";

const KEY = "sk_test_51MeridianSecretKeyDoNotLeak";
const CONFIG: StripeLiveConfig = {
  live: true,
  secretKey: KEY,
  apiVersion: "2026-01-28.preview",
  financialAccountId: "fa_test_61Meridian",
  defaultRecipientId: "acct_test_61Recipient",
  defaultPayoutMethodId: "usba_test_61Method",
  webhookSecret: "whsec_test",
};

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

type Responder = (call: Call, n: number) => Response | Promise<Response>;

/** A recording fetch double — tests never touch the network. */
function fakeFetch(responder: Responder) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    const call: Call = { url: String(input), method: init?.method ?? "GET", headers, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    return responder(call, calls.length);
  }) as typeof fetch;
  return { impl, calls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const obp = (overrides: Record<string, unknown> = {}) => ({
  id: "obp_test_61Payment",
  object: "v2.money_management.outbound_payment",
  created: "2026-11-29T15:00:00.000Z",
  status: "processing",
  amount: { value: 268_000, currency: "usd" },
  ...overrides,
});

const input: CreatePayoutInput = {
  claimId: "CLM-2026-000001",
  recipientId: "acct_test_61Recipient",
  payoutMethodId: "usba_test_61Method",
  amountCents: 268_000,
  currency: "usd",
  description: "Claim CLM-2026-000001 settlement",
  idempotencyKey: "CLM-2026-000001:payout:v1",
  statementDescriptor: "MERIDIAN CLM",
};

async function caught(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => undefined,
    (e: unknown) => e,
  );
}

const rail = (responder: Responder, config: StripeLiveConfig = CONFIG, maxRetries = 1) => {
  const f = fakeFetch(responder);
  return { rail: createLivePaymentRail(config, { fetch: f.impl, retryDelayMs: 0, maxRetries }), calls: f.calls };
};

describe("live Global Payouts — createPayout", () => {
  it("POSTs the v2 OutboundPayment body with auth, pinned version and idempotency key", async () => {
    const { rail: r, calls } = rail(() => json(200, obp()));
    const result = await r.createPayout(input);
    expect(result).toEqual({ outboundPaymentId: "obp_test_61Payment", status: "processing", createdAt: "2026-11-29T15:00:00.000Z", mode: "live" });

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.method).toBe("POST");
    expect(call.url).toBe("https://api.stripe.com/v2/money_management/outbound_payments");
    expect(call.headers).toMatchObject({
      Authorization: `Bearer ${KEY}`,
      "Stripe-Version": "2026-01-28.preview",
      "Idempotency-Key": "CLM-2026-000001:payout:v1",
      "Content-Type": "application/json",
    });
    expect(call.body).toEqual({
      from: { financial_account: "fa_test_61Meridian", currency: "usd" },
      to: { recipient: "acct_test_61Recipient", payout_method: "usba_test_61Method", currency: "usd" },
      amount: { value: 268_000, currency: "usd" },
      description: "Claim CLM-2026-000001 settlement",
    });
  });

  it("validates the request locally before calling Stripe", async () => {
    const { rail: r, calls } = rail(() => json(200, obp()));
    expect(await caught(r.createPayout({ ...input, amountCents: 0 }))).toBeInstanceOf(StripeApiError);
    expect(await caught(r.createPayout({ ...input, amountCents: 12.5 }))).toBeInstanceOf(StripeApiError);
    expect(calls).toHaveLength(0);
  });

  it("requires a pinned Stripe-Version, the financial account, and the secret key — with clear messages and no request", async () => {
    for (const [patch, needle] of [
      [{ apiVersion: undefined }, "STRIPE_API_VERSION is required"],
      [{ financialAccountId: undefined }, "STRIPE_FINANCIAL_ACCOUNT_ID is required"],
      [{ secretKey: undefined }, "STRIPE_SECRET_KEY is not set"],
    ] as const) {
      const { rail: r, calls } = rail(() => json(200, obp()), { ...CONFIG, ...patch });
      const err = await caught(r.createPayout(input));
      expect(err).toBeInstanceOf(StripeConfigError);
      expect((err as Error).message).toContain(needle);
      expect(calls).toHaveLength(0);
    }
    const { rail: r } = rail(() => json(200, obp()), { ...CONFIG, apiVersion: undefined });
    expect(((await caught(r.getPayout("obp_test_1"))) as Error).message).toContain("STRIPE_API_VERSION is required");
  });

  it("parses a v2 error body into a readable message without leaking the key", async () => {
    const { rail: r } = rail(
      () =>
        json(
          400,
          { error: { type: "invalid_request_error", code: "parameter_invalid", message: `Invalid recipient for key ${KEY}`, param: "to.recipient" } },
          { "request-id": "req_123" },
        ),
      CONFIG,
    );
    const err = (await caught(r.createPayout(input))) as StripeApiError;
    expect(err).toBeInstanceOf(StripeApiError);
    expect(err).toMatchObject({ status: 400, type: "invalid_request_error", code: "parameter_invalid", param: "to.recipient", requestId: "req_123" });
    expect(err.message).toContain("Stripe API error 400 (invalid_request_error/parameter_invalid)");
    expect(err.message).toContain("(param: to.recipient)");
    expect(err.message).not.toContain(KEY);
    expect(err.message).not.toContain("51MeridianSecret");
  });

  it("describes non-JSON error bodies by status (e.g. 401)", async () => {
    const { rail: r } = rail(() => new Response("<html>nope</html>", { status: 401 }));
    const err = (await caught(r.createPayout(input))) as StripeApiError;
    expect(err.status).toBe(401);
    expect(err.message).toContain("authentication failed");
  });

  it("retries 5xx with the same Idempotency-Key, then succeeds", async () => {
    const { rail: r, calls } = rail((_c, n) => (n === 1 ? json(500, { error: { type: "api_error", message: "boom" } }) : json(200, obp({ status: "posted" }))));
    expect((await r.createPayout(input)).status).toBe("posted");
    expect(calls).toHaveLength(2);
    expect(calls[1].headers["Idempotency-Key"]).toBe(calls[0].headers["Idempotency-Key"]);
  });

  it("honours Stripe-Should-Retry: false and does not retry 4xx", async () => {
    const a = rail(() => json(500, { error: { type: "api_error", message: "no" } }, { "stripe-should-retry": "false" }));
    expect(await caught(a.rail.createPayout(input))).toBeInstanceOf(StripeApiError);
    expect(a.calls).toHaveLength(1);
    const b = rail(() => json(402, { error: { type: "invalid_request_error", message: "insufficient funds in financial account" } }));
    expect(((await caught(b.rail.createPayout(input))) as Error).message).toContain("insufficient funds");
    expect(b.calls).toHaveLength(1);
  });

  it("wraps network failures as api_connection_error after retrying, redacting secrets", async () => {
    const { rail: r, calls } = rail(() => {
      throw new TypeError(`fetch failed (Authorization: Bearer ${KEY})`);
    });
    const err = (await caught(r.createPayout(input))) as StripeApiError;
    expect(err).toMatchObject({ type: "api_connection_error", status: 0 });
    expect(err.message).toContain("Could not reach Stripe");
    expect(err.message).not.toContain(KEY);
    expect(calls).toHaveLength(2);
  });

  it("rejects a 2xx response that is not an OutboundPayment", async () => {
    const { rail: r } = rail(() => new Response("ok", { status: 200 }));
    expect(await caught(r.createPayout(input))).toBeInstanceOf(StripeApiError);
    const { rail: r2 } = rail(() => json(200, { nope: true }));
    expect(((await caught(r2.createPayout(input))) as Error).message).toContain("without a valid id");
  });
});

describe("live Global Payouts — getPayout", () => {
  it("GETs the OutboundPayment and maps statuses defensively", async () => {
    const statuses: [unknown, string][] = [
      ["processing", "processing"],
      ["posted", "posted"],
      ["failed", "failed"],
      ["returned", "returned"],
      ["canceled", "canceled"],
      ["cancelled", "canceled"],
      ["POSTED", "posted"],
      ["some_future_status", "processing"],
      [undefined, "processing"],
    ];
    for (const [raw, expected] of statuses) {
      const { rail: r, calls } = rail(() => json(200, obp({ status: raw })));
      expect((await r.getPayout("obp_test_61Payment")).status).toBe(expected);
      expect(calls[0]).toMatchObject({ method: "GET", url: "https://api.stripe.com/v2/money_management/outbound_payments/obp_test_61Payment" });
      expect(calls[0].headers["Idempotency-Key"]).toBeUndefined();
      expect(calls[0].headers["Stripe-Version"]).toBe("2026-01-28.preview");
    }
  });

  it("surfaces the failure reason from status_details", async () => {
    const { rail: r } = rail(() => json(200, obp({ status: "failed", status_details: { failed: { reason: "payout_method_declined" } } })));
    expect(await r.getPayout("obp_test_61Payment")).toMatchObject({
      status: "failed",
      failureReason: "Stripe reported the outbound payment failed: payout method declined (payout_method_declined)",
    });
  });

  it("refuses ids that are not Stripe object ids (no path injection)", async () => {
    const { rail: r, calls } = rail(() => json(200, obp()));
    expect(await caught(r.getPayout("obp_1/../../v1/balance"))).toBeInstanceOf(StripeApiError);
    expect(await caught(r.getPayout(""))).toBeInstanceOf(StripeApiError);
    expect(calls).toHaveLength(0);
  });

  it("retries GETs on 429", async () => {
    const { rail: r, calls } = rail((_c, n) => (n === 1 ? json(429, { error: { type: "rate_limit_error", message: "slow down" } }) : json(200, obp({ status: "posted" }))));
    expect((await r.getPayout("obp_test_61Payment")).status).toBe("posted");
    expect(calls).toHaveLength(2);
  });
});

describe("live Global Payouts — ensureRecipient", () => {
  it("uses the pre-onboarded sandbox recipient without calling Stripe", async () => {
    const { rail: r, calls } = rail(() => json(200, {}));
    expect(await r.ensureRecipient({ claimId: "c", displayName: "Dana", email: "dana@example.com" })).toEqual({
      recipientId: "acct_test_61Recipient",
      payoutMethodId: "usba_test_61Method",
      mode: "live",
    });
    expect(calls).toHaveLength(0);
  });

  it("explains that recipient onboarding is not implemented when defaults are missing", async () => {
    const { rail: r } = rail(() => json(200, {}), { ...CONFIG, defaultPayoutMethodId: undefined });
    const err = (await caught(r.ensureRecipient({ claimId: "c", displayName: "Dana", email: "dana@example.com" }))) as Error;
    expect(err).toBeInstanceOf(StripeConfigError);
    expect(err.message).toContain("recipient onboarding is not implemented in this POC");
    expect(err.message).toContain("Outbound Setup Intents");
    expect(err.message).toContain("STRIPE_DEFAULT_RECIPIENT_ID");
  });
});

describe("helpers", () => {
  it("outboundPaymentToResult accepts unix-seconds created and falls back to the clock", () => {
    expect(outboundPaymentToResult({ id: "obp_test_1", status: "posted", created: 1_790_000_000 }).createdAt).toBe(new Date(1_790_000_000_000).toISOString());
    const now = new Date("2026-11-29T00:00:00.000Z");
    expect(outboundPaymentToResult({ id: "obp_test_1" }, () => now)).toEqual({ outboundPaymentId: "obp_test_1", status: "processing", createdAt: now.toISOString(), mode: "live" });
  });

  it("redactSecrets masks keys, webhook secrets and bearer tokens", () => {
    const out = redactSecrets(`a sk_live_abc123 b rk_test_XYZ c whsec_9f8e d Bearer tok.en-1 e`);
    expect(out).toBe("a sk_live_[redacted] b rk_test_[redacted] c whsec_[redacted] d Bearer [redacted] e");
    expect(redactSecrets("custom-secret-value here", ["custom-secret-value"])).toBe("[redacted] here");
  });
});
