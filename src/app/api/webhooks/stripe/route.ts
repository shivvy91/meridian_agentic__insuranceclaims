/**
 * Stripe webhook endpoint for Global Payouts status changes (v2 OutboundPayment events).
 *
 * - The raw body is verified against `Stripe-Signature` with STRIPE_WEBHOOK_SECRET before it is parsed.
 * - Without a secret, unsigned events are accepted ONLY in open local POC mode: Stripe rail mocked, no
 *   MERIDIAN_ADMIN_TOKEN configured, and not a production deployment. Anywhere else an unsigned event is
 *   rejected — unauthenticated payout updates would let anyone alter a claim's payment state.
 * - The body is size-limited while it is read (chunked uploads cannot exhaust memory).
 * - `processing` updates are acknowledged but not applied: Stripe does not guarantee delivery order, and the
 *   payment agent already records `processing` at creation, so a late one could only regress a settled payout.
 * - Unknown event types and payments that belong to no claim are acknowledged with 200 (Stripe stops retrying);
 *   a failure applying a known update returns 500 so Stripe redelivers.
 */
import { PayloadTooLargeError, isProductionDeployment, readBodyText } from "@/app/api/_lib/http";
import { loadConfig } from "@/core/config";
import { errorMessage } from "@/core/errors";
import { getMeridian } from "@/core/runtime";
import { parseOutboundPaymentEvent, verifyStripeSignature } from "@/integrations/stripe/webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Stripe events are a few KB; anything far larger is not a legitimate delivery. */
const MAX_PAYLOAD_BYTES = 1_000_000;

function reply(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function eventRef(body: unknown): { eventId?: string; eventType?: string } {
  if (!body || typeof body !== "object") return {};
  const { id, type } = body as { id?: unknown; type?: unknown };
  return {
    ...(typeof id === "string" ? { eventId: id.slice(0, 255) } : {}),
    ...(typeof type === "string" ? { eventType: type.slice(0, 255) } : {}),
  };
}

export async function POST(req: Request): Promise<Response> {
  const config = loadConfig();
  let payload: string;
  try {
    payload = await readBodyText(req, MAX_PAYLOAD_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) return reply({ error: "payload_too_large" }, 413);
    return reply({ error: "unreadable_body" }, 400);
  }

  const secret = config.stripe.webhookSecret;
  let verification: string;
  if (secret) {
    if (!verifyStripeSignature(payload, req.headers.get("stripe-signature"), secret)) {
      return reply({ error: "invalid_signature", message: "Stripe-Signature verification failed." }, 400);
    }
    verification = "signature_verified";
  } else if (!config.stripe.live && !config.security.adminToken && !isProductionDeployment()) {
    verification = "unverified: STRIPE_WEBHOOK_SECRET is not set — accepted only in open local POC mode (mock rail, no admin token, not production)";
  } else {
    return reply(
      { error: "webhook_secret_not_configured", message: "STRIPE_WEBHOOK_SECRET must be set to accept payout events on this deployment; event rejected." },
      400,
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(payload);
  } catch {
    return reply({ error: "invalid_json", message: "Webhook body is not valid JSON." }, 400);
  }
  const ref = eventRef(body);

  const update = parseOutboundPaymentEvent(body);
  if (!update) return reply({ received: true, ignored: true, reason: "not an outbound payment status event", ...ref, verification });
  if (update.status === "processing") {
    return reply({ received: true, ignored: true, reason: "non-terminal status (processing) is not applied", outboundPaymentId: update.outboundPaymentId, ...ref, verification });
  }

  try {
    const claim = await getMeridian().applyPayoutUpdate(update.outboundPaymentId, update.status, update.failureReason);
    return reply({
      received: true,
      outboundPaymentId: update.outboundPaymentId,
      status: update.status,
      matched: claim !== undefined,
      claimId: claim?.id ?? null,
      claimStatus: claim?.status ?? null,
      ...ref,
      verification,
    });
  } catch (err) {
    console.error(`[stripe-webhook] failed to apply ${update.outboundPaymentId} → ${update.status}: ${errorMessage(err)}`);
    return reply({ error: "internal_error", message: "Failed to apply the payout update; Stripe will redeliver." }, 500);
  }
}
