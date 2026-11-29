/**
 * Live email adapter: Resend REST API (POST https://api.resend.com/emails, Bearer API key).
 *
 *  - `redirectAllTo` (MERIDIAN_EMAIL_REDIRECT_TO) sends every letter to a demo inbox instead of the claimant,
 *    with the subject prefixed `[redirected from <original>]` so the demo reader can see who it was for.
 *  - Errors are mapped to EmailDeliveryError with the provider's status/name/message; the API key is never
 *    included (and is scrubbed from any provider text that happens to echo it).
 *  - `fetch` is injectable so tests never touch the network.
 */
import type { EmailMessage, EmailSender, EmailSendResult } from "@/core/integrations";

export const RESEND_API_URL = "https://api.resend.com/emails";
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_ERROR_TEXT = 300;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface ResendOptions {
  apiKey: string;
  /** Used when a message has no `from` of its own. */
  defaultFrom?: string;
  redirectAllTo?: string;
  fetch?: FetchLike;
  now?: () => Date;
  timeoutMs?: number;
}

export class EmailDeliveryError extends Error {
  readonly provider = "resend" as const;
  /** HTTP status from Resend (undefined for network/timeout failures). */
  readonly status?: number;
  /** Resend's error name, e.g. "validation_error", "rate_limit_exceeded". */
  readonly providerCode?: string;
  /** True for failures worth retrying later (429, 5xx, network). */
  readonly retryable: boolean;

  constructor(message: string, opts: { status?: number; providerCode?: string; retryable: boolean }) {
    super(message);
    this.name = "EmailDeliveryError";
    this.status = opts.status;
    this.providerCode = opts.providerCode;
    this.retryable = opts.retryable;
  }
}

/** Resend tag values allow ASCII letters, digits, underscores and dashes only. */
function tagValue(v: string): string {
  return v.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 256) || "none";
}

/** Header-safe single line (no CR/LF). */
function headerLine(v: string): string {
  return v.replace(/[\r\n]+/g, " ").trim();
}

export interface ResendPayload {
  from: string;
  to: string[];
  subject: string;
  html: string;
  text: string;
  reply_to?: string;
  tags: { name: string; value: string }[];
}

/** The JSON body for POST /emails, with the redirect applied. Pure (exported for tests). */
export function buildResendPayload(message: EmailMessage, opts: Pick<ResendOptions, "defaultFrom" | "redirectAllTo">): ResendPayload {
  const redirect = opts.redirectAllTo?.trim();
  const subject = headerLine(message.subject);
  const from = headerLine(message.from || opts.defaultFrom || "");
  if (!from) throw new EmailDeliveryError("Cannot send email: no sender address configured (MERIDIAN_FROM_EMAIL)", { retryable: false });
  return {
    from,
    to: [headerLine(redirect || message.to)],
    subject: redirect ? `[redirected from ${headerLine(message.to)}] ${subject}` : subject,
    html: message.html,
    text: message.text,
    ...(message.replyTo ? { reply_to: headerLine(message.replyTo) } : {}),
    tags: [
      { name: "claim_id", value: tagValue(message.claimId) },
      { name: "kind", value: tagValue(message.kind) },
    ],
  };
}

function scrub(text: string, apiKey: string): string {
  let out = text;
  if (apiKey) out = out.split(apiKey).join("[redacted]");
  // Resend keys are "re_…"; scrub anything key-shaped even if it is not ours.
  out = out.replace(/\bre_[A-Za-z0-9_]{8,}/g, "[redacted]").replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
  out = out.replace(/\s+/g, " ").trim();
  return out.length > MAX_ERROR_TEXT ? `${out.slice(0, MAX_ERROR_TEXT)}…` : out;
}

async function readErrorBody(res: Response): Promise<{ name?: string; message?: string }> {
  try {
    const body: unknown = await res.json();
    if (body && typeof body === "object") {
      const b = body as Record<string, unknown>;
      return {
        name: typeof b.name === "string" ? b.name : undefined,
        message: typeof b.message === "string" ? b.message : typeof b.error === "string" ? b.error : undefined,
      };
    }
  } catch {
    /* non-JSON error body */
  }
  return {};
}

function describeStatus(status: number): string {
  if (status === 401 || status === 403) return "authentication failed — check RESEND_API_KEY and the sending domain";
  if (status === 422 || status === 400) return "rejected the message";
  if (status === 429) return "rate limited the request";
  if (status >= 500) return "had a server error";
  return "returned an error";
}

export function createResendSender(opts: ResendOptions): EmailSender {
  const apiKey = opts.apiKey.trim();
  if (!apiKey) throw new Error("Resend email adapter requires RESEND_API_KEY");
  const doFetch: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init));
  const now = opts.now ?? (() => new Date());
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    mode: "live",
    async send(message: EmailMessage): Promise<EmailSendResult> {
      const payload = buildResendPayload(message, opts);
      let res: Response;
      try {
        res = await doFetch(RESEND_API_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            Accept: "application/json",
            "User-Agent": "meridian-claims-poc",
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const reason = err instanceof Error ? (err.name === "TimeoutError" ? `timed out after ${timeoutMs}ms` : err.name) : "unknown error";
        throw new EmailDeliveryError(`Resend request failed: ${scrub(reason, apiKey)}`, { retryable: true });
      }

      if (!res.ok) {
        const body = await readErrorBody(res);
        const detail = body.message ? `: ${scrub(body.message, apiKey)}` : "";
        const code = body.name ? ` ${scrub(body.name, apiKey)}` : "";
        throw new EmailDeliveryError(`Resend ${describeStatus(res.status)} (HTTP ${res.status}${code})${detail}`, {
          status: res.status,
          providerCode: body.name,
          retryable: res.status === 429 || res.status >= 500,
        });
      }

      let id: unknown;
      try {
        id = ((await res.json()) as Record<string, unknown> | null)?.id;
      } catch {
        id = undefined;
      }
      if (typeof id !== "string" || id.length === 0) {
        throw new EmailDeliveryError("Resend accepted the request but returned no message id", { status: res.status, retryable: false });
      }
      return { provider: "resend", messageId: id, acceptedAt: now().toISOString(), mode: "live" };
    },
  };
}
