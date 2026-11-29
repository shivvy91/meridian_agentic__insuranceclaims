/**
 * Live Stripe Global Payouts adapter — v2 Money Management OutboundPayments over `fetch`.
 *
 *   createPayout → POST /v2/money_management/outbound_payments
 *                  { from: { financial_account, currency }, to: { recipient, payout_method, currency },
 *                    amount: { value, currency }, description }            (value in minor units)
 *   getPayout    → GET  /v2/money_management/outbound_payments/{id}
 *
 * Every request sends `Authorization: Bearer <secret>` and the pinned `Stripe-Version` (mandatory for v2;
 * there is no account default to fall back on). POSTs carry the caller's `Idempotency-Key`, so retries of
 * network errors / 5xx / 429 are safe and reuse the same key.
 *
 * Recipient onboarding (v2 Accounts with the recipient configuration + a payout method collected through
 * Outbound Setup Intents with a `Stripe-Context` header) is out of scope for the POC: `ensureRecipient`
 * returns the pre-onboarded sandbox recipient from STRIPE_DEFAULT_RECIPIENT_ID / STRIPE_DEFAULT_PAYOUT_METHOD_ID.
 *
 * `statementDescriptor` is recorded in the claim file but not sent: whether v2 OutboundPayments accept it,
 * and its length limit per rail (v1 Treasury allowed 10 characters for ACH), is unverified.
 * The secret key never appears in errors, logs, or audit details.
 */
import type { AppConfig } from "@/core/config";
import type { CreatePayoutInput, PaymentRail, PayoutRecipient, PayoutRecipientInput, PayoutResult } from "@/core/integrations";
import { StripeApiError, StripeConfigError, redactSecrets, stripeErrorFromResponse } from "./errors";
import { failureReasonFrom, toPayoutStatus } from "./status";
import { assertObjectId, isStripeObjectId, validatePayoutInput } from "./validate";

export const STRIPE_API_BASE = "https://api.stripe.com";
export const OUTBOUND_PAYMENTS_PATH = "/v2/money_management/outbound_payments";

export type StripeLiveConfig = AppConfig["stripe"];

export interface LiveRailOptions {
  fetch?: typeof fetch;
  baseUrl?: string;
  /** Per-attempt timeout. */
  timeoutMs?: number;
  /** Extra attempts after the first for retryable failures (network, 429, 5xx). */
  maxRetries?: number;
  /** Base backoff between attempts (doubles per retry, capped at 2s). */
  retryDelayMs?: number;
  /** Fallback clock when a response lacks `created`. */
  now?: () => Date;
}

type Json = Record<string, unknown>;

const RECIPIENT_ONBOARDING_ERROR =
  "Stripe recipient onboarding is not implemented in this POC. Create a v2 Account with the recipient configuration, " +
  "attach a payout method (Outbound Setup Intents, sent with a Stripe-Context header for that account), then set " +
  "STRIPE_DEFAULT_RECIPIENT_ID and STRIPE_DEFAULT_PAYOUT_METHOD_ID to those ids.";

function isJsonObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** v2 timestamps are RFC 3339 strings; tolerate unix seconds too. */
function toIso(created: unknown, fallback: () => Date): string {
  if (typeof created === "string" && !Number.isNaN(Date.parse(created))) return new Date(created).toISOString();
  if (typeof created === "number" && Number.isFinite(created)) return new Date(created * 1000).toISOString();
  return fallback().toISOString();
}

/** Maps a v2 OutboundPayment body to a PayoutResult (status mapped defensively: unknown → processing). */
export function outboundPaymentToResult(body: unknown, now: () => Date = () => new Date()): PayoutResult {
  if (!isJsonObject(body) || !isStripeObjectId(body.id)) {
    throw new StripeApiError({ message: "Stripe returned an OutboundPayment without a valid id", status: 502, type: "api_error" });
  }
  const status = toPayoutStatus(body.status);
  const failureReason = failureReasonFrom(status, body.status_details);
  return {
    outboundPaymentId: body.id,
    status,
    createdAt: toIso(body.created, now),
    ...(failureReason ? { failureReason } : {}),
    mode: "live",
  };
}

function parseJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function shouldRetry(status: number, header: string | null): boolean {
  // Stripe-Should-Retry is authoritative when present.
  if (header === "true") return true;
  if (header === "false") return false;
  return status === 429 || status >= 500;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class LiveGlobalPayouts implements PaymentRail {
  readonly mode = "live" as const;
  readonly provider = "stripe_global_payouts" as const;
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly now: () => Date;

  constructor(
    private readonly config: StripeLiveConfig,
    opts: LiveRailOptions = {},
  ) {
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.baseUrl = (opts.baseUrl ?? STRIPE_API_BASE).replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxRetries = Math.max(0, opts.maxRetries ?? 1);
    this.retryDelayMs = Math.max(0, opts.retryDelayMs ?? 250);
    this.now = opts.now ?? (() => new Date());
  }

  private credentials(): { secretKey: string; apiVersion: string } {
    const secretKey = this.config.secretKey;
    if (!secretKey) throw new StripeConfigError("STRIPE_SECRET_KEY is not set; live Stripe payouts cannot be sent.");
    const apiVersion = this.config.apiVersion;
    if (!apiVersion) {
      throw new StripeConfigError(
        "STRIPE_API_VERSION is required in live mode: Stripe v2 APIs must be called with a pinned Stripe-Version " +
          "that includes v2 Money Management OutboundPayments for your account. Set STRIPE_API_VERSION and retry.",
      );
    }
    return { secretKey, apiVersion };
  }

  private async request(method: "GET" | "POST", path: string, opts: { body?: Json; idempotencyKey?: string } = {}): Promise<unknown> {
    const { secretKey, apiVersion } = this.credentials();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${secretKey}`,
      "Stripe-Version": apiVersion,
      Accept: "application/json",
    };
    if (opts.body) headers["Content-Type"] = "application/json";
    if (opts.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;
    const init: RequestInit = { method, headers, ...(opts.body ? { body: JSON.stringify(opts.body) } : {}) };
    // Only idempotent requests are retried: GETs, and POSTs that carry an Idempotency-Key.
    const attempts = method === "GET" || opts.idempotencyKey ? this.maxRetries + 1 : 1;

    let lastError: StripeApiError | undefined;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (attempt > 1) await sleep(Math.min(2_000, this.retryDelayMs * 2 ** (attempt - 2)));
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl}${path}`, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
      } catch (err) {
        const reason = err instanceof Error ? err.message || err.name : String(err);
        lastError = new StripeApiError({ message: redactSecrets(`Could not reach Stripe (${method} ${path}): ${reason}`, [secretKey]), status: 0, type: "api_connection_error" });
        continue;
      }
      const text = await res.text().catch(() => "");
      const body = parseJson(text);
      if (res.ok) {
        if (body === undefined) throw new StripeApiError({ message: `Stripe returned a non-JSON response for ${method} ${path}`, status: 502, type: "api_error" });
        return body;
      }
      lastError = stripeErrorFromResponse(res.status, body, res.headers.get("request-id") ?? undefined, [secretKey]);
      if (!shouldRetry(res.status, res.headers.get("stripe-should-retry"))) break;
    }
    throw lastError ?? new StripeApiError({ message: `Stripe request ${method} ${path} failed`, status: 0, type: "unknown" });
  }

  async ensureRecipient(_input: PayoutRecipientInput): Promise<PayoutRecipient> {
    const { defaultRecipientId, defaultPayoutMethodId } = this.config;
    if (!defaultRecipientId || !defaultPayoutMethodId) throw new StripeConfigError(RECIPIENT_ONBOARDING_ERROR);
    assertObjectId(defaultRecipientId, "STRIPE_DEFAULT_RECIPIENT_ID");
    assertObjectId(defaultPayoutMethodId, "STRIPE_DEFAULT_PAYOUT_METHOD_ID");
    return { recipientId: defaultRecipientId, payoutMethodId: defaultPayoutMethodId, mode: this.mode };
  }

  async createPayout(input: CreatePayoutInput): Promise<PayoutResult> {
    validatePayoutInput(input);
    const financialAccount = this.config.financialAccountId;
    if (!financialAccount) {
      throw new StripeConfigError("STRIPE_FINANCIAL_ACCOUNT_ID is required in live mode: it is the v2 FinancialAccount the outbound payment is funded from.");
    }
    assertObjectId(financialAccount, "STRIPE_FINANCIAL_ACCOUNT_ID");
    const body: Json = {
      from: { financial_account: financialAccount, currency: input.currency },
      to: { recipient: input.recipientId, payout_method: input.payoutMethodId, currency: input.currency },
      amount: { value: input.amountCents, currency: input.currency },
      description: input.description.slice(0, 500),
    };
    const res = await this.request("POST", OUTBOUND_PAYMENTS_PATH, { body, idempotencyKey: input.idempotencyKey });
    return outboundPaymentToResult(res, this.now);
  }

  async getPayout(outboundPaymentId: string): Promise<PayoutResult> {
    assertObjectId(outboundPaymentId, "id");
    const res = await this.request("GET", `${OUTBOUND_PAYMENTS_PATH}/${encodeURIComponent(outboundPaymentId)}`);
    return outboundPaymentToResult(res, this.now);
  }
}

export function createLivePaymentRail(config: StripeLiveConfig, opts: LiveRailOptions = {}): PaymentRail {
  return new LiveGlobalPayouts(config, opts);
}
