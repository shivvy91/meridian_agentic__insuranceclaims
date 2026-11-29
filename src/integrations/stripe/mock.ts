/**
 * In-process Stripe Global Payouts (v2 Money Management) sandbox, persisted in the `stripe_objects` collection.
 *
 * Simulated objects (shapes follow the v2 API closely enough for the claim file and UI to look real):
 *   - recipient Account  `acct_mock_…`  (`v2.core.account`, recipient configuration) — one per payee email
 *   - payout method      `usba_mock_…`  (US bank account attached to the recipient)
 *   - OutboundPayment    `obp_mock_…`   lifecycle `processing` → `posted` on the first retrieve after creation
 *   - idempotency record per Idempotency-Key: a replay returns the same OutboundPayment; reusing a key
 *     with different parameters is rejected like Stripe does (400 idempotency_error)
 *
 * Deterministic failure hook: a recipient whose email contains "+fail" gets `failed` (reason
 * `payout_method_declined`) instead of `posted`, so the failure path can be demoed and tested offline.
 * Bank tokens are never stored — only a short fingerprint.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Database } from "@/core/db";
import type { CreatePayoutInput, PaymentRail, PayoutRecipient, PayoutRecipientInput, PayoutResult } from "@/core/integrations";
import type { PayoutStatus } from "@/core/types";
import { StripeApiError } from "./errors";
import { failureReasonFrom } from "./status";
import { assertObjectId, validatePayoutInput } from "./validate";

export const MOCK_FINANCIAL_ACCOUNT_ID = "fa_mock_meridian_claims";
export const MOCK_FAILURE_HOOK = "+fail";

interface MockAccount {
  id: string;
  object: "v2.core.account";
  created: string;
  livemode: false;
  display_name: string;
  contact_email: string;
  configuration: { recipient: { capabilities: { bank_accounts: { local: { status: "active" } } } } };
  default_payout_method: string;
  metadata: { first_claim_id: string };
}

interface MockPayoutMethod {
  id: string;
  object: "v2.money_management.payout_method";
  created: string;
  livemode: false;
  type: "bank_account";
  recipient: string;
  bank_account: { bank_name: string; country: "US"; last4: string; token_fingerprint?: string };
}

interface MockOutboundPayment {
  id: string;
  object: "v2.money_management.outbound_payment";
  created: string;
  livemode: false;
  amount: { value: number; currency: "usd" };
  from: { financial_account: string; currency: "usd" };
  to: { recipient: string; payout_method: string; currency: "usd" };
  description: string;
  statement_descriptor?: string;
  status: PayoutStatus;
  status_details: { failed?: { reason: string } };
  status_transitions: { posted_at?: string; failed_at?: string };
  metadata: { claim_id: string };
}

interface MockIdempotencyRecord {
  id: string;
  object: "idempotency_key";
  created: string;
  key: string;
  request_fingerprint: string;
  outbound_payment: string;
}

export type StripeMockObject = MockAccount | MockPayoutMethod | MockOutboundPayment | MockIdempotencyRecord;

export interface MockRailOptions {
  /** Clock for object timestamps (defaults to wall time). */
  now?: () => Date;
  financialAccountId?: string;
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** Stripe-looking random suffix, e.g. "4Q9mZr2LkT0bWx7a". */
function token(length = 16): string {
  const bytes = randomBytes(length);
  let out = "";
  for (const b of bytes) out += BASE62[b % BASE62.length];
  return out;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function notFound(kind: string, id: string, param: string): StripeApiError {
  return new StripeApiError({ message: `No such ${kind}: '${id}'`, status: 404, type: "invalid_request_error", code: "resource_missing", param });
}

/** Fingerprint of the parameters an Idempotency-Key was first used with. */
function requestFingerprint(input: CreatePayoutInput): string {
  return sha256(
    JSON.stringify([input.recipientId, input.payoutMethodId, input.amountCents, input.currency, input.description, input.statementDescriptor ?? null, input.claimId]),
  ).slice(0, 32);
}

const locks = new WeakMap<Database, Promise<unknown>>();

/** Serializes read-modify-write sequences on one database (check-then-create must be atomic for idempotency). */
function serialized<T>(db: Database, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(db) ?? Promise.resolve()).then(fn);
  locks.set(
    db,
    run.catch(() => undefined),
  );
  return run;
}

class MockGlobalPayouts implements PaymentRail {
  readonly mode = "mock" as const;
  readonly provider = "stripe_global_payouts" as const;
  private readonly now: () => Date;
  private readonly financialAccountId: string;

  constructor(
    private readonly db: Database,
    opts: MockRailOptions = {},
  ) {
    this.now = opts.now ?? (() => new Date());
    this.financialAccountId = opts.financialAccountId ?? MOCK_FINANCIAL_ACCOUNT_ID;
  }

  private get objects() {
    return this.db.collection<StripeMockObject>("stripe_objects");
  }

  private async getObject<K extends StripeMockObject["object"]>(id: string, object: K): Promise<Extract<StripeMockObject, { object: K }> | undefined> {
    const found = await this.objects.get(id);
    return found && found.object === object ? (found as Extract<StripeMockObject, { object: K }>) : undefined;
  }

