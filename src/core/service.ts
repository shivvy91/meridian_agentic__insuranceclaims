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
  CohortOptions,
  CohortResult,
  CohortStatus,
  CommunicationRecord,
  DashboardMetrics,
  CalibrationEntry,
  DeploymentRecord,
  DossierManifest,
  DraftingRun,
  FnolSubmission,
  HumanReviewInput,
  IntegrationStatus,
  LedgerVerification,
  CharterAmendment,
  CharterVersionRef,
  ProcessCharter,
  ProvingRun,
  ProvingScenario,
  OpsReport,
  Policy,
  RoutingPolicy,
  RoutingThresholdKey,
  SlaSweepResult,
  SourceDocument,
  SourceKind,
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

  /* Process insights (derived read models over the claim store and the ledger; src/insights) */
  listCharterVersions(): Promise<CharterVersionRef[]>;
  getCharterVersion(version: string): Promise<ProcessCharter | undefined>;
  /** Operator config and the stricter-of routing in force under the active charter. */
  routingInForce(): Promise<{ operator: RoutingPolicy; effective: RoutingPolicy; charterVersion: string }>;
  cohortStatus(): Promise<CohortStatus>;
  /** Resets the store, then plays the seeded synthetic history through the real pipeline. Refused unless all integrations are mock. */
  seedCohort(opts?: CohortOptions): Promise<CohortResult>;
  /** Read-only replay; persists the result and audits one event with counts. */
  runProvingRun(scenario: ProvingScenario, requestedBy: string): Promise<ProvingRun>;
  listProvingRuns(): Promise<ProvingRun[]>;
  /** Files a tighten-only threshold change as a proposed amendment (source "impact_study"). A person must still accept it. */
  proposeThresholdAmendment(input: { key: RoutingThresholdKey; to: number; proposedBy: string; provingRunId?: string }): Promise<CharterAmendment>;
  recordDossierPublished(manifest: DossierManifest, publishedBy: string): Promise<void>;

  /* Sourcebook */
  listSources(): Promise<SourceDocument[]>;
  addSource(input: { title: string; kind: SourceKind; text: string }, addedBy: string): Promise<SourceDocument>;
  /** Adds the shipped synthetic sample documents; idempotent by content hash. */
  loadSampleSources(addedBy: string): Promise<SourceDocument[]>;
  /** One audited LLM task with a deterministic simulation; every finding is verified in code. Changes nothing in the charter. */
  draftFromSource(sourceId: string, requestedBy: string): Promise<DraftingRun>;
  listDraftingRuns(sourceId?: string): Promise<DraftingRun[]>;
  /** Files one verified control finding as a proposed amendment (source "sourcebook"). A person must still accept it. */
  fileFinding(runId: string, findingId: string, proposedBy: string): Promise<CharterAmendment>;
}
