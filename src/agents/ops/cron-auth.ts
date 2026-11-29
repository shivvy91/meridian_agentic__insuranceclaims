/**
 * Authorization for the Vercel Cron endpoint (/api/cron/sla-sweep).
 *
 * Vercel Cron sends `Authorization: Bearer $CRON_SECRET` when the project defines CRON_SECRET. Policy:
 *   - CRON_SECRET set     → the request must present exactly that bearer token (constant-time compare).
 *   - CRON_SECRET not set → allowed only outside production (VERCEL_ENV / MERIDIAN_DEPLOYMENT ≠ "production"), so local runs and
 *                           previews work without setup while production fails closed.
 * The secret is never echoed; rejections carry only a reason code.
 */
import { createHash, timingSafeEqual } from "node:crypto";

export type CronAuthFailure = "missing_authorization" | "invalid_authorization" | "cron_secret_not_configured";

export type CronAuthResult =
  | { ok: true; via: "bearer" | "open_outside_production" }
  | { ok: false; status: 401; reason: CronAuthFailure };

export interface CronAuthInput {
  /** Raw Authorization header value (null when absent). */
  authorization: string | null | undefined;
  /** Configured CRON_SECRET; blank counts as unset. */
  cronSecret: string | undefined;
  /** process.env.VERCEL_ENV ("production" | "preview" | "development" | undefined). */
  vercelEnv: string | undefined;
  /** process.env.MERIDIAN_DEPLOYMENT — "production" marks a self-hosted production deployment. */
  deployment?: string | undefined;
}

/** Extracts the token from `Bearer <token>` (scheme case-insensitive); undefined when malformed. */
export function bearerToken(header: string | null | undefined): string | undefined {
  const match = /^\s*Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  return match ? match[1] : undefined;
}

/**
 * Constant-time string equality. Both sides are hashed first so the comparison runs on equal-length
 * buffers and neither the secret's length nor a matching prefix leaks through timing.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const da = createHash("sha256").update(a, "utf8").digest();
  const db = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(da, db);
}

export function authorizeCronRequest(input: CronAuthInput): CronAuthResult {
  const secret = input.cronSecret?.trim();
  if (!secret) {
    return input.vercelEnv === "production" || input.deployment === "production"
      ? { ok: false, status: 401, reason: "cron_secret_not_configured" }
      : { ok: true, via: "open_outside_production" };
  }
  const presented = bearerToken(input.authorization);
  if (presented === undefined) return { ok: false, status: 401, reason: "missing_authorization" };
  return constantTimeEqual(presented, secret) ? { ok: true, via: "bearer" } : { ok: false, status: 401, reason: "invalid_authorization" };
}
