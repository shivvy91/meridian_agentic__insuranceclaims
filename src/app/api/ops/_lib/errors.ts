/**
 * Error mapping for the ops routes: Vercel API / configuration errors carry caller-safe messages (the token
 * is never in them), so they are surfaced instead of the generic opaque 500; everything else goes through
 * the shared handleError (ValidationError 400, NotFoundError 404, ConflictError 409, else 500).
 */
import { handleError, json } from "@/app/api/_lib/http";
import { VercelApiError, VercelConfigError } from "@/integrations/vercel";

export function opsErrorResponse(err: unknown): Response {
  if (err instanceof VercelApiError) return json({ error: err.message, code: "vercel_api_error" }, { status: 502 });
  if (err instanceof VercelConfigError) return json({ error: err.message, code: "vercel_not_configured" }, { status: 500 });
  return handleError(err);
}
