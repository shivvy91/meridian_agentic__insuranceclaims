/**
 * Browser admin session for the POC console. When MERIDIAN_ADMIN_TOKEN is set, mutating routes require
 * it (see requireAdmin). This route validates the token once and issues a SIGNED, EXPIRING session cookie
 * (HMAC of an expiry, keyed by the token — the token itself is never stored client-side) as an HttpOnly,
 * SameSite=Strict `meridian_admin` cookie. Sessions expire server-side and all die when the token rotates.
 *
 * With no token configured there is no session to start (`required: false`). Whether actions are then allowed is
 * requireAdmin's rule: only in local POC mode. On a production deployment, or with live integrations, they are
 * refused (503 admin_token_not_configured), so this answer says so and carries the same `reason`.
 */
import { z } from "zod";
import {
  ADMIN_COOKIE,
  type AdminTokenRequiredReason,
  adminTokenRequiredReason,
  crossSiteRejection,
  handleError,
  issueAdminSession,
  json,
  readJson,
  safeEqual,
} from "@/app/api/_lib/http";
import { loadConfig } from "@/core/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SESSION_SECONDS = 8 * 60 * 60;
const bodySchema = z.object({ token: z.string({ error: "token is required" }).trim().min(1, "token is required").max(512) });

/**
 * The answer when no admin token is configured, by why requireAdmin needs one (none: local POC mode, where every
 * action is allowed). A production deployment is read-only by design (the public showcase), so it is not told to set
 * a token; a server with live integrations is.
 */
const NO_TOKEN_MESSAGE: Record<AdminTokenRequiredReason | "poc", string> = {
  poc: "No admin token is configured — every action is allowed (POC mode).",
  production: "No admin token is configured, so there is no admin session to start: this deployment is read-only, and actions that change data are refused.",
  live_integrations:
    "No admin token is configured, so there is no admin session to start. Live integrations are enabled, so actions that change data are refused until MERIDIAN_ADMIN_TOKEN is set on this server; then sign in with it.",
};

function isHttps(req: Request): boolean {
  const forwarded = req.headers.get("x-forwarded-proto");
  return (forwarded ?? new URL(req.url).protocol.replace(":", "")).split(",")[0].trim() === "https";
}

function cookie(value: string, maxAge: number, secure: boolean): string {
  return [`${ADMIN_COOKIE}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${maxAge}`, ...(secure ? ["Secure"] : [])].join("; ");
}

/** POST { token } — sign in to the admin console. */
export async function POST(req: Request): Promise<Response> {
  const crossSite = crossSiteRejection(req);
  if (crossSite) return crossSite;
  try {
    const config = loadConfig();
    const configured = config.security.adminToken;
    if (!configured) {
      const reason = adminTokenRequiredReason(config);
      return json(reason ? { required: false, reason, message: NO_TOKEN_MESSAGE[reason] } : { required: false, message: NO_TOKEN_MESSAGE.poc });
    }
    const { token } = await readJson(req, bodySchema);
    if (!safeEqual(token, configured)) return json({ error: "That admin token is not valid.", code: "unauthorized" }, 401);
    return json({ required: true, message: "Admin session started for 8 hours." }, { headers: { "Set-Cookie": cookie(issueAdminSession(configured, SESSION_SECONDS), SESSION_SECONDS, isHttps(req)) } });
  } catch (err) {
    return handleError(err);
  }
}

/** DELETE — end the admin session. */
export async function DELETE(req: Request): Promise<Response> {
  return json({ message: "Admin session ended." }, { headers: { "Set-Cookie": cookie("", 0, isHttps(req)) } });
}
