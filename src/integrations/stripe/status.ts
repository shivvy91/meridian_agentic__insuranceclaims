/**
 * Stripe v2 OutboundPayment status vocabulary → Meridian PayoutStatus, plus readable failure reasons.
 *
 * Documented v2 statuses: processing, posted, failed, returned, canceled. Stripe can add values to an
 * enum without a version bump, so API responses are mapped defensively (`toPayoutStatus`: unknown →
 * "processing", i.e. "not settled yet") while webhook parsing is strict (`parsePayoutStatus`), because an
 * unrecognized status must never regress a settled payment.
 */
import type { PayoutStatus } from "@/core/types";

const STATUS_MAP: Readonly<Record<string, PayoutStatus>> = {
  processing: "processing",
  posted: "posted",
  failed: "failed",
  returned: "returned",
  canceled: "canceled",
  cancelled: "canceled",
};

/** Known status string → PayoutStatus; anything else → undefined. */
export function parsePayoutStatus(raw: unknown): PayoutStatus | undefined {
  if (typeof raw !== "string") return undefined;
  return STATUS_MAP[raw.trim().toLowerCase()];
}

/** Defensive mapping for API responses: unknown or missing → "processing". */
export function toPayoutStatus(raw: unknown): PayoutStatus {
  return parsePayoutStatus(raw) ?? "processing";
}

export function isTerminalFailure(status: PayoutStatus): boolean {
  return status === "failed" || status === "returned" || status === "canceled";
}

function reasonFrom(details: unknown, key: string): string | undefined {
  if (!details || typeof details !== "object") return undefined;
  const entry = (details as Record<string, unknown>)[key];
  if (!entry || typeof entry !== "object") return undefined;
  const reason = (entry as Record<string, unknown>).reason;
  return typeof reason === "string" && reason.trim() !== "" ? reason.trim() : undefined;
}

/** "payout_method_declined" → "payout method declined". Reason codes are not mapped to prose we cannot verify. */
function humanize(code: string): string {
  return code.replace(/[_.]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
}

/**
 * Readable failure reason from an OutboundPayment's `status_details` (`{ failed: { reason } }`,
 * `{ returned: { reason } }`, …) for a non-settled terminal status; undefined otherwise.
 */
/** Reason codes from Stripe are short snake_case identifiers; anything else is truncated/neutralized. */
const MAX_REASON_CODE_CHARS = 80;

export function failureReasonFrom(status: PayoutStatus, statusDetails: unknown): string | undefined {
  if (!isTerminalFailure(status)) return undefined;
  const rawCode = reasonFrom(statusDetails, status) ?? reasonFrom(statusDetails, status === "canceled" ? "cancelled" : status);
  const code = rawCode?.replace(/[^\w.-]/g, "_").slice(0, MAX_REASON_CODE_CHARS);
  return code ? `Stripe reported the outbound payment ${status}: ${humanize(code)} (${code})` : `Stripe reported the outbound payment ${status}`;
}
