/**
 * Request validation shared by the mock and live rails. Failures mirror Stripe's own 400
 * `invalid_request_error` responses so callers see the same error shape in either mode.
 */
import type { CreatePayoutInput } from "@/core/integrations";
import { StripeApiError } from "./errors";

/** Stripe object ids are `prefix_` + alphanumerics; anything else is rejected before it reaches a URL path. */
const OBJECT_ID_RE = /^[A-Za-z0-9]+_[A-Za-z0-9_]{1,250}$/;
const MAX_IDEMPOTENCY_KEY = 255;

function invalid(message: string, param: string, code = "parameter_invalid"): StripeApiError {
  return new StripeApiError({ message, status: 400, type: "invalid_request_error", code, param });
}

export function isStripeObjectId(id: unknown): id is string {
  return typeof id === "string" && OBJECT_ID_RE.test(id);
}

export function assertObjectId(id: unknown, param: string): asserts id is string {
  if (!isStripeObjectId(id)) throw invalid(`${param} is not a valid Stripe object id`, param);
}

export function validatePayoutInput(input: CreatePayoutInput): void {
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) {
    throw invalid("amount.value must be a positive integer number of minor units (cents)", "amount.value", "parameter_invalid_integer");
  }
  if (input.currency !== "usd") throw invalid(`currency "${String(input.currency)}" is not supported; this rail pays out in usd`, "amount.currency");
  assertObjectId(input.recipientId, "to.recipient");
  assertObjectId(input.payoutMethodId, "to.payout_method");
  const key = input.idempotencyKey;
  if (typeof key !== "string" || key.trim() === "" || key.length > MAX_IDEMPOTENCY_KEY) {
    throw invalid(`Idempotency-Key must be a non-empty string of at most ${MAX_IDEMPOTENCY_KEY} characters`, "Idempotency-Key", "parameter_missing");
  }
}
