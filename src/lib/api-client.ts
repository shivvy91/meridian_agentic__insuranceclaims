/**
 * Browser-side helper for calling Meridian's JSON API from client components.
 * Same-origin fetch, so the `meridian_admin` cookie (when set) rides along automatically.
 */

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
  return { ok: res.ok, status: res.status, data: data as T | undefined, message: extractMessage(data, fallback) };
}
