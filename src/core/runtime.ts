/**
 * Meridian runtime — wires config → db → ledger → llm → integrations → policy repo → orchestrator and
 * implements the MeridianService facade used by API routes, server components, CLI scripts, and tests.
 *
 *  - getMeridian(): process singleton on globalThis (survives Next.js dev hot reloads), from loadConfig().
 *  - createMeridian(opts): a fresh instance (tests, scripts) with an isolated data dir by default,
 *    config overrides deep-merged over loadConfig(), and an injectable clock used everywhere.
 *  - Exactly one AuditLedger per Database: two hash-chain writers on one store would race on seq/prevHash.
 *  - Process insights (src/insights) are one-line delegations: the runtime hands each module an InsightDeps and
 *    holds no insight logic. Those modules must never import this file.
 */
// Import the registry before anything else from the agent graph so it is the root of that import cycle.
import { AGENT_ROSTER } from "@/agents/registry";
import { effectiveRouting, getActiveCharter, getCharterVersion, resolveAmendment } from "@/agents/assayer";
import { WrittenDeliveryPendingError, isClaimFileNotation, sendCommunication } from "@/agents/comms";
import { PAYOUT_REVERSED_AFTER_CLOSE, PAY_AFTER_DECISION_CONTROL, completePostedPayout, isAllowedPayoutTransition, recordPayoutFailure } from "@/agents/payment";
import { listDeployments, runOpsCheck, triggerDeployment, type OpsDeps } from "@/agents/ops";
import { DEMO_SCENARIOS } from "@/data/scenarios";
import { readCohortStatus, seedCohort } from "@/insights/cohort";
import type { InsightDeps } from "@/insights/deps";
import { recordDossierPublished } from "@/insights/dossier/publish";
import { citeProvingRun, listProvingRuns, proposeThresholdAmendment, runProvingRun } from "@/insights/proving-actions";
import { addSource, draftFromSource, fileFinding, listDraftingRuns, listSources, loadSampleSources } from "@/insights/sourcebook";
import { listCharterVersions } from "@/insights/versions";
import { createIntegrations } from "@/integrations";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentDescriptor, LlmClient, PolicyRepository } from "./agent";
import { createClaimRecord } from "./claim-factory";
import { loadConfig, type AppConfig } from "./config";
import { getDatabase, type Database } from "./db";
import { ConflictError, NotFoundError, ValidationError, errorMessage } from "./errors";
import { applyHumanReview } from "./hitl";
import type { CrmRecord, Integrations } from "./integrations";
import { createLedger, type AuditLedger } from "./ledger";
import { createLlmClient } from "./llm";
import { computeMetrics } from "./metrics";
import { ORCHESTRATOR_ACTOR, Orchestrator, currentStep, isStepDone } from "./orchestrator";
import { createPolicyRepository } from "./policy-repo";
import { MDL_902, refreshClockStatuses, runningClocks } from "./regulatory";
import type { MeridianService, SubmitOptions } from "./service";
import { hydrateFromShowcase } from "./showcase";
import type {
  ActorRef,
  AuditEvent,
  ClaimRecord,
  CohortOptions,
  CohortResult,
  CohortStatus,
  CommunicationRecord,
  CrmLinks,
  DashboardMetrics,
  CalibrationEntry,
  DeploymentRecord,
  DossierManifest,
  DraftingRun,
  ExecutionMode,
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
  PayoutStatus,
  Policy,
  RoutingPolicy,
  RoutingThresholdKey,
  SlaClock,
  SlaSweepResult,
  SourceDocument,
  SourceKind,
  StepId,
} from "./types";

const DAY_MS = 86_400_000;
/** §7B status letters go out when the 45-day cycle is due within this window (or already overdue). */
export const STATUS_LETTER_LEAD_DAYS = 3;
const CRON_ACTOR: ActorRef = { type: "system", id: "cron" };
const PAYOUT_WEBHOOK_ACTOR: ActorRef = { type: "system", id: "stripe-webhook" };
const PAYOUT_STATUSES: readonly PayoutStatus[] = ["processing", "posted", "failed", "returned", "canceled"];
/** Steps after payment that re-run when a payout is reversed (the FSC record and the attestation assumed it was paid). */
const SETTLEMENT_STEPS: readonly StepId[] = ["crm_settle", "compliance_close"];
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const formatCents = (cents: number) => usd.format(cents / 100);
const LONG_DATE = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" });
/** "2026-11-29T15:00:00.000Z" → "November 29, 2026" (UTC), as dated in claimant letters. */
const readableDate = (iso: string) => LONG_DATE.format(new Date(iso));

export { isAllowedPayoutTransition };

/* ───────────────────────────── Config & singletons ───────────────────────────── */

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends readonly unknown[] ? T[K] : T[K] extends object ? DeepPartial<T[K]> : T[K] };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

/** Recursively overlays `patch` on `base` (undefined in the patch means "keep base"). Returns a new object. */
export function deepMerge<T extends object>(base: T, patch: DeepPartial<T> | undefined): T {
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === undefined) continue;
    const current = out[key];
    out[key] = isPlainObject(value) && isPlainObject(current) ? deepMerge(current, value) : value;
  }
  return out as T;
}

const g = globalThis as unknown as { __meridianLedgers?: WeakMap<Database, AuditLedger>; __meridianService?: MeridianService };

