/**
 * Adapter contracts for external systems. Each integration ships two implementations:
 *   - a MOCK adapter (default) that simulates the external system in-process and persists to the local DB
 *   - a LIVE adapter that calls the real API when credentials are configured
 * `createIntegrations(config, db)` in src/integrations/index.ts picks the implementation per adapter.
 */
import type { Cents, DeploymentRecord, ExecutionMode, ISODate, PayoutStatus } from "./types";

/* ───────────────────────────── Stripe (payment rail) ───────────────────────────── */

export interface PayoutRecipientInput {
  claimId: string;
  displayName: string;
  email: string;
  /** Opaque token for bank details in the POC; never raw account numbers. */
  bankToken?: string;
}

export interface PayoutRecipient {
  recipientId: string; // Stripe v2 Account id (recipient configuration) e.g. "acct_…"
  payoutMethodId: string; // payout method id e.g. "usba_…"
  mode: ExecutionMode;
}

export interface CreatePayoutInput {
  claimId: string;
  recipientId: string;
  payoutMethodId: string;
  amountCents: Cents;
  currency: "usd";
  description: string;
  idempotencyKey: string;
  statementDescriptor?: string;
}

export interface PayoutResult {
  outboundPaymentId: string; // e.g. "obp_…"
  status: PayoutStatus;
  createdAt: ISODate;
  failureReason?: string;
  mode: ExecutionMode;
}

export interface PaymentRail {
  readonly mode: ExecutionMode; // "mock" | "live"
  readonly provider: "stripe_global_payouts";
  ensureRecipient(input: PayoutRecipientInput): Promise<PayoutRecipient>;
  createPayout(input: CreatePayoutInput): Promise<PayoutResult>;
  getPayout(outboundPaymentId: string): Promise<PayoutResult>;
}

/* ───────────────────────────── Salesforce FSC (CRM) ────────────────────────────── */

/** Generic sObject record: Salesforce API field names → values. */
export type SObjectFields = Record<string, string | number | boolean | null>;

export interface CrmRecord {
  id: string;
  sobject: string; // "Account" | "InsurancePolicy" | "Claim" | "ClaimParticipant" | "ClaimItem" | "ClaimCoverage" | "ClaimPaymentSummary" | "Case"
  fields: SObjectFields;
  createdAt: ISODate;
  updatedAt: ISODate;
}

export interface CrmWriteResult {
  id: string;
  sobject: string;
  /** Fields that were dropped because the org's describe() does not expose them. */
  droppedFields: string[];
}

export interface CrmClient {
  readonly mode: ExecutionMode; // "mock" | "live"
  /** Returns the set of createable field API names for an sObject (describe-driven mapping). */
  describeFields(sobject: string): Promise<Set<string>>;
  create(sobject: string, fields: SObjectFields): Promise<CrmWriteResult>;
  update(sobject: string, id: string, fields: SObjectFields): Promise<CrmWriteResult>;
  /** Upsert by external id field, e.g. ("Account", "Meridian_External_Id__c", "POL-…"). */
  upsertByExternalId(sobject: string, externalIdField: string, externalId: string, fields: SObjectFields): Promise<CrmWriteResult>;
  /** Simple equality query. Live adapter turns it into SOQL with bound, escaped literals. */
  findOne(sobject: string, where: Record<string, string>): Promise<CrmRecord | undefined>;
  list(sobject: string, limit?: number): Promise<CrmRecord[]>;
}

/* ─────────────────────────────────── Email ─────────────────────────────────────── */

export interface EmailMessage {
  to: string;
  from: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  /** Correlation for the outbox / provider tags. */
  claimId: string;
  kind: string;
}

export interface EmailSendResult {
  provider: "outbox" | "resend";
  messageId: string;
  acceptedAt: ISODate;
  mode: ExecutionMode;
}

export interface EmailSender {
  readonly mode: ExecutionMode; // "mock" (local outbox) | "live" (Resend)
  send(message: EmailMessage): Promise<EmailSendResult>;
}

/* ─────────────────────────────────── Vercel ────────────────────────────────────── */

export interface DeployRequest {
  target: "preview" | "production";
  ref?: string; // git ref
  reason: string;
}

export interface DeployClient {
  readonly mode: ExecutionMode; // "mock" | "live"
  createDeployment(req: DeployRequest): Promise<DeploymentRecord>;
  getDeployment(id: string): Promise<DeploymentRecord>;
  listDeployments(limit?: number): Promise<DeploymentRecord[]>;
}

/* ─────────────────────────────────── Bundle ────────────────────────────────────── */

export interface Integrations {
  payments: PaymentRail;
  crm: CrmClient;
  email: EmailSender;
  deploy: DeployClient;
}
