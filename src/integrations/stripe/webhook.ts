/**
 * Stripe webhook signature verification and OutboundPayment event parsing.
 *
 * Signature scheme (identical for v1 snapshot events and v2 thin events):
 *   Stripe-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>[,v1=…][,v0=…]
 * Several v1 entries appear while a signing secret is being rolled; any one matching is enough.
 * The raw body must be verified exactly as received — never a re-serialized JSON object.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { PayoutStatus } from "@/core/types";
import { failureReasonFrom, parsePayoutStatus } from "./status";
import { isStripeObjectId } from "./validate";

export const OUTBOUND_PAYMENT_EVENT_PREFIX = "v2.money_management.outbound_payment.";
export const OUTBOUND_PAYMENT_OBJECT_TYPE = "v2.money_management.outbound_payment";
export const DEFAULT_TOLERANCE_SEC = 300;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const TIMESTAMP_RE = /^\d{1,12}$/;

export interface ParsedSignatureHeader {
  timestamp: number;
  signatures: string[];
}

/** Parses `t=` and every `v1=` from a Stripe-Signature header; null when malformed. */
export function parseSignatureHeader(header: string | null | undefined): ParsedSignatureHeader | null {
  if (typeof header !== "string" || header.length === 0 || header.length > 4_096) return null;
  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t") {
      // A second, different timestamp makes the header ambiguous.
      if (!TIMESTAMP_RE.test(value) || (timestamp !== undefined && timestamp !== Number(value))) return null;
      timestamp = Number(value);
    } else if (key === "v1" && SHA256_HEX_RE.test(value)) {
      signatures.push(value.toLowerCase());
    }
  }
  return timestamp !== undefined && signatures.length > 0 ? { timestamp, signatures } : null;
}

export function computeStripeSignature(payload: string, secret: string, timestampSec: number): string {
  return createHmac("sha256", secret).update(`${timestampSec}.${payload}`, "utf8").digest("hex");
}

/** Builds a valid Stripe-Signature header — for tests and local webhook simulation. */
export function buildStripeSignatureHeader(payload: string, secret: string, timestampSec: number = Math.floor(Date.now() / 1000)): string {
  return `t=${timestampSec},v1=${computeStripeSignature(payload, secret, timestampSec)}`;
}

/**
 * True when `header` carries a v1 signature of `payload` under `secret`, made within `toleranceSec` of
 * `nowSec` (either direction; ≤ 0 disables the window). Never throws.
 */
export function verifyStripeSignature(payload: string, header: string | null, secret: string, toleranceSec = DEFAULT_TOLERANCE_SEC, nowSec?: number): boolean {
  if (typeof payload !== "string" || typeof secret !== "string" || secret.length === 0) return false;
  const parsed = parseSignatureHeader(header);
  if (!parsed) return false;
  const now = nowSec ?? Math.floor(Date.now() / 1000);
  if (toleranceSec > 0 && Math.abs(now - parsed.timestamp) > toleranceSec) return false;

  const expected = Buffer.from(computeStripeSignature(payload, secret, parsed.timestamp), "hex");
  let matched = false;
  for (const candidate of parsed.signatures) {
    const given = Buffer.from(candidate, "hex");
    // timingSafeEqual requires equal lengths; the header regex guarantees 32 bytes, this keeps it explicit.
    // Every candidate is compared (no early exit) so timing does not reveal which entry matched.
    if (given.length === expected.length && timingSafeEqual(given, expected)) matched = true;
  }
  return matched;
}

/* ───────────────────────────── Event parsing ───────────────────────────── */

export interface OutboundPaymentUpdate {
  outboundPaymentId: string;
  status: PayoutStatus;
  failureReason?: string;
}

type Json = Record<string, unknown>;

function obj(v: unknown): Json | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined;
}

/**
 * Extracts an OutboundPayment status change from a webhook body:
 *  - thin v2 events: `{ type: "v2.money_management.outbound_payment.posted", related_object: { id, type } }`
 *  - snapshot events: `{ type, data: { object: { id, status, status_details } } }`
 * Terminal types (posted/failed/returned/canceled) take their status from the type; `updated`/`created`
 * need a recognizable `status` in the snapshot (a thin `updated` event carries none → null).
 * Anything else — other event types, missing/invalid ids, a related object of another type — → null.
 */
export function parseOutboundPaymentEvent(body: unknown): OutboundPaymentUpdate | null {
  const event = obj(body);
  if (!event || typeof event.type !== "string" || !event.type.startsWith(OUTBOUND_PAYMENT_EVENT_PREFIX)) return null;
  const action = event.type.slice(OUTBOUND_PAYMENT_EVENT_PREFIX.length);

  const data = obj(event.data);
  const snapshot = obj(data?.object);
  const related = obj(event.related_object);
  if (related?.type !== undefined && related.type !== OUTBOUND_PAYMENT_OBJECT_TYPE) return null;
  if (snapshot?.object !== undefined && snapshot.object !== OUTBOUND_PAYMENT_OBJECT_TYPE) return null;

  const id = related?.id ?? snapshot?.id;
  if (!isStripeObjectId(id)) return null;
  if (related?.id !== undefined && snapshot?.id !== undefined && related.id !== snapshot.id) return null;

  const fromType = action === "updated" || action === "created" ? undefined : parsePayoutStatus(action);
  if (fromType === undefined && action !== "updated" && action !== "created") return null;
  const status = fromType ?? parsePayoutStatus(snapshot?.status);
  if (!status) return null;

  const failureReason = failureReasonFrom(status, snapshot?.status_details ?? data?.status_details);
  return { outboundPaymentId: id, status, ...(failureReason ? { failureReason } : {}) };
}