/** The single AuditLedger for a Database (cached on globalThis next to the db cache). */
export function ledgerFor(db: Database): AuditLedger {
  g.__meridianLedgers ??= new WeakMap();
  let ledger = g.__meridianLedgers.get(db);
  if (!ledger) {
    ledger = createLedger(db);
    g.__meridianLedgers.set(db, ledger);
  }
  return ledger;
}

export interface CreateMeridianOptions {
  /** Overrides deep-merged over loadConfig(). */
  config?: DeepPartial<AppConfig>;
  /** Data directory; defaults to a fresh temp dir (isolated instance). Pass loadConfig().dataDir for the real store. */
  dataDir?: string;
  /** Clock for every AgentContext.now() and service timestamp (time travel in tests/demos). */
  now?: () => Date;
}

export function createMeridian(opts: CreateMeridianOptions = {}): MeridianService {
  const dataDir = opts.dataDir ?? opts.config?.dataDir ?? mkdtempSync(join(tmpdir(), "meridian-"));
  const config = deepMerge(loadConfig(), { ...opts.config, dataDir });
  const source = opts.now ?? (() => new Date());
  return new MeridianRuntime(config, () => new Date(source().getTime()));
}

/**
 * Process-wide service built from loadConfig() — used by API routes, pages, and scripts. The first call copies the
 * public showcase snapshot into the data dir when that store is empty (src/core/showcase.ts, ADR 0016).
 */
export function getMeridian(): MeridianService {
  if (!g.__meridianService) {
    const { dataDir } = loadConfig();
    const hydration = hydrateFromShowcase(dataDir);
    if (hydration.status === "hydrated") {
      console.info(`[meridian] showcase snapshot (built ${hydration.builtAt}) copied into ${dataDir}: ${hydration.claims} claims, ${hydration.ledgerEvents} ledger events.`);
    } else if (hydration.status === "failed") {
      console.error(`[meridian] showcase snapshot not loaded: ${hydration.reason}`);
    }
    g.__meridianService = createMeridian({ dataDir });
  }
  return g.__meridianService;
}

/**
 * The InsightDeps of a service built by this module — for tests and scripts that call src/insights functions
 * directly. Pages and routes use the facade methods instead. Throws for anything that is not a Meridian runtime
 * (a mocked service has no store to hand out).
 */
export function insightDepsOf(service: MeridianService): InsightDeps {
  const build = (service as { insightDeps?: unknown }).insightDeps;
  if (typeof build !== "function") throw new Error("insightDepsOf: this service was not created by createMeridian()/getMeridian()");
  return (build as (this: MeridianService) => InsightDeps).call(service);
}

/* ───────────────────────────── Pure helpers ───────────────────────────── */

/**
 * A decision letter actually reached the claimant. A claim-file notation (no email on file) records that written
 * delivery is still owed — it is not a communicated decision, so the claim stays under SLA monitoring.
 */
export function hasCommunicatedDecision(claim: ClaimRecord): boolean {
  return claim.communications.some((c) => (c.kind === "decision_acceptance" || c.kind === "decision_denial") && !isClaimFileNotation(c));
}

/** Claims still owed MDL-902 timeliness monitoring: open and without a communicated (delivered) decision. */
export function needsSlaMonitoring(claim: ClaimRecord): boolean {
  return claim.status !== "closed" && !hasCommunicatedDecision(claim);
}

/** The current (highest-cycle, unsatisfied) §7B status clock, if any. */
export function currentStatusClock(claim: ClaimRecord): SlaClock | undefined {
  return claim.compliance.clocks
    .filter((c) => c.key === "status_45d" && !c.satisfiedAt && (c.status === "open" || c.status === "breached"))
    .sort((a, b) => (b.cycle ?? 1) - (a.cycle ?? 1))[0];
}

export function isStatusLetterDue(claim: ClaimRecord, asOf: Date): boolean {
  const clock = currentStatusClock(claim);
  return clock !== undefined && new Date(clock.dueAt).getTime() - asOf.getTime() <= STATUS_LETTER_LEAD_DAYS * DAY_MS;
}

/**
 * The §7A decision clock when the first leg of §7B is owed: proofs of loss are in, no decision yet, and the
 * claimant has not been told in writing that more time is needed (clock not extended, and no status/info letter
 * sent since the clock started — so an overdue clock gets one late notice, not one per sweep).
 */
export function pendingDecisionClock(claim: ClaimRecord): SlaClock | undefined {
  if (claim.decision) return undefined;
  const clock = claim.compliance.clocks.find((c) => c.key === "decision_21d" && !c.satisfiedAt && !c.extendedAt && (c.status === "open" || c.status === "breached"));
  if (!clock) return undefined;
  const start = new Date(clock.startedAt).getTime();
  // Only a delivered letter is written notice; a pending claim-file notation is re-tried (comms refuses a duplicate).
  const notified = claim.communications.some(
    (m) => (m.kind === "status_update" || m.kind === "info_request") && !isClaimFileNotation(m) && new Date(m.sentAt).getTime() >= start,
  );
  return notified ? undefined : clock;
}

