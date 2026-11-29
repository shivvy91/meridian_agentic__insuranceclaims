/**
 * Stripe Global Payouts payment rail. `createPaymentRail` returns the live v2 adapter only when
 * `config.stripe.live` (key present AND "stripe" listed in MERIDIAN_LIVE_INTEGRATIONS); otherwise the
 * in-process mock persisted in the `stripe_objects` collection.
 */
import type { AppConfig } from "@/core/config";
import type { Database } from "@/core/db";
import type { PaymentRail } from "@/core/integrations";
import { createLivePaymentRail } from "./live";
import { createMockPaymentRail } from "./mock";

export function createPaymentRail(config: AppConfig, db: Database): PaymentRail {
  return config.stripe.live ? createLivePaymentRail(config.stripe) : createMockPaymentRail(db);
}

export { StripeApiError, StripeConfigError, redactSecrets, stripeErrorFromResponse, type StripeErrorType } from "./errors";
export { OUTBOUND_PAYMENTS_PATH, STRIPE_API_BASE, createLivePaymentRail, outboundPaymentToResult, type LiveRailOptions, type StripeLiveConfig } from "./live";
export { MOCK_FAILURE_HOOK, MOCK_FINANCIAL_ACCOUNT_ID, createMockPaymentRail, type MockRailOptions, type StripeMockObject } from "./mock";
export { failureReasonFrom, isTerminalFailure, parsePayoutStatus, toPayoutStatus } from "./status";
export {
  DEFAULT_TOLERANCE_SEC,
  OUTBOUND_PAYMENT_EVENT_PREFIX,
  buildStripeSignatureHeader,
  computeStripeSignature,
  parseOutboundPaymentEvent,
  parseSignatureHeader,
  verifyStripeSignature,
  type OutboundPaymentUpdate,
} from "./webhook";
