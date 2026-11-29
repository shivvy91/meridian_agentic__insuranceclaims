/**
 * MeridianService — the single facade used by API routes, server components, CLI scripts, and tests.
 * Implemented in src/core/runtime.ts (`getMeridian()`), which wires config → db → ledger → llm →
 * integrations → policy repo → orchestrator.
 */
import type { AgentDescriptor } from "./agent";
import type { CrmRecord } from "./integrations";
import type {
  AuditEvent,
  ClaimRecord,
  CommunicationRecord,
  DashboardMetrics,
  CalibrationEntry,
  DeploymentRecord,
  FnolSubmission,
  HumanReviewInput,
  IntegrationStatus,
  LedgerVerification,
  CharterAmendment,
  ProcessCharter,
  OpsReport,
  Policy,
  SlaSweepResult,
} from "./types";

export interface SubmitOptions {
  /** Run the workflow immediately until it waits for a human or finishes (default true). */
  autoAdvance?: boolean;
}

export interface MeridianService {
  /* Claims lifecycle */
  submitClaim(submission: FnolSubmission, opts?: SubmitOptions): Promise<ClaimRecord>;
  /** Run the claim's workflow from its current position until it waits, fails, or completes. */
  advance(claimId: string): Promise<ClaimRecord>;
  /** Record a human-in-the-loop decision on a claim awaiting review, then resume the run. */
  recordHumanReview(claimId: string, input: HumanReviewInput): Promise<ClaimRecord>;
  getClaim(claimId: string): Promise<ClaimRecord | undefined>;
  listClaims(): Promise<ClaimRecord[]>;
  reviewQueue(): Promise<ClaimRecord[]>;

  /* Governance */
  listAudit(filter?: { claimId?: string; limit?: number }): Promise<AuditEvent[]>;
  verifyLedger(): Promise<LedgerVerification>;
  getCharter(): Promise<ProcessCharter>;
  listCalibrations(): Promise<CalibrationEntry[]>;
  listAmendments(): Promise<CharterAmendment[]>;
  resolveAmendment(id: string, status: "accepted" | "rejected", reviewer: string): Promise<CharterAmendment>;

  /** Salesforce FSC records linked to a claim (resolved via CrmClient.findOne(sobject, { Id })). */
  crmRecords(claimId: string): Promise<CrmRecord[]>;

  /* Communications */
  listCommunications(claimId?: string): Promise<CommunicationRecord[]>;

  /* Compliance automation (Vercel Cron → /api/cron/sla-sweep) */
  slaSweep(asOf?: Date): Promise<SlaSweepResult>;

  /* Payments webhook (Stripe → /api/webhooks/stripe) — already signature-verified by the route */
  applyPayoutUpdate(outboundPaymentId: string, status: "processing" | "posted" | "failed" | "returned" | "canceled", failureReason?: string): Promise<ClaimRecord | undefined>;

  /* Ops (Vercel) */
  runOpsCheck(): Promise<OpsReport>;
  triggerDeployment(target: "preview" | "production", reason: string): Promise<DeploymentRecord>;
  listDeployments(): Promise<DeploymentRecord[]>;

  /* Platform */
  agents(): AgentDescriptor[];
  integrationStatus(): Promise<IntegrationStatus[]>;
  metrics(): Promise<DashboardMetrics>;
  policies(): Promise<Policy[]>;
  /** Submits every demo scenario (scripted reviews are NOT auto-applied; they stay in the queue). */
  seedDemo(): Promise<ClaimRecord[]>;
  /** Wipes all data (claims, ledger, mocks). */
  reset(): Promise<void>;
}
