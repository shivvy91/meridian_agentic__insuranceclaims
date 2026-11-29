/**
 * Email integration. Mock (default) = local outbox; live = Resend, used only when RESEND_API_KEY is set AND
 * `email` is listed in MERIDIAN_LIVE_INTEGRATIONS (config.email.live).
 */
import type { AppConfig } from "@/core/config";
import type { Database } from "@/core/db";
import type { EmailSender } from "@/core/integrations";
import { createOutboxSender } from "./outbox";
import { createResendSender } from "./resend";

export { OUTBOX_COLLECTION, createOutboxSender, listOutbox, type OutboxEntry, type OutboxOptions } from "./outbox";
export { EmailDeliveryError, RESEND_API_URL, buildResendPayload, createResendSender, type FetchLike, type ResendOptions, type ResendPayload } from "./resend";

export function createEmailSender(config: AppConfig, db: Database): EmailSender {
  if (config.email.live && config.email.resendApiKey) {
    return createResendSender({ apiKey: config.email.resendApiKey, defaultFrom: config.email.from, redirectAllTo: config.email.redirectAllTo });
  }
  return createOutboxSender(db);
}
