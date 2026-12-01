/**
 * Shared helpers for Meridian's JSON route handlers (also imported by the ops routes).
 *
 *  - json(): JSON response with no-store caching.
 *  - handleError(): typed service errors → HTTP status; unexpected errors → opaque 500 (never a stack).
 *  - requireAdmin(): guards mutating routes — same-origin check (CSRF), then the admin token (Bearer header or a
 *    signed, expiring session cookie). With no token configured it allows all requests in local POC mode, but
 *    FAILS CLOSED on a production deployment or whenever any live integration is enabled.
 *  - readJson(): streams + size-limits the body, requires application/json, validates with Zod (ValidationError).
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { loadConfig, type AppConfig } from "@/core/config";
import { ConflictError, NotFoundError, ValidationError, toValidationIssues, type ValidationIssue } from "@/core/errors";

export const ADMIN_COOKIE = "meridian_admin";
/** Bodies above this are rejected before parsing (FNOL narratives are capped at 20k chars). */
export const MAX_BODY_BYTES = 256 * 1024;

export interface ErrorBody {
  error: string;
  code: string;
  issues?: ValidationIssue[];
  errorId?: string;
  /** requireAdmin's 503 `admin_token_not_configured` only: why this server needs a token (adminTokenRequiredReason). */
  reason?: AdminTokenRequiredReason;
}

export function json(data: unknown, init?: number | ResponseInit): Response {
  const base: ResponseInit = typeof init === "number" ? { status: init } : (init ?? {});
  const headers = new Headers(base.headers);
  if (!headers.has("Cache-Control")) headers.set("Cache-Control", "no-store");
  return Response.json(data, { ...base, headers });
}

function errorResponse(status: number, body: ErrorBody, headers?: HeadersInit): Response {
  return json(body, { status, headers });
}

function isZodError(err: unknown): err is z.core.$ZodError {
  return err instanceof z.core.$ZodError;
}

/** Maps an error to a JSON response. Messages of typed errors are caller-safe by contract; others are not echoed. */
export function handleError(err: unknown): Response {
  if (err instanceof ValidationError) return errorResponse(400, { error: err.message, code: err.code, issues: err.issues });
  if (isZodError(err)) {
    const issues = toValidationIssues(err.issues);
    return errorResponse(400, { error: "Invalid request", code: "validation_error", issues });
  }
  if (err instanceof NotFoundError) return errorResponse(404, { error: err.message, code: err.code });
  if (err instanceof ConflictError) return errorResponse(409, { error: err.message, code: err.code });

  const errorId = randomUUID();
  // Server-side log only; the client gets an opaque id to correlate with it.
  console.error(`[meridian] unhandled API error ${errorId}:`, err);
  return errorResponse(500, { error: "Internal server error", code: "internal_error", errorId });
}

/* ───────────────────────────── Admin guard ───────────────────────────── */

/** Constant-time string comparison (hashing first equalizes lengths, so length is not leaked either). */
export function safeEqual(a: string, b: string): boolean {
  const da = createHash("sha256").update(a, "utf8").digest();
  const db = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(da, db);
}

export function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}

function bearerToken(header: string | null): string | undefined {
  const match = header?.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : undefined;
}

/** A production deployment: Vercel production, or a self-hosted deployment that declares MERIDIAN_DEPLOYMENT=production. */
export function isProductionDeployment(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.VERCEL_ENV === "production" || env.MERIDIAN_DEPLOYMENT === "production";
}

/** Why the open (no-token) POC mode is refused: a production deployment, or (outside production) a live integration. */
export type AdminTokenRequiredReason = "production" | "live_integrations";

/**
 * Why this server must have an admin token, or undefined in local POC mode (not production, every integration mocked).
 * A production deployment says "production" even when integrations are live as well.
 */
export function adminTokenRequiredReason(
  config: AppConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): AdminTokenRequiredReason | undefined {
  if (isProductionDeployment(env)) return "production";
  if (config.stripe.live || config.salesforce.live || config.email.live || config.vercel.live) return "live_integrations";
  return undefined;
}

/** The open (no-token) POC mode is only allowed locally with every integration mocked. */
export function adminTokenMandatory(config: AppConfig, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return adminTokenRequiredReason(config, env) !== undefined;
}

/* Signed admin session cookie: "v1.<expiresAtSeconds>.<base64url HMAC-SHA256(token, label + exp)>".
 * The raw token never leaves the server; sessions expire server-side and all die when the token rotates. */
const SESSION_LABEL = "meridian-admin-session:v1:";

function sessionMac(adminToken: string, exp: number): string {
  return createHmac("sha256", adminToken).update(`${SESSION_LABEL}${exp}`).digest("base64url");
}

export function issueAdminSession(adminToken: string, ttlSeconds: number, nowMs: number = Date.now()): string {
  const exp = Math.floor(nowMs / 1000) + ttlSeconds;
  return `v1.${exp}.${sessionMac(adminToken, exp)}`;
}

export function verifyAdminSession(value: string | undefined, adminToken: string, nowMs: number = Date.now()): boolean {
  const parts = value?.split(".");
  if (!parts || parts.length !== 3 || parts[0] !== "v1" || !/^\d{1,12}$/.test(parts[1])) return false;
  const exp = Number(parts[1]);
  const macOk = safeEqual(parts[2], sessionMac(adminToken, exp));
  return macOk && exp * 1000 > nowMs;
}

