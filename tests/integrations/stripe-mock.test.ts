import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@/core/config";
import { getDatabase, type Database } from "@/core/db";
import type { CreatePayoutInput } from "@/core/integrations";
import { StripeApiError, createMockPaymentRail, createPaymentRail, type StripeMockObject } from "@/integrations/stripe";

const NOW = new Date("2026-11-29T15:00:00.000Z");
const freshDb = (): Database => getDatabase(mkdtempSync(join(tmpdir(), "meridian-stripe-mock-")));
const rail = (db: Database) => createMockPaymentRail(db, { now: () => new Date(NOW) });

async function recipientFor(db: Database, email = "dana.whitfield@example.com") {
  return rail(db).ensureRecipient({ claimId: "CLM-2026-000001", displayName: "Dana Whitfield", email, bankToken: "btok_secret_routing_and_account" });
}

function payoutInput(r: { recipientId: string; payoutMethodId: string }, overrides: Partial<CreatePayoutInput> = {}): CreatePayoutInput {
  return {
    claimId: "CLM-2026-000001",
    recipientId: r.recipientId,
    payoutMethodId: r.payoutMethodId,
    amountCents: 268_000,
    currency: "usd",
    description: "Claim CLM-2026-000001 settlement",
    idempotencyKey: "CLM-2026-000001:payout:v1",
    statementDescriptor: "MERIDIAN CLM",
    ...overrides,
  };
}

const objects = (db: Database) => db.collection<StripeMockObject>("stripe_objects").list();

async function expectStripeError(p: Promise<unknown>, match: Partial<Pick<StripeApiError, "status" | "type" | "code" | "param">>) {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(StripeApiError);
  expect(err).toMatchObject(match);
}

describe("mock Global Payouts — recipients", () => {
  it("creates a v2 recipient account + payout method with realistic ids, persisted in stripe_objects", async () => {
    const db = freshDb();
    const r = await recipientFor(db);
    expect(r.mode).toBe("mock");
    expect(r.recipientId).toMatch(/^acct_mock_[A-Za-z0-9]{16}$/);
    expect(r.payoutMethodId).toMatch(/^usba_mock_[A-Za-z0-9]{16}$/);

    const stored = await objects(db);
    const account = stored.find((o) => o.id === r.recipientId);
    expect(account).toMatchObject({ object: "v2.core.account", contact_email: "dana.whitfield@example.com", configuration: { recipient: {} }, livemode: false, created: NOW.toISOString() });
    const method = stored.find((o) => o.id === r.payoutMethodId);
    expect(method).toMatchObject({ object: "v2.money_management.payout_method", recipient: r.recipientId, type: "bank_account" });
    expect(JSON.stringify(stored)).not.toContain("btok_secret_routing_and_account");
  });

  it("is idempotent per payee email (case-insensitive), across rail instances on the same db", async () => {
    const db = freshDb();
    const first = await recipientFor(db);
    const again = await createMockPaymentRail(db).ensureRecipient({ claimId: "CLM-2026-000002", displayName: "D. Whitfield", email: " Dana.Whitfield@EXAMPLE.com " });
    expect(again).toEqual(first);
    expect((await objects(db)).filter((o) => o.object === "v2.core.account")).toHaveLength(1);
  });

  it("rejects an invalid email", async () => {
    await expectStripeError(rail(freshDb()).ensureRecipient({ claimId: "c", displayName: "x", email: "nope" }), { status: 400, param: "contact_email" });
  });
});