/** §7B first leg: a "more time needed" notice is due when the 21-day decision clock is due within the lead window (or overdue). */
export function isMoreTimeNoticeDue(claim: ClaimRecord, asOf: Date): boolean {
  const clock = pendingDecisionClock(claim);
  return clock !== undefined && new Date(clock.dueAt).getTime() - asOf.getTime() <= STATUS_LETTER_LEAD_DAYS * DAY_MS;
}

/**
 * Claimant-facing reasons more time is needed (§7B), in plain language with readable dates. Deliberately generic
 * about internal review triggers (fraud scoring, routing rules) — those stay in the claim file, not the letter —
 * and it never repeats the outstanding items: the status letter itself lists what we still need.
 */
export function statusUpdateReason(claim: ClaimRecord): string {
  const reasons: string[] = [];
  const lastRequest = [...(claim.review?.history ?? [])].reverse().find((h) => h.decision === "request_info");
  if (claim.status === "info_requested" && lastRequest) {
    reasons.push(`We are still waiting for the information we asked you for on ${readableDate(lastRequest.decidedAt)}.`);
  } else if (claim.status === "awaiting_human") {
    reasons.push("Your claim is being reviewed by a claims professional before a decision can be made.");
  }
  if (!claim.compliance.proofOfLossReceivedAt) reasons.push("We have not yet received properly executed proofs of loss.");
  if (reasons.length === 0) reasons.push("Our investigation of your claim is still in progress.");
  return reasons.join(" ");
}

/** Every FSC record id linked on the claim, with its sObject type. */
export function crmRecordRefs(crm: CrmLinks): { sobject: string; id: string }[] {
  const one = (sobject: string, id: string | undefined) => (id ? [{ sobject, id }] : []);
  const many = (sobject: string, ids: string[]) => ids.map((id) => ({ sobject, id }));
  return [
    ...one("Account", crm.accountId),
    ...one("InsurancePolicy", crm.policyId),
    ...one("Claim", crm.claimId),
    ...many("ClaimParticipant", crm.participantIds),
    ...many("ClaimItem", crm.claimItemIds),
    ...many("ClaimCoverage", crm.claimCoverageIds),
    ...one("ClaimPaymentSummary", crm.paymentSummaryId),
    ...one("Case", crm.caseId),
  ];
}

/**
 * Earliest due date among clocks still running as of `asOf` (open, or breached and unsatisfied); used for queue
 * urgency. An open decision clock whose §7B extension holds is skipped (the status-letter cadence governs it); one
 * whose extension lapsed with a missed status letter counts from its own due date again (runningClocks).
 */
function nextDeadline(claim: ClaimRecord, asOf: Date): number {
  const next = runningClocks(claim.compliance.clocks, asOf)[0];
  return next ? new Date(next.dueAt).getTime() : Number.POSITIVE_INFINITY;
}

const newestFirst = <T>(key: (x: T) => string) => (a: T, b: T) => key(b).localeCompare(key(a));

/* ───────────────────────────── Integration status ───────────────────────────── */

export interface IntegrationEnvironment {
  /** Whether an env var is set (non-blank). Values are never read into the report. */
  isSet(name: string): boolean;
  /** Integrations opted in via MERIDIAN_LIVE_INTEGRATIONS. */
  optedIn: ReadonlySet<string>;
}

