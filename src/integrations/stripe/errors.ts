/**
 * Errors raised by the Stripe payment rail (mock and live share them, so callers handle one shape).
 * Messages are safe for step state, audit details, and API responses: secrets are always redacted.
 */

/** Stripe's error `type` values (v1 and v2), plus local categories for config and connectivity problems. */
export type StripeErrorType =
  | "invalid_request_error"
  | "idempotency_error"
  | "api_error"
  | "card_error"
  | "rate_limit_error"
  | "authentication_error"
  | "permission_error"
  | "api_connection_error"
  | "temporary_session_expired"
  | "unknown";

export class StripeApiError extends Error {
  readonly status: number;
  readonly type: StripeErrorType;
  readonly code?: string;
  readonly param?: string;
  readonly requestId?: string;

  constructor(args: { message: string; status: number; type: StripeErrorType; code?: string; param?: string; requestId?: string }) {
    super(redactSecrets(args.message));
    this.name = "StripeApiError";
    this.status = args.status;
    this.type = args.type;
    this.code = args.code;
    this.param = args.param;
    this.requestId = args.requestId;
  }
}

/** The rail is not configured to perform the requested operation (missing env, unsupported flow). */
export class StripeConfigError extends Error {
  constructor(message: string) {
    super(redactSecrets(message));
    this.name = "StripeConfigError";
  }
}

const SECRET_PATTERNS: [RegExp, string][] = [
  [/\b(sk|rk)_(live|test)_[A-Za-z0-9]+/g, "$1_$2_[redacted]"], // secret / restricted API keys
  [/\bwhsec_[A-Za-z0-9]+/g, "whsec_[redacted]"], // webhook signing secrets
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]"], // anything that looks like an Authorization header value
];

/** Removes anything that looks like a Stripe credential. `extra` lets callers redact a configured key verbatim. */
export function redactSecrets(text: string, extra: (string | undefined)[] = []): string {
  let out = text;
  for (const secret of extra) {
    if (secret && secret.length >= 8) out = out.split(secret).join("[redacted]");
  }
  for (const [re, replacement] of SECRET_PATTERNS) out = out.replace(re, replacement);
  return out;
}

const KNOWN_TYPES: ReadonlySet<string> = new Set<StripeErrorType>([
  "invalid_request_error",
  "idempotency_error",
  "api_error",
  "card_error",
  "rate_limit_error",
  "authentication_error",
  "permission_error",
  "api_connection_error",
  "temporary_session_expired",
]);

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

/**
 * Builds a readable error from a Stripe error response. v1 and v2 both use
 * `{ error: { type, code, message, param, doc_url, user_message } }`; anything else falls back to the status.
 */
export function stripeErrorFromResponse(status: number, body: unknown, requestId?: string, extraSecrets: (string | undefined)[] = []): StripeApiError {
  const err = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  const e = err && typeof err === "object" ? (err as Record<string, unknown>) : {};
  const rawType = str(e.type);
  const type: StripeErrorType = rawType && KNOWN_TYPES.has(rawType) ? (rawType as StripeErrorType) : status === 429 ? "rate_limit_error" : status >= 500 ? "api_error" : "unknown";
  const code = str(e.code);
  const param = str(e.param);
  const detail = str(e.message) ?? str(e.user_message) ?? defaultMessage(status);
  const tags = [type, code].filter(Boolean).join("/");
  const where = param ? ` (param: ${param})` : "";
  const req = requestId ? ` [request ${requestId}]` : "";
  return new StripeApiError({
    message: redactSecrets(`Stripe API error ${status} (${tags}): ${detail}${where}${req}`, extraSecrets),
    status,
    type,
    code,
    param,
    requestId,
  });
}

function defaultMessage(status: number): string {
  if (status === 401) return "authentication failed — check STRIPE_SECRET_KEY";
  if (status === 403) return "the API key is not permitted to perform this request";
  if (status === 404) return "resource not found";
  if (status === 429) return "rate limited";
  if (status >= 500) return "Stripe had a problem processing the request";
  return "request failed";
}
