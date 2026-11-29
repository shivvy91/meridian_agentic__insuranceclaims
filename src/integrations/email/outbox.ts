/**
 * Mock email adapter: a local outbox. Letters are stored in the `outbox` collection (full content, so the
 * dashboard and tests can inspect exactly what a claimant would have received) and never leave the process.
 */
import { randomUUID } from "node:crypto";
import type { Database } from "@/core/db";
import type { EmailMessage, EmailSender, EmailSendResult } from "@/core/integrations";
import type { ISODate } from "@/core/types";

export const OUTBOX_COLLECTION = "outbox" as const;

export interface OutboxEntry {
  id: string;
  claimId: string;
  kind: string;
  to: string;
  from: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  provider: "outbox";
  acceptedAt: ISODate;
  mode: "mock";
}

export interface OutboxOptions {
  /** Clock for `acceptedAt` (defaults to the wall clock; adapters have no step context). */
  now?: () => Date;
}

export function createOutboxSender(db: Database, opts: OutboxOptions = {}): EmailSender {
  const now = opts.now ?? (() => new Date());
  const outbox = db.collection<OutboxEntry>(OUTBOX_COLLECTION);
  return {
    mode: "mock",
    async send(message: EmailMessage): Promise<EmailSendResult> {
      const acceptedAt = now().toISOString();
      const entry: OutboxEntry = {
        id: `outbox_${randomUUID()}`,
        claimId: message.claimId,
        kind: message.kind,
        to: message.to,
        from: message.from,
        ...(message.replyTo ? { replyTo: message.replyTo } : {}),
        subject: message.subject,
        html: message.html,
        text: message.text,
        provider: "outbox",
        acceptedAt,
        mode: "mock",
      };
      await outbox.upsert(entry);
      return { provider: "outbox", messageId: entry.id, acceptedAt, mode: "mock" };
    },
  };
}

/** Outbox entries, oldest first; optionally only one claim's letters. */
export async function listOutbox(db: Database, claimId?: string): Promise<OutboxEntry[]> {
  const all = await db.collection<OutboxEntry>(OUTBOX_COLLECTION).list();
  return all.filter((e) => claimId === undefined || e.claimId === claimId).sort((a, b) => a.acceptedAt.localeCompare(b.acceptedAt) || a.id.localeCompare(b.id));
}
