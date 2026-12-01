/**
 * Browser-side helper for calling Meridian's JSON API from client components.
 * Same-origin fetch, so the `meridian_admin` cookie (when set) rides along automatically.
 */
import type { AdminTokenRequiredReason } from "@/app/api/_lib/http";

export interface ApiResult<T = unknown> {
  ok: boolean;
  status: number;
  data: T | undefined;
  /** Human-readable outcome suitable for an aria-live region. */
  message: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

/**
 * Picks the most useful message from an API payload: `error` / `message` / `summary` at the top
 * level, then inside a nested `result` / `report` object; validation issues are appended.
 */
export function extractMessage(data: unknown, fallback: string): string {
  if (!isRecord(data)) return nonEmptyString(data) ?? fallback;
  const nested = [data.result, data.report].find(isRecord);
  const base =
    nonEmptyString(data.error) ??
    nonEmptyString(data.message) ??
    nonEmptyString(data.summary) ??
    (nested ? (nonEmptyString(nested.message) ?? nonEmptyString(nested.summary)) : undefined) ??
    fallback;
  const issues = Array.isArray(data.issues) ? data.issues.filter(isRecord) : [];
  if (issues.length === 0) return base;
  const detail = issues
    .slice(0, 4)
    .map((i) => {
      const path = nonEmptyString(i.path);
      const msg = nonEmptyString(i.message) ?? "invalid";
      return path ? `${path}: ${msg}` : msg;
    })
    .join("; ");
  return base.includes(detail) ? base : `${base} (${detail})`;
}

/**
 * The admin guard's 503 `admin_token_not_configured`, by its `reason`. On a production deployment (the public showcase)
 * the visitor cannot configure the server, so it is read-only and running Meridian locally is the way to try an action.
 * With live integrations on a server that is not a production deployment (typically a local run, where whoever is at
 * the button runs the server), it is not read-only: setting the token is the fix. With no recognized reason, the
 * wording is true in either case.
 */
const ADMIN_TOKEN_NOT_CONFIGURED: Record<AdminTokenRequiredReason | "unknown", string> = {
  production:
    "Switched off: this deployment is read-only (no admin token is configured), so actions that change data are refused. To try this one, run Meridian locally (README quick start).",
  live_integrations:
    "Live integrations are enabled and no MERIDIAN_ADMIN_TOKEN is configured on this server, so actions that change data are refused; set one and sign in on Integrations & Ops.",
  unknown:
    "Switched off: this server needs an admin token (it is a production deployment or has live integrations enabled) and none is configured, so actions that change data are refused.",
};

/**
 * The admin guard's refusals (requireAdmin), in words for the person at the button; the API's JSON stays as it is for
 * API clients. Its 503 says no admin token is configured, worded by why one is needed (above). Its 401 is recognized
 * by the WWW-Authenticate header only the guard sends, so the sign-in form's own 401 ("That admin token is not valid.")
 * keeps its message.
 */
function adminRefusalMessage(res: Response, data: unknown): string | undefined {
  if (res.status === 503 && isRecord(data) && data.code === "admin_token_not_configured") {
    const reason = data.reason === "production" || data.reason === "live_integrations" ? data.reason : "unknown";
    return ADMIN_TOKEN_NOT_CONFIGURED[reason];
  }
  if (res.status === 401 && res.headers.has("www-authenticate")) return "Actions that change data need an admin session (owner: sign in on Integrations & Ops).";
  return undefined;
}

export async function callApi<T = unknown>(endpoint: string, init: { method?: "GET" | "POST" | "DELETE"; body?: unknown } = {}): Promise<ApiResult<T>> {
  const method = init.method ?? "POST";
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      // Always send a JSON object on mutations so handlers can parse the body unconditionally.
      body: method === "GET" ? undefined : JSON.stringify(init.body ?? {}),
      credentials: "same-origin",
      cache: "no-store",
    });
  } catch {
    return { ok: false, status: 0, data: undefined, message: "Network error — the server could not be reached." };
  }

  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }
  const fallback = res.ok ? "Done." : res.status === 401 ? "Admin token required for this action." : `Request failed (HTTP ${res.status}).`;
  return { ok: res.ok, status: res.status, data: data as T | undefined, message: adminRefusalMessage(res, data) ?? extractMessage(data, fallback) };
}