describe("mock Global Payouts — outbound payments", () => {
  it("creates an OutboundPayment in processing, then posts it on the first retrieve", async () => {
    const db = freshDb();
    const r = await recipientFor(db);
    const created = await rail(db).createPayout(payoutInput(r));
    expect(created).toEqual({ outboundPaymentId: expect.stringMatching(/^obp_mock_[A-Za-z0-9]{16}$/), status: "processing", createdAt: NOW.toISOString(), mode: "mock" });

    const stored = (await objects(db)).find((o) => o.id === created.outboundPaymentId);
    expect(stored).toMatchObject({
      object: "v2.money_management.outbound_payment",
      amount: { value: 268_000, currency: "usd" },
      to: { recipient: r.recipientId, payout_method: r.payoutMethodId, currency: "usd" },
      statement_descriptor: "MERIDIAN CLM",
      metadata: { claim_id: "CLM-2026-000001" },
      status: "processing",
    });

    const posted = await rail(db).getPayout(created.outboundPaymentId);
    expect(posted).toMatchObject({ outboundPaymentId: created.outboundPaymentId, status: "posted", mode: "mock" });
    expect(posted.failureReason).toBeUndefined();
    expect(await rail(db).getPayout(created.outboundPaymentId)).toEqual(posted);
    expect((await objects(db)).find((o) => o.id === created.outboundPaymentId)).toMatchObject({ status: "posted", status_transitions: { posted_at: NOW.toISOString() } });
  });

  it("replays the same OutboundPayment for a repeated Idempotency-Key (no second payment)", async () => {
    const db = freshDb();
    const r = await recipientFor(db);
    const first = await rail(db).createPayout(payoutInput(r));
    const replay = await rail(db).createPayout(payoutInput(r));
    expect(replay.outboundPaymentId).toBe(first.outboundPaymentId);
    await rail(db).getPayout(first.outboundPaymentId);
    expect((await rail(db).createPayout(payoutInput(r))).status).toBe("posted"); // replay reflects current state
    expect((await objects(db)).filter((o) => o.object === "v2.money_management.outbound_payment")).toHaveLength(1);
  });

  it("concurrent creates with one key still produce exactly one payment", async () => {
    const db = freshDb();
    const r = await recipientFor(db);
    const results = await Promise.all([rail(db).createPayout(payoutInput(r)), rail(db).createPayout(payoutInput(r)), createMockPaymentRail(db).createPayout(payoutInput(r))]);
    expect(new Set(results.map((x) => x.outboundPaymentId)).size).toBe(1);
  });

  it("rejects reuse of an Idempotency-Key with different parameters", async () => {
    const db = freshDb();
    const r = await recipientFor(db);
    await rail(db).createPayout(payoutInput(r));
    await expectStripeError(rail(db).createPayout(payoutInput(r, { amountCents: 999_999 })), { status: 400, type: "idempotency_error" });
  });

  it("a different key is a different payment", async () => {
    const db = freshDb();
    const r = await recipientFor(db);
    const a = await rail(db).createPayout(payoutInput(r));
    const b = await rail(db).createPayout(payoutInput(r, { idempotencyKey: "CLM-2026-000001:payout:v2" }));
    expect(a.outboundPaymentId).not.toBe(b.outboundPaymentId);
  });

  it.each([
    ["zero", 0],
    ["negative", -100],
    ["fractional cents", 100.5],
    ["NaN", Number.NaN],
    ["unsafe integer", Number.MAX_SAFE_INTEGER + 2],
  ])("rejects a %s amount", async (_label, amountCents) => {
    const db = freshDb();
    const r = await recipientFor(db);
    await expectStripeError(rail(db).createPayout(payoutInput(r, { amountCents })), { status: 400, param: "amount.value" });
    expect((await objects(db)).some((o) => o.object === "v2.money_management.outbound_payment")).toBe(false);
  });

  it("rejects an unsupported currency, a blank idempotency key, and malformed ids", async () => {
    const db = freshDb();
    const r = await recipientFor(db);
    await expectStripeError(rail(db).createPayout(payoutInput(r, { currency: "eur" as "usd" })), { param: "amount.currency" });
    await expectStripeError(rail(db).createPayout(payoutInput(r, { idempotencyKey: " " })), { param: "Idempotency-Key" });
    await expectStripeError(rail(db).createPayout(payoutInput(r, { recipientId: "../acct" })), { param: "to.recipient" });
  });

  it("rejects unknown recipients/payout methods and a payout method of another recipient", async () => {
    const db = freshDb();
    const r = await recipientFor(db);
    const other = await recipientFor(db, "someone.else@example.com");
    await expectStripeError(rail(db).createPayout(payoutInput({ ...r, recipientId: "acct_mock_doesnotexist0000" })), { status: 404, code: "resource_missing", param: "to.recipient" });
    await expectStripeError(rail(db).createPayout(payoutInput({ ...r, payoutMethodId: "usba_mock_doesnotexist0000" })), { status: 404, param: "to.payout_method" });
    await expectStripeError(rail(db).createPayout(payoutInput({ recipientId: r.recipientId, payoutMethodId: other.payoutMethodId })), { status: 400, param: "to.payout_method" });
  });

  it("getPayout of an unknown or malformed id fails like Stripe", async () => {
    await expectStripeError(rail(freshDb()).getPayout("obp_mock_missing00000000"), { status: 404, code: "resource_missing" });
    await expectStripeError(rail(freshDb()).getPayout("obp/../../x"), { status: 400 });
  });

  it("failure hook: a recipient email containing +fail fails the payout with a reason", async () => {
    const db = freshDb();
    const r = await recipientFor(db, "dana+fail@example.com");
    const created = await rail(db).createPayout(payoutInput(r));
    expect(created.status).toBe("processing");
    const failed = await rail(db).getPayout(created.outboundPaymentId);
    expect(failed.status).toBe("failed");
    expect(failed.failureReason).toContain("payout_method_declined");
    expect(failed.failureReason).toContain("+fail");
    expect((await objects(db)).find((o) => o.id === created.outboundPaymentId)).toMatchObject({ status: "failed", status_details: { failed: { reason: "payout_method_declined" } } });
  });
});

describe("createPaymentRail", () => {
  it("returns the mock rail by default (no live opt-in)", () => {
    const r = createPaymentRail(loadConfig(), freshDb());
    expect(r.mode).toBe("mock");
    expect(r.provider).toBe("stripe_global_payouts");
  });

  it("returns the live rail only when config.stripe.live", () => {
    const config = loadConfig();
    const live = createPaymentRail({ ...config, stripe: { ...config.stripe, live: true, secretKey: "sk_test_x" } }, freshDb());
    expect(live.mode).toBe("live");
  });
});