/**
 * CSRF defense for cookie-authenticated (or unauthenticated POC-mode) mutations: browsers send
 * Sec-Fetch-Site / Origin on cross-site requests — reject anything that is not same-origin. Non-browser
 * clients (curl, Vercel Cron, server-to-server) send neither and are unaffected.
 */
export function crossSiteRejection(req: Request): Response | null {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") {
    return errorResponse(403, { error: "Cross-site request rejected.", code: "cross_site_request" });
  }
  const origin = req.headers.get("origin");
  if (origin && origin !== "null") {
    const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? new URL(req.url).host;
    let originHost: string | undefined;
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = undefined;
    }
    if (originHost !== host.split(",")[0].trim()) {
      return errorResponse(403, { error: "Cross-origin request rejected.", code: "cross_site_request" });
    }
  } else if (origin === "null") {
    return errorResponse(403, { error: "Opaque-origin request rejected.", code: "cross_site_request" });
  }
  return null;
}

export interface RequireAdminOptions {
  config?: AppConfig;
  env?: Readonly<Record<string, string | undefined>>;
  nowMs?: number;
}

/**
 * Guards a mutating route. Returns a Response to send (403 cross-site, 401 bad/missing credential,
 * 503 token required but not configured) or null to proceed.
 *  - Credentials: `Authorization: Bearer <MERIDIAN_ADMIN_TOKEN>` (API clients) or a valid signed `meridian_admin`
 *    session cookie issued by POST /api/admin/session (browser console).
 *  - No token configured: allowed only in local POC mode (see adminTokenMandatory); otherwise fail closed. The 503
 *    also carries `reason` ("production" | "live_integrations") so the dashboard can word it for the person at the button.
 */
export function requireAdmin(req: Request, adminToken: string | undefined = loadConfig().security.adminToken, opts: RequireAdminOptions = {}): Response | null {
  const crossSite = crossSiteRejection(req);
  if (crossSite) return crossSite;
  if (!adminToken) {
    const reason = adminTokenRequiredReason(opts.config ?? loadConfig(), opts.env ?? process.env);
    if (!reason) return null;
    return errorResponse(503, {
      error: "MERIDIAN_ADMIN_TOKEN must be configured on a production deployment or when live integrations are enabled.",
      code: "admin_token_not_configured",
      reason,
    });
  }
  // Evaluate both credentials (no short-circuit) so timing does not reveal which one was checked.
  const bearer = bearerToken(req.headers.get("authorization"));
  const bearerOk = bearer ? safeEqual(bearer, adminToken) : false;
  const sessionOk = verifyAdminSession(readCookie(req.headers.get("cookie"), ADMIN_COOKIE), adminToken, opts.nowMs);
  if (bearerOk || sessionOk) return null;
  return errorResponse(
    401,
    {
      error: "This action needs an admin session: in a browser, sign in on Integrations & Ops; API clients send Authorization: Bearer <MERIDIAN_ADMIN_TOKEN>.",
      code: "unauthorized",
    },
    { "WWW-Authenticate": 'Bearer realm="meridian"' },
  );
}

/* ───────────────────────────── Body parsing ───────────────────────────── */

export class PayloadTooLargeError extends ValidationError {
  constructor(maxBytes: number) {
    super(`Request body exceeds ${maxBytes} bytes`, [{ path: "", message: "body too large" }]);
  }
}

/**
 * Reads a request body as UTF-8 while enforcing `maxBytes` DURING the read (chunked bodies without a
 * Content-Length cannot exhaust memory). Throws PayloadTooLargeError.
 */
export async function readBodyText(req: Request, maxBytes: number): Promise<string> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) throw new PayloadTooLargeError(maxBytes);
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new PayloadTooLargeError(maxBytes);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * Reads and validates a JSON body. An empty body is treated as `{}` so endpoints whose fields are all
 * optional accept a bare POST. A non-empty body must be sent as application/json (blocks text/plain
 * form-post CSRF). Throws ValidationError for oversize bodies, wrong content type, malformed JSON, or schema failures.
 */
export async function readJson<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  const text = await readBodyText(req, MAX_BODY_BYTES);
  let raw: unknown = {};
  if (text.trim() !== "") {
    const contentType = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      throw new ValidationError("Request body must be sent with Content-Type: application/json", [{ path: "", message: "unsupported content type" }]);
    }
    try {
      raw = JSON.parse(text);
    } catch {
      throw new ValidationError("Request body must be valid JSON", [{ path: "", message: "malformed JSON" }]);
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issues = toValidationIssues(parsed.error.issues);
    const summary = issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ");
    throw new ValidationError(`Invalid request: ${summary}`, issues);
  }
  return parsed.data;
}

/** Parses an optional positive integer query parameter (e.g. `?limit=`), throwing ValidationError when malformed. */
export function intParam(url: URL, name: string, opts: { min?: number; max?: number } = {}): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null || raw.trim() === "") return undefined;
  const n = Number(raw);
  const min = opts.min ?? 1;
  const max = opts.max ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ValidationError(`${name} must be an integer between ${min} and ${max}`, [{ path: name, message: "invalid integer" }]);
  }
  return n;
}