  ensureRecipient(input: PayoutRecipientInput): Promise<PayoutRecipient> {
    const email = input.email.trim().toLowerCase();
    if (!email.includes("@")) {
      return Promise.reject(new StripeApiError({ message: "contact_email must be a valid email address", status: 400, type: "invalid_request_error", code: "parameter_invalid", param: "contact_email" }));
    }
    return serialized(this.db, async () => {
      const existing = (await this.objects.list()).find((o): o is MockAccount => o.object === "v2.core.account" && o.contact_email === email);
      if (existing) return { recipientId: existing.id, payoutMethodId: existing.default_payout_method, mode: this.mode };

      const created = this.now().toISOString();
      const account: MockAccount = {
        id: `acct_mock_${token()}`,
        object: "v2.core.account",
        created,
        livemode: false,
        display_name: input.displayName.trim().slice(0, 200) || "Claimant",
        contact_email: email,
        configuration: { recipient: { capabilities: { bank_accounts: { local: { status: "active" } } } } },
        default_payout_method: `usba_mock_${token()}`,
        metadata: { first_claim_id: input.claimId },
      };
      const method: MockPayoutMethod = {
        id: account.default_payout_method,
        object: "v2.money_management.payout_method",
        created,
        livemode: false,
        type: "bank_account",
        recipient: account.id,
        bank_account: {
          bank_name: "STRIPE TEST BANK",
          country: "US",
          last4: "6789",
          ...(input.bankToken ? { token_fingerprint: sha256(input.bankToken).slice(0, 16) } : {}),
        },
      };
      await this.objects.upsert(account);
      await this.objects.upsert(method);
      return { recipientId: account.id, payoutMethodId: method.id, mode: this.mode };
    });
  }

  async createPayout(input: CreatePayoutInput): Promise<PayoutResult> {
    validatePayoutInput(input);
    return serialized(this.db, async () => {
      const idemId = `idem_${sha256(input.idempotencyKey).slice(0, 32)}`;
      const fingerprint = requestFingerprint(input);
      const prior = await this.getObject(idemId, "idempotency_key");
      if (prior) {
        if (prior.request_fingerprint !== fingerprint) {
          throw new StripeApiError({
            message: "Keys for idempotent requests can only be used with the same parameters they were first used with.",
            status: 400,
            type: "idempotency_error",
            code: "idempotency_key_in_use",
          });
        }
        const replay = await this.getObject(prior.outbound_payment, "v2.money_management.outbound_payment");
        if (replay) return this.toResult(replay);
      }

      const recipient = await this.getObject(input.recipientId, "v2.core.account");
      if (!recipient) throw notFound("account", input.recipientId, "to.recipient");
      const method = await this.getObject(input.payoutMethodId, "v2.money_management.payout_method");
      if (!method) throw notFound("payout method", input.payoutMethodId, "to.payout_method");
      if (method.recipient !== recipient.id) {
        throw new StripeApiError({
          message: `Payout method ${method.id} does not belong to recipient ${recipient.id}`,
          status: 400,
          type: "invalid_request_error",
          code: "parameter_invalid",
          param: "to.payout_method",
        });
      }

      const created = this.now().toISOString();
      const payment: MockOutboundPayment = {
        id: `obp_mock_${token()}`,
        object: "v2.money_management.outbound_payment",
        created,
        livemode: false,
        amount: { value: input.amountCents, currency: "usd" },
        from: { financial_account: this.financialAccountId, currency: "usd" },
        to: { recipient: recipient.id, payout_method: method.id, currency: "usd" },
        description: input.description.slice(0, 500),
        ...(input.statementDescriptor ? { statement_descriptor: input.statementDescriptor } : {}),
        status: "processing",
        status_details: {},
        status_transitions: {},
        metadata: { claim_id: input.claimId },
      };
      await this.objects.upsert(payment);
      await this.objects.upsert({ id: idemId, object: "idempotency_key", created, key: input.idempotencyKey, request_fingerprint: fingerprint, outbound_payment: payment.id });
      return this.toResult(payment);
    });
  }

  async getPayout(outboundPaymentId: string): Promise<PayoutResult> {
    assertObjectId(outboundPaymentId, "id");
    return serialized(this.db, async () => {
      const payment = await this.getObject(outboundPaymentId, "v2.money_management.outbound_payment");
      if (!payment) throw notFound("outbound payment", outboundPaymentId, "id");
      if (payment.status !== "processing") return this.toResult(payment);

      // First retrieve after creation settles the payment (the sandbox has no real ACH latency).
      const recipient = await this.getObject(payment.to.recipient, "v2.core.account");
      const at = this.now().toISOString();
      if (recipient?.contact_email.includes(MOCK_FAILURE_HOOK)) {
        payment.status = "failed";
        payment.status_details = { failed: { reason: "payout_method_declined" } };
        payment.status_transitions.failed_at = at;
      } else {
        payment.status = "posted";
        payment.status_transitions.posted_at = at;
      }
      await this.objects.upsert(payment);
      return this.toResult(payment);
    });
  }

  private toResult(payment: MockOutboundPayment): PayoutResult {
    const reason = failureReasonFrom(payment.status, payment.status_details);
    return {
      outboundPaymentId: payment.id,
      status: payment.status,
      createdAt: payment.created,
      ...(reason ? { failureReason: `${reason} [mock: recipient email contains "${MOCK_FAILURE_HOOK}"]` } : {}),
      mode: this.mode,
    };
  }
}

export function createMockPaymentRail(db: Database, opts: MockRailOptions = {}): PaymentRail {
  return new MockGlobalPayouts(db, opts);
}