export function processEnvironment(env: Readonly<Record<string, string | undefined>> = process.env): IntegrationEnvironment {
  const isSet = (name: string) => (env[name] ?? "").trim() !== "";
  const optedIn = new Set(
    (env.MERIDIAN_LIVE_INTEGRATIONS ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  return { isSet, optedIn };
}

interface AdapterSpec {
  id: Exclude<IntegrationStatus["id"], "anthropic">;
  label: string;
  required: string[];
  live: string;
  mock: string;
}

function adapterStatus(spec: AdapterSpec, mode: ExecutionMode, env: IntegrationEnvironment): IntegrationStatus {
  const missing = spec.required.filter((name) => !env.isSet(name));
  const optInName = `MERIDIAN_LIVE_INTEGRATIONS=${spec.id}`;
  const configured = missing.length === 0;
  const optedIn = env.optedIn.has(spec.id);
  let detail = mode === "live" ? spec.live : spec.mock;
  if (mode !== "live" && configured && !optedIn) detail += ` Credentials are present but ${spec.id} is not listed in MERIDIAN_LIVE_INTEGRATIONS.`;
  return { id: spec.id, label: spec.label, mode, configured, detail, missingEnv: [...missing, ...(optedIn ? [] : [optInName])] };
}

export function describeIntegrations(
  config: AppConfig,
  modes: { stripe: ExecutionMode; salesforce: ExecutionMode; email: ExecutionMode; vercel: ExecutionMode },
  llm: { mode: "llm" | "simulated"; model?: string },
  env: IntegrationEnvironment,
): IntegrationStatus[] {
  const keySet = env.isSet("ANTHROPIC_API_KEY");
  const anthropic: IntegrationStatus = {
    id: "anthropic",
    label: "Claude (Anthropic API)",
    mode: llm.mode,
    configured: keySet,
    detail:
      llm.mode === "llm"
        ? `AI agents reason with Claude — model ${llm.model ?? "auto-selected (newest Opus-family)"}; server-side refusal fallback ${config.llm.serverFallback ? "on" : "off"}.`
        : keySet
          ? "Simulation forced by MERIDIAN_LLM_MODE=simulated; AI agents run their deterministic rules engines."
          : "No API key: AI agents run their deterministic rules engines (same output schemas).",
    missingEnv: keySet ? [] : ["ANTHROPIC_API_KEY"],
  };
  const redirect = config.email.redirectAllTo ? "every email is redirected to the configured demo inbox" : "emails go to real claimant addresses (set MERIDIAN_EMAIL_REDIRECT_TO for demos)";
  return [
    anthropic,
    adapterStatus(
      {
        id: "stripe",
        label: "Stripe Global Payouts",
        required: ["STRIPE_SECRET_KEY", "STRIPE_API_VERSION", "STRIPE_FINANCIAL_ACCOUNT_ID", "STRIPE_DEFAULT_RECIPIENT_ID", "STRIPE_DEFAULT_PAYOUT_METHOD_ID", "STRIPE_WEBHOOK_SECRET"],
        live: `Live: v2 Outbound Payments from the configured financial account (API version ${config.stripe.apiVersion ?? "unset"}).`,
        mock: "Mock: in-process Global Payouts v2 sandbox (recipient accounts, payout methods, outbound payments).",
      },
      modes.stripe,
      env,
    ),
    adapterStatus(
      {
        id: "salesforce",
        label: "Salesforce Financial Services Cloud",
        required: ["SALESFORCE_INSTANCE_URL", "SALESFORCE_CLIENT_ID", "SALESFORCE_CLIENT_SECRET"],
        live: `Live: FSC REST API ${config.salesforce.apiVersion}, client-credentials OAuth, upserts on ${config.salesforce.externalIdField}.`,
        mock: "Mock: in-process FSC org (Account, InsurancePolicy, Claim, ClaimParticipant, ClaimItem, ClaimCoverage, ClaimPaymentSummary).",
      },
      modes.salesforce,
      env,
    ),
    adapterStatus(
      { id: "email", label: "Email (Resend)", required: ["RESEND_API_KEY"], live: `Live: Resend API; ${redirect}.`, mock: "Mock: local outbox — letters are stored, not sent." },
      modes.email,
      env,
    ),
    adapterStatus(
      {
        id: "vercel",
        label: "Vercel deployments",
        required: ["VERCEL_TOKEN", "VERCEL_PROJECT_ID", "VERCEL_GIT_REPO"],
        live: `Live: Vercel REST API for project ${config.vercel.projectName ?? "(unnamed)"} from ref ${config.vercel.gitRef}.`,
        mock: "Mock: simulated deployments (QUEUED → BUILDING → READY).",
      },
      modes.vercel,
      env,
    ),
  ];
}

async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), ms)));
  try {
    return await Promise.race([promise.catch(() => fallback), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/* ───────────────────────────── Service ───────────────────────────── */

class MeridianRuntime implements MeridianService {
  private readonly db: Database;
  private readonly ledger: AuditLedger;
  private readonly llm: LlmClient;
  private readonly policyRepo: PolicyRepository;
  private integrations: Integrations;
  private orchestrator: Orchestrator;

  /**
   * `shared` is set only for a sibling spawned by insightDeps().spawn: it reuses the parent's Database and its one
   * ledger (never a second hash-chain writer) while building its own LLM client, adapters and orchestrator.
   */
  constructor(
    private readonly config: AppConfig,
    private readonly now: () => Date,
    shared?: { db: Database; ledger: AuditLedger },
  ) {
    this.db = shared?.db ?? getDatabase(config.dataDir);
    this.ledger = shared?.ledger ?? ledgerFor(this.db);
    this.llm = createLlmClient(config);
    this.policyRepo = createPolicyRepository();
    this.integrations = createIntegrations(config, this.db);
    this.orchestrator = this.buildOrchestrator();
  }

  private buildOrchestrator(): Orchestrator {
    return new Orchestrator({
      config: this.config,
      db: this.db,
      ledger: this.ledger,
      llm: this.llm,
      integrations: this.integrations,
      policies: this.policyRepo,
      now: this.now,
    });
  }

  private get claims() {
    return this.db.collection<ClaimRecord>("claims");
  }

  private async requireClaim(claimId: string): Promise<ClaimRecord> {
    const claim = await this.claims.get(claimId);
    if (!claim) throw new NotFoundError(`Claim ${claimId} not found`);
    return claim;
  }

  /* Claims lifecycle */

  async submitClaim(submission: FnolSubmission, opts: SubmitOptions = {}): Promise<ClaimRecord> {
    const charter = await getActiveCharter(this.db);
    const claim = await createClaimRecord(this.db, submission, charter, this.now(), this.policyRepo);
    const saved = await this.claims.upsert(claim);
    await this.ledger.append({
      ts: this.now().toISOString(),
      claimId: saved.id,
      actor: ORCHESTRATOR_ACTOR,
      action: "claim.received",
      category: "workflow",
      mode: "system",
      // Notification of claim starts the §6A acknowledgment clock and the §7B status cycle.
      regulatoryRefs: [MDL_902.ack, MDL_902.fileDocumentation],
      detail: {
        channel: saved.submission.channel,
        scenario: saved.submission.scenario,
        notificationAt: saved.submission.receivedAt,
        policyNumberProvided: saved.submission.policyNumber !== undefined,
        jurisdiction: saved.compliance.jurisdiction,
        profileId: saved.compliance.profileId,
        attachments: saved.submission.attachments?.length ?? 0,
        charterVersion: saved.run.charterVersion,
      },
    });
    return opts.autoAdvance === false ? saved : this.orchestrator.advance(saved.id);
  }

  advance(claimId: string): Promise<ClaimRecord> {
    return this.orchestrator.advance(claimId);
  }

  async recordHumanReview(claimId: string, input: HumanReviewInput): Promise<ClaimRecord> {
    const claim = await this.requireClaim(claimId);
    return applyHumanReview({ orchestrator: this.orchestrator, now: this.now }, claim, input);
  }

  getClaim(claimId: string): Promise<ClaimRecord | undefined> {
    return this.claims.get(claimId);
  }

  /** Newest first. */
  async listClaims(): Promise<ClaimRecord[]> {
    return (await this.claims.list()).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  }

  /** Claims waiting on a person, most urgent regulatory deadline first. */
  async reviewQueue(): Promise<ClaimRecord[]> {
    const waiting = (await this.claims.list()).filter((c) => c.status === "awaiting_human" || c.status === "info_requested");
    const asOf = this.now();
    return waiting.sort((a, b) => nextDeadline(a, asOf) - nextDeadline(b, asOf) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  /* Governance */

  /** Ledger order (ascending seq); `limit` keeps the most recent events. */
  listAudit(filter?: { claimId?: string; limit?: number }): Promise<AuditEvent[]> {
    return this.ledger.list(filter);
  }

  /**
   * Chain integrity + independent evidence: every claim attestation recorded the ledger head it saw
   * (event #eventCount with ledgerHeadHash). If that event is gone or differs, history was truncated or rewritten.
   */
  async verifyLedger(): Promise<LedgerVerification> {
    const chain = await this.ledger.verify();
    if (!chain.ok) return chain;
    const attested = (await this.claims.list()).filter((c) => c.compliance.attestation).sort((a, b) => a.id.localeCompare(b.id));
    if (attested.length === 0) return chain;
    const bySeq = new Map((await this.ledger.list()).map((e) => [e.seq, e.hash]));
    for (const claim of attested) {
      const { eventCount, ledgerHeadHash } = claim.compliance.attestation!;
      if (eventCount > 0 && bySeq.get(eventCount) !== ledgerHeadHash) {
        return {
          ...chain,
          ok: false,
          brokenAtSeq: eventCount,
          reason: `attestation for ${claim.id} expects event #${eventCount} with hash ${ledgerHeadHash.slice(0, 12)}…, which ${bySeq.has(eventCount) ? "differs" : "is missing"} (history truncated or rewritten)`,
        };
      }
    }
    return chain;
  }

  getCharter(): Promise<ProcessCharter> {
    return getActiveCharter(this.db);
  }

  async listCalibrations(): Promise<CalibrationEntry[]> {
    return (await this.db.collection<CalibrationEntry>("calibrations").list()).sort(newestFirst((d) => d.at));
  }

  async listAmendments(): Promise<CharterAmendment[]> {
    return (await this.db.collection<CharterAmendment>("amendments").list()).sort(newestFirst((p) => p.createdAt));
  }

  async resolveAmendment(id: string, status: "accepted" | "rejected", reviewer: string): Promise<CharterAmendment> {
    if (status !== "accepted" && status !== "rejected") throw new ValidationError('status must be "accepted" or "rejected"', [{ path: "status", message: "invalid" }]);
    const who = typeof reviewer === "string" ? reviewer.trim() : "";
    if (!who) throw new ValidationError("reviewer is required", [{ path: "reviewer", message: "required" }]);
    const existing = await this.db.collection<CharterAmendment>("amendments").get(id);
    if (!existing) throw new NotFoundError(`Charter amendment ${id} not found`);
    if (existing.status !== "proposed") throw new ConflictError(`Charter amendment ${id} is already ${existing.status}`);
    // An acceptance cites the proving run filed for this amendment, if one exists (no-op otherwise).
    if (status === "accepted") await citeProvingRun(this.insightDeps(), id, who);
    return resolveAmendment(this.db, this.ledger, id, status, who, this.now());
  }

  async crmRecords(claimId: string): Promise<CrmRecord[]> {
    const claim = await this.requireClaim(claimId);
    const found = await Promise.all(crmRecordRefs(claim.crm).map((ref) => this.integrations.crm.findOne(ref.sobject, { Id: ref.id })));
    return found.filter((r): r is CrmRecord => r !== undefined);
  }

  /* Communications */

  /** Newest first; all claims unless `claimId` is given. */
  async listCommunications(claimId?: string): Promise<CommunicationRecord[]> {
    const claims = claimId ? [await this.claims.get(claimId)].filter((c): c is ClaimRecord => c !== undefined) : await this.claims.list();
    return claims.flatMap((c) => c.communications).sort(newestFirst((m) => m.sentAt));
  }

  /* Compliance automation */

  /**
   * MDL-902 timeliness sweep "as of" a moment (default now; a future date time-travels the demo).
   * For each open claim without a communicated decision: refresh clock statuses, collect outstanding
   * breaches, and send ONE §7B status letter when either leg is due within 3 days (or overdue):
   *  - the 21-day "more time needed" notice — proofs of loss received, no decision, decision clock not extended;
   *  - the 45-day status letter cycle.
   * Letters are dated `asOf`. One claim's failure does not stop the sweep; failures are audited, with a status
   * notation still awaiting written delivery (WrittenDeliveryPendingError) recorded as `written_delivery_pending`.
   */
  async slaSweep(asOf?: Date): Promise<SlaSweepResult> {
    const at = asOf ? new Date(asOf.getTime()) : this.now();
    if (Number.isNaN(at.getTime())) throw new ValidationError("asOf must be a valid date", [{ path: "asOf", message: "invalid date" }]);
    const candidates = (await this.claims.list()).filter(needsSlaMonitoring).sort((a, b) => a.id.localeCompare(b.id));
    const result: SlaSweepResult = { asOf: at.toISOString(), examined: candidates.length, statusLettersSent: [], breaches: [] };
    // "written_delivery_pending": a status notation is already on file for a claimant with no email — expected,
    // a person has to mail or phone it; "error": anything else (provider rejected the letter, etc.).
    const failures: { claimId: string; kind: "written_delivery_pending" | "error"; error: string; pendingCommunicationId?: string }[] = [];

    for (const { id } of candidates) {
      await this.orchestrator.withClaimLock(id, async () => {
        const claim = await this.orchestrator.loadClaim(id);
        if (!needsSlaMonitoring(claim)) return;
        const before = JSON.stringify(claim);
        refreshClockStatuses(claim.compliance.clocks, at);
        for (const clock of claim.compliance.clocks) {
          if (clock.status === "breached" && !clock.satisfiedAt) result.breaches.push({ claimId: id, clock: clock.key, dueAt: clock.dueAt });
        }
        if (isStatusLetterDue(claim, at) || isMoreTimeNoticeDue(claim, at)) {
          try {
            const ctx = await this.orchestrator.createContext(claim, currentStep(claim) ?? "compliance_close", "comms-agent", { now: () => new Date(at.getTime()) });
            const letter = await sendCommunication(ctx, "status_update", { reason: statusUpdateReason(claim) });
            result.statusLettersSent.push({ claimId: id, communicationId: letter.id });
          } catch (err) {
            if (err instanceof WrittenDeliveryPendingError) failures.push({ claimId: id, kind: "written_delivery_pending", error: errorMessage(err), pendingCommunicationId: err.pendingCommunicationId });
            else failures.push({ claimId: id, kind: "error", error: errorMessage(err) });
          }
        }
        if (JSON.stringify(claim) !== before) await this.orchestrator.saveClaim(claim);
      });
    }

    await this.ledger.append({
      ts: at.toISOString(),
      actor: CRON_ACTOR,
      action: "compliance.sla_sweep",
      category: "compliance",
      mode: "system",
      regulatoryRefs: [MDL_902.ack, MDL_902.decision, MDL_902.moreTime],
      detail: {
        asOf: result.asOf,
        examined: result.examined,
        statusLetters: result.statusLettersSent.map((s) => s.claimId),
        breaches: result.breaches.map((b) => `${b.claimId}:${b.clock}`),
        failures,
      },
    });
    return result;
  }

  /* Payments webhook */

  /**
   * Stripe webhook: applies an OutboundPayment status to the claim that owns it (idempotent, never regresses).
   *  - posted → payment posted, claim `paid`; a payment step waiting on settlement is completed (confirmation sent
   *    once) and the run resumes outside the lock, so crm_settle and compliance_close run.
   *  - failed | returned | canceled → finding + payment step failed with the reason; claim back to `approved`
   *    (advance() re-issues a new attempt). If the claim had already closed: crm_settle and compliance_close are
   *    re-opened, the attestation is invalidated and a critical PAYOUT_REVERSED_AFTER_CLOSE finding is filed.
   * Events for an earlier (re-issued) attempt are acknowledged as no-ops.
   */
  async applyPayoutUpdate(outboundPaymentId: string, status: PayoutStatus, failureReason?: string): Promise<ClaimRecord | undefined> {
    if (!PAYOUT_STATUSES.includes(status)) throw new ValidationError(`Unknown payout status "${String(status)}"`, [{ path: "status", message: "invalid" }]);
    const owns = (c: ClaimRecord) => c.payment?.outboundPaymentId === outboundPaymentId || (c.payment?.previousAttempts ?? []).some((a) => a.outboundPaymentId === outboundPaymentId);
    const match = (await this.claims.list()).find(owns);
    if (!match) return undefined;

    const applied = await this.orchestrator.withClaimLock(match.id, async (): Promise<{ claim: ClaimRecord; resume: boolean }> => {
      const claim = await this.orchestrator.loadClaim(match.id);
      const payment = claim.payment;
      // An earlier attempt (already terminal, superseded by a re-issue) or a vanished payment: nothing to apply.
      if (!payment || payment.outboundPaymentId !== outboundPaymentId) return { claim, resume: false };
      // Webhooks are redelivered; an unchanged status is a no-op (no duplicate audit event).
      if (payment.status === status && (failureReason === undefined || payment.failureReason === failureReason)) return { claim, resume: false };
      // Stripe does not guarantee event order: never move backwards. Only `processing` can advance freely;
      // a posted payout can still be returned by the receiving bank; failed/returned/canceled are terminal.
      if (!isAllowedPayoutTransition(payment.status, status)) return { claim, resume: false };

      const at = this.now().toISOString();
      const from = payment.status;
      const statusBefore = claim.status;
      payment.status = status;
      payment.updatedAt = at;
      if (status === "posted") delete payment.failureReason;
      else if (failureReason) payment.failureReason = failureReason;
      await this.ledger.append({
        ts: at,
        claimId: claim.id,
        actor: PAYOUT_WEBHOOK_ACTOR,
        action: "payment.status_changed",
        category: "payment",
        mode: payment.mode,
        detail: { outboundPaymentId, from, to: status, failureReason, attempt: payment.attempt ?? 1, claimStatusBefore: statusBefore },
      });

      const paymentStep = claim.run.steps.find((s) => s.id === "payment");
      if (status === "posted") {
        if (paymentStep?.status === "waiting") {
          const ctx = await this.orchestrator.createContext(claim, "payment", "payment-agent");
          const outcome = await completePostedPayout(ctx, " — settlement confirmed by the Stripe webhook");
          await this.orchestrator.recordStepOutcome(claim, "payment", outcome, PAYOUT_WEBHOOK_ACTOR);
        } else if (claim.status !== "closed") {
          claim.status = "paid";
        }
      } else if (status !== "processing") {
        const reason = recordPayoutFailure(claim, payment, at);
        if (paymentStep && paymentStep.status !== "pending") {
          await this.orchestrator.recordStepOutcome(
            claim,
            "payment",
            { status: "failed", summary: `Payout of ${formatCents(payment.amountCents)} ${status} (${outboundPaymentId}) — re-issue required`, mode: payment.mode, error: `Payout ${outboundPaymentId} ${status}: ${reason}` },
            PAYOUT_WEBHOOK_ACTOR,
          );
        }
        await this.reopenAfterReversal(claim, statusBefore === "closed", { outboundPaymentId, status, reason, at });
        // Approved and unpaid — not a system failure: advance() re-issues the payout.
        claim.status = "approved";
      }

      const saved = await this.orchestrator.saveClaim(claim);
      const resume = status === "posted" && saved.status !== "closed" && isStepDone(saved.run.steps.find((s) => s.id === "payment"));
      return { claim: saved, resume };
    });
    // Outside the lock: advance() takes it itself.
    return applied.resume ? this.orchestrator.advance(applied.claim.id) : applied.claim;
  }

  /**
   * A payout reversal invalidates whatever ran on the assumption the claimant was paid: the FSC settlement and
   * the compliance attestation re-run after the re-issue. If the claim had closed, the attestation is marked
   * failed and a critical finding is filed (MDL-902 §4: the file must show what happened, not just the end state).
   */
  private async reopenAfterReversal(claim: ClaimRecord, wasClosed: boolean, r: { outboundPaymentId: string; status: PayoutStatus; reason: string; at: string }): Promise<void> {
    const reason = `Payout ${r.outboundPaymentId} ${r.status} after settlement`;
    const reopened = await this.orchestrator.reopenSteps(claim, SETTLEMENT_STEPS, PAYOUT_WEBHOOK_ACTOR, reason);
    if (!wasClosed) return;
    const attestation = claim.compliance.attestation;
    if (attestation) attestation.passed = false;
    const amount = claim.payment ? formatCents(claim.payment.amountCents) : "the approved amount";
    claim.compliance.findings.push({
      code: PAYOUT_REVERSED_AFTER_CLOSE,
      severity: "critical",
      detail: `Outbound payment ${r.outboundPaymentId} for ${amount} was ${r.status} after the claim was closed${attestation ? ` and attested on ${attestation.at}` : ""}: ${r.reason}. The claimant has not been paid; the claim is re-opened for re-issue and the attestation no longer holds.`,
      ref: `Process Charter ${PAY_AFTER_DECISION_CONTROL}`,
      at: r.at,
    });
    await this.ledger.append({
      ts: r.at,
      claimId: claim.id,
      actor: PAYOUT_WEBHOOK_ACTOR,
      action: "compliance.attestation_invalidated",
      category: "compliance",
      mode: "system",
      regulatoryRefs: [MDL_902.fileDocumentation],
      detail: {
        code: PAYOUT_REVERSED_AFTER_CLOSE,
        outboundPaymentId: r.outboundPaymentId,
        payoutStatus: r.status,
        attestedAt: attestation?.at,
        attestedEventCount: attestation?.eventCount,
        reopenedSteps: reopened,
        control: PAY_AFTER_DECISION_CONTROL,
      },
    });
  }

  /* Ops */

  private opsDeps(): OpsDeps {
    return { config: this.config, db: this.db, ledger: this.ledger, integrations: this.integrations, listClaims: () => this.listClaims(), now: this.now };
  }

  runOpsCheck(): Promise<OpsReport> {
    return runOpsCheck(this.opsDeps());
  }

  async triggerDeployment(target: "preview" | "production", reason: string): Promise<DeploymentRecord> {
    if (target !== "preview" && target !== "production") throw new ValidationError('target must be "preview" or "production"', [{ path: "target", message: "invalid" }]);
    const why = typeof reason === "string" ? reason.trim() : "";
    if (!why || why.length > 500) throw new ValidationError("reason is required (max 500 characters)", [{ path: "reason", message: "required" }]);
    return triggerDeployment(this.opsDeps(), target, why);
  }

  listDeployments(): Promise<DeploymentRecord[]> {
    return listDeployments(this.opsDeps());
  }

  /* Platform */

  agents(): AgentDescriptor[] {
    return structuredClone(AGENT_ROSTER);
  }

  async integrationStatus(): Promise<IntegrationStatus[]> {
    const model = this.llm.mode === "llm" ? (this.config.llm.model ?? (await withTimeout(this.llm.modelId(), 2_000, undefined))) : undefined;
    return describeIntegrations(
      this.config,
      {
        stripe: this.integrations.payments.mode,
        salesforce: this.integrations.crm.mode,
        email: this.integrations.email.mode,
        vercel: this.integrations.deploy.mode,
      },
      { mode: this.llm.mode, model },
      processEnvironment(),
    );
  }

  async metrics(): Promise<DashboardMetrics> {
    const [claims, decisions, ledger] = await Promise.all([this.claims.list(), this.listCalibrations(), this.verifyLedger()]);
    return computeMetrics(claims, decisions, ledger.ok);
  }

  policies(): Promise<Policy[]> {
    return this.policyRepo.list();
  }

  /** Submits every demo scenario in order (autoAdvance); scripted reviews are left for a person. */
  async seedDemo(): Promise<ClaimRecord[]> {
    const seeded: ClaimRecord[] = [];
    for (const scenario of DEMO_SCENARIOS) seeded.push(await this.submitClaim(scenario.buildSubmission(this.now()), { autoAdvance: true }));
    return seeded;
  }

  /** Wipes every collection (claims, ledger, mocks, maps). Adapters are rebuilt so no in-memory mock state survives. */
  async reset(): Promise<void> {
    await this.db.reset();
    this.integrations = createIntegrations(this.config, this.db);
    this.orchestrator = this.buildOrchestrator();
  }

  /* Process insights — delegations only; the logic lives in src/insights */

  /** Not on the MeridianService facade: reach it through insightDepsOf() (tests, scripts). */
  insightDeps(): InsightDeps {
    return {
      db: this.db,
      ledger: this.ledger,
      config: this.config,
      now: this.now,
      policies: this.policyRepo,
      llm: this.llm,
      // Same Database and ledger objects as this runtime (a patched dataDir is ignored); own clock, config and adapters.
      spawn: (now, patch) =>
        new MeridianRuntime({ ...deepMerge(this.config, patch as DeepPartial<AppConfig> | undefined), dataDir: this.config.dataDir }, () => new Date(now().getTime()), {
          db: this.db,
          ledger: this.ledger,
        }),
    };
  }

  listCharterVersions(): Promise<CharterVersionRef[]> {
    return listCharterVersions(this.insightDeps());
  }

  getCharterVersion(version: string): Promise<ProcessCharter | undefined> {
    return getCharterVersion(this.db, version);
  }

  async routingInForce(): Promise<{ operator: RoutingPolicy; effective: RoutingPolicy; charterVersion: string }> {
    const charter = await getActiveCharter(this.db);
    return { operator: { ...this.config.routing }, effective: effectiveRouting(this.config.routing, charter), charterVersion: charter.version };
  }

  cohortStatus(): Promise<CohortStatus> {
    return readCohortStatus(this.db);
  }

  seedCohort(opts?: CohortOptions): Promise<CohortResult> {
    return seedCohort(this.insightDeps(), opts);
  }

  runProvingRun(scenario: ProvingScenario, requestedBy: string): Promise<ProvingRun> {
    return runProvingRun(this.insightDeps(), scenario, requestedBy);
  }

  listProvingRuns(): Promise<ProvingRun[]> {
    return listProvingRuns(this.insightDeps());
  }

  proposeThresholdAmendment(input: { key: RoutingThresholdKey; to: number; proposedBy: string; provingRunId?: string }): Promise<CharterAmendment> {
    return proposeThresholdAmendment(this.insightDeps(), input);
  }

  recordDossierPublished(manifest: DossierManifest, publishedBy: string): Promise<void> {
    return recordDossierPublished(this.insightDeps(), manifest, publishedBy);
  }

  /* Sourcebook */

  listSources(): Promise<SourceDocument[]> {
    return listSources(this.insightDeps());
  }

  /** A document added through the facade is never marked synthetic (only the shipped samples are). */
  addSource(input: { title: string; kind: SourceKind; text: string }, addedBy: string): Promise<SourceDocument> {
    const { title, kind, text } = input ?? ({} as typeof input);
    return addSource(this.insightDeps(), { title, kind, text }, addedBy);
  }

  loadSampleSources(addedBy: string): Promise<SourceDocument[]> {
    return loadSampleSources(this.insightDeps(), addedBy);
  }

  draftFromSource(sourceId: string, requestedBy: string): Promise<DraftingRun> {
    return draftFromSource(this.insightDeps(), sourceId, requestedBy);
  }

  listDraftingRuns(sourceId?: string): Promise<DraftingRun[]> {
    return listDraftingRuns(this.insightDeps(), sourceId);
  }

  fileFinding(runId: string, findingId: string, proposedBy: string): Promise<CharterAmendment> {
    return fileFinding(this.insightDeps(), runId, findingId, proposedBy);
  }
}
