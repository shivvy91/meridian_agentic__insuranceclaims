/**
 * The frozen Phase 0 contract, pinned at the type level. `Spec` below is the shared contract as written in the
 * enhancement plan (section 3 plus the D2 additions); every `Equal<…>` line is checked by `npm run typecheck`, so a
 * renamed field, a widened union or a changed stub signature fails the build instead of breaking a package that was
 * written against the plan. The single runtime test only keeps the file in the vitest run.
 *
 * Changing the contract means changing this file in the same edit, on purpose.
 */
import type { ReactElement } from "react";
import { describe, expect, it } from "vitest";
import type { LlmClient, PolicyRepository } from "@/core/agent";
import type { AppConfig } from "@/core/config";
import type { CollectionName, Database } from "@/core/db";
import type { AuditLedger } from "@/core/ledger";
import type { MeridianService } from "@/core/service";
import type * as T from "@/core/types";
import type { ActorRef, AgentId, AuditEvent, Cents, CharterAmendment, CharterControl, ClaimRecord, ExecutionMode, FnolSubmission, ISODate, ProcessCharter, StepId } from "@/core/types";
import { THRESHOLD_KEYS, type ThresholdKey } from "@/agents/assayer/charter";
import type { InsightsNav, ShareText, SyntheticBanner } from "@/components/insights/frame";
import type { readCohortStatus, seedCohort } from "@/insights/cohort";
import type { InsightDeps } from "@/insights/deps";
import type { recordDossierPublished } from "@/insights/dossier/publish";
import type { buildEventLog } from "@/insights/event-log";
import type { FinenessContext, assessCharter } from "@/insights/fineness";
import { MIN_RATE_N, MIN_SUPPORT, type formatShare, type insightsAsOf, type isSyntheticClaim } from "@/insights/format";
import type { computePaths } from "@/insights/paths";
import type { citeProvingRun, listProvingRuns, proposeThresholdAmendment, runProvingRun } from "@/insights/proving-actions";
import type { addSource, draftFromSource, fileFinding, listDraftingRuns, listSources, loadSampleSources } from "@/insights/sourcebook";
import type { listCharterVersions } from "@/insights/versions";
import type { DemoIo, DemoSection } from "../../scripts/demo-sections/io";

/** Exact type identity (not mere mutual assignability): optional and readonly modifiers count. */
type Equal<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;
/** Flattens an interface so it can be compared with an object-literal type. */
type Shape<A> = { [K in keyof A]: A[K] };

/* ───────────────────────── The contract, as specified ───────────────────────── */
namespace Spec {
  export type CollectionName =
    | "claims" | "audit" | "calibrations" | "amendments" | "charters" | "proving_runs" | "sources" | "drafting_runs"
    | "sf_records" | "stripe_objects" | "outbox" | "deployments" | "ops_reports" | "meta";

  export type AmendmentSource = "human_correction" | "conformance_pattern" | "impact_study" | "sourcebook";
  export interface AmendmentProvenance {
    sourceId: string; sourceTitle: string; sourceSha256: string;
    draftingRunId: string; findingId: string;
    quote: string; start: number; end: number;
  }

  export type RoutingThresholdKey = "routing.autoApproveLimitCents" | "routing.minGradeScore" | "routing.maxFraudScore";
  export interface RoutingPolicy { mode: "always_human" | "risk_based"; autoApproveLimitCents: Cents; minGradeScore: number; maxFraudScore: number }
  export interface Share { hits: number; n: number }
  export interface DurationStat { n: number; medianMs: number; p90Ms: number; maxMs: number }

  export interface CohortOptions { seed?: number; waves?: 1 | 2; sample?: number }
  export interface CohortStatus {
    loaded: boolean;
    generator?: string;
    seed?: number; waves?: number; claims?: number;
    dayZero?: ISODate; endsAt?: ISODate;
    charterVersions?: string[];
    plantedEffects?: string[];
    crossClaimSignals?: number;
    routing?: RoutingPolicy;
    notes?: string[];
  }
  export interface CohortResult { status: CohortStatus; claims: number; reviews: number; sweeps: number; payoutReversals: number; ledgerOk: boolean; elapsedMs: number }

  export type TraceLifecycle = "start" | "complete" | "suspend" | "skip" | "fail" | "reopen" | "info_request";
  export interface TraceEvent {
    caseId: string;
    seq: number;
    at: ISODate;
    activity: StepId;
    lifecycle: TraceLifecycle;
    resource: string;
    resourceType: ActorRef["type"];
    mode?: ExecutionMode;
    attempt?: number;
    durationMs?: number;
  }
  export interface CaseAttributes {
    channel: FnolSubmission["channel"];
    lossType: string; lineOfBusiness: string; jurisdiction: string;
    routing: "straight_through" | "human_review" | "not_graded";
    outcome: "approved" | "denied" | "open";
    fraudBand: "none" | "low" | "elevated" | "high" | "unknown";
    payoutBand: "none" | "under_1k" | "1k_to_5k" | "over_5k";
    synthetic: boolean;
  }
  export interface TraceCase { caseId: string; charterVersion: string; closed: boolean; ledgerBacked: boolean; attributes: CaseAttributes }
  export interface EventLog { cases: TraceCase[]; events: TraceEvent[]; degradedCaseIds: string[] }

  export interface PathVariant {
    key: string;
    tokens: string[];
    cases: number; caseIds: string[]; closedCases: number;
    medianCycleMs: number | null;
    outcomes: { approved: number; denied: number; open: number };
    reworkCases: number;
    declared: boolean;
  }
  export interface FlowEdge { from: StepId; to: StepId; count: number; declared: boolean }
  export interface PathsReport { caseCount: number; closedCaseCount: number; variants: PathVariant[]; edges: FlowEdge[]; untraversed: { from: StepId; to: StepId }[] }

  export interface StepDwell {
    step: StepId; agent: AgentId | "human"; executions: number;
    processing: DurationStat | null;
    waitBefore: DurationStat | null;
    expectedMins: number;
    selfLoops: number; loops: number; reworkCases: number;
  }
  export interface DwellReport {
    clock: "measured" | "frozen";
    steps: StepDwell[];
    gate: { decided: number; open: number; dwell: DurationStat | null; infoLoops: number };
    rework: Share;
    bottleneck: { step: StepId; basis: string } | null;
  }
  export type DriverTarget = "any_deviation" | "sent_to_human" | "reviewer_override" | "sla_breach" | "rework";
  export interface DriverRow { attribute: keyof CaseAttributes; value: string; inGroup: Share; rest: Share; differencePts: number; support: "anecdotal" | "indicative" }

  export type ProvingScenario =
    | { kind: "amendment"; amendmentId: string }
    | { kind: "what_if"; key: RoutingThresholdKey; to: number };
  export interface ProvingFlip { claimId: string; charterVersion: string; addedReasons: string[]; payoutCents: Cents; fraudScore: number; gradeScore: number }
  export interface ProvingRun {
    id: string;
    at: ISODate; requestedBy: string;
    scenario: ProvingScenario;
    charterVersion: string;
    change: Record<string, unknown>;
    measurable: boolean; notMeasurableReason?: string;
    population: { claims: number; replayed: number; notReplayable: number; baselineMismatch: number };
    straightThrough: { before: Share; after: Share };
    flippedCount: number;
    flipped: ProvingFlip[];
    evidence?: { claims: number; flipped: number; alreadyGated: number };
    synthetic: Share;
    notes: string[];
  }

  export interface CharterVersionRef { version: string; publishedAt: ISODate; active: boolean; change?: string; proposalId?: string }
  export interface CharterDelta {
    kind: "control_added" | "control_changed" | "control_removed" | "threshold_changed" | "edge_added" | "edge_removed" | "node_changed";
    node?: StepId; controlId?: string; thresholdKey?: RoutingThresholdKey;
    before?: string; after?: string;
    attributedTo?: { version: string; proposalId?: string; resolvedBy?: string };
  }
  export interface CharterRedline { from: string; to: string; deltas: CharterDelta[]; unattributed: CharterDelta[] }
  export interface VersionCohort { version: string; gradedClaims: number; straightThrough: Share; agreement: Share; gateDwell: DurationStat | null; deviationsPerClaim: number | null; topPath: Share }
  export interface VersionComparison {
    from: VersionCohort; to: VersionCohort;
    verdict: "insufficient_data" | "compared"; minCohort: number;
    variantDistance: number | null;
    predicted?: { provingRunId: string; flipped: Share };
    caveats: string[];
  }

  export type DossierFormat = "md" | "bpmn" | "json";
  export interface DossierManifest { charterVersion: string; canonicalSha256: string; stamp: "draft" | "final"; files: { format: DossierFormat; sha256: string; bytes: number }[] }
  export type ControlEnforcement = "replayed" | "declared_only";
  export interface Hallmark {
    controlId: string; node: StepId;
    origin: "baseline" | "amendment"; amendmentId?: string; amendmentSource?: AmendmentSource; sourceId?: string;
    sinceVersion: string;
    verifier: string | null;
    authority?: { ref: string; sourceUrl?: string; verification?: string };
    evidenceClaims: number;
    enforcement: ControlEnforcement;
  }
  export type StepWarrant = "rule_automated" | "agent" | "agent_under_gate" | "human";
  export interface FinenessCheck { id: string; group: "structure" | "controls" | "provenance" | "integrity"; status: "pass" | "warn" | "fail"; subjects: string[]; detail: string }
  export interface FinenessReport { charterVersion: string; checks: FinenessCheck[]; failed: number; warned: number; stamp: "draft" | "final" }

  export type SourceKind = "procedure" | "interview_notes" | "policy_memo" | "regulation_excerpt";
  export interface SourceDocument { id: string; title: string; kind: SourceKind; text: string; chars: number; sha256: string; addedBy: string; addedAt: ISODate; synthetic: boolean }
  export type FindingKind = "control" | "exception_path" | "open_question";
  export type FindingStatus = "new" | "already_covered" | "filed";
  export interface SourceFinding {
    id: string;
    kind: FindingKind;
    step: StepId | null;
    statement: string;
    quote: string; start: number; end: number;
    controlKind?: CharterControl["kind"];
    regulatoryRef?: string;
    status: FindingStatus;
    coveredBy?: string;
    amendmentId?: string;
  }
  export type DraftRejection = "quote_not_found" | "ungrounded_number" | "unsafe_text" | "duplicate_in_run" | "over_limit" | "invalid_step";
  export interface DraftingRun {
    id: string;
    sourceId: string; sourceSha256: string;
    at: ISODate; requestedBy: string;
    mode: "llm" | "simulated"; fallbackReason?: string;
    charterVersion: string;
    findings: SourceFinding[];
    rejected: { reason: DraftRejection; count: number }[];
    injectionSuspected: boolean;
    notes: string[];
  }

  /** The methods Phase 0 adds to MeridianService. */
  export interface ServiceAdditions {
    listCharterVersions(): Promise<CharterVersionRef[]>;
    getCharterVersion(version: string): Promise<ProcessCharter | undefined>;
    routingInForce(): Promise<{ operator: RoutingPolicy; effective: RoutingPolicy; charterVersion: string }>;
    cohortStatus(): Promise<CohortStatus>;
    seedCohort(opts?: CohortOptions): Promise<CohortResult>;
    runProvingRun(scenario: ProvingScenario, requestedBy: string): Promise<ProvingRun>;
    listProvingRuns(): Promise<ProvingRun[]>;
    proposeThresholdAmendment(input: { key: RoutingThresholdKey; to: number; proposedBy: string; provingRunId?: string }): Promise<CharterAmendment>;
    recordDossierPublished(manifest: DossierManifest, publishedBy: string): Promise<void>;
    listSources(): Promise<SourceDocument[]>;
    addSource(input: { title: string; kind: SourceKind; text: string }, addedBy: string): Promise<SourceDocument>;
    loadSampleSources(addedBy: string): Promise<SourceDocument[]>;
    draftFromSource(sourceId: string, requestedBy: string): Promise<DraftingRun>;
    listDraftingRuns(sourceId?: string): Promise<DraftingRun[]>;
    fileFinding(runId: string, findingId: string, proposedBy: string): Promise<CharterAmendment>;
  }

  export interface InsightDeps {
    db: Database; ledger: AuditLedger; config: AppConfig; now: () => Date; policies: PolicyRepository;
    llm: LlmClient;
    spawn(now: () => Date, patch?: Record<string, unknown>): MeridianService;
  }

  export interface DemoIo { section(title: string): void; line(text: string): void; table(headers: string[], rows: string[][], rightAligned?: ReadonlySet<number>): void; dim(s: string): string }
  export type DemoSection = (meridian: MeridianService, io: DemoIo, args: readonly string[]) => Promise<void>;

  export interface FinenessContext { snapshots: ReadonlyMap<string, ProcessCharter>; amendments: readonly CharterAmendment[]; events: readonly AuditEvent[]; isActive: boolean }

  /** Stub modules: final signatures. */
  export interface Functions {
    readCohortStatus(db: Database): Promise<CohortStatus>;
    seedCohort(deps: InsightDeps, opts?: CohortOptions): Promise<CohortResult>;
    InsightsNav(props: { active: "paths" | "dwell" | "proving" | "versions" | "dossier" | "sourcebook" }): ReactElement;
    SyntheticBanner(props: { cohort: CohortStatus; liveClaims?: number }): ReactElement | null;
    ShareText(props: { share: Share }): ReactElement;
    buildEventLog(claims: readonly ClaimRecord[], events: readonly AuditEvent[], charter: ProcessCharter): EventLog;
    computePaths(log: EventLog, charter: ProcessCharter): PathsReport;
    runProvingRun(deps: InsightDeps, scenario: ProvingScenario, requestedBy: string): Promise<ProvingRun>;
    listProvingRuns(deps: InsightDeps): Promise<ProvingRun[]>;
    proposeThresholdAmendment(deps: InsightDeps, input: { key: RoutingThresholdKey; to: number; proposedBy: string; provingRunId?: string }): Promise<CharterAmendment>;
    citeProvingRun(deps: InsightDeps, amendmentId: string, reviewer: string): Promise<void>;
    listCharterVersions(deps: InsightDeps): Promise<CharterVersionRef[]>;
    assessCharter(charter: ProcessCharter, ctx: FinenessContext): FinenessReport;
    recordDossierPublished(deps: InsightDeps, manifest: DossierManifest, publishedBy: string): Promise<void>;
    listSources(deps: InsightDeps): Promise<SourceDocument[]>;
    addSource(deps: InsightDeps, input: { title: string; kind: SourceKind; text: string; synthetic?: boolean }, addedBy: string): Promise<SourceDocument>;
    loadSampleSources(deps: InsightDeps, addedBy: string): Promise<SourceDocument[]>;
    draftFromSource(deps: InsightDeps, sourceId: string, requestedBy: string): Promise<DraftingRun>;
    listDraftingRuns(deps: InsightDeps, sourceId?: string): Promise<DraftingRun[]>;
    fileFinding(deps: InsightDeps, runId: string, findingId: string, proposedBy: string): Promise<CharterAmendment>;
    formatShare(s: Share): string;
    insightsAsOf(now: Date, cohort: CohortStatus): Date;
    isSyntheticClaim(claim: Pick<ClaimRecord, "submission">): boolean;
  }
}

/** The landed stub modules, gathered under the names the contract uses. */
interface Landed {
  readCohortStatus: typeof readCohortStatus;
  seedCohort: typeof seedCohort;
  InsightsNav: typeof InsightsNav;
  SyntheticBanner: typeof SyntheticBanner;
  ShareText: typeof ShareText;
  buildEventLog: typeof buildEventLog;
  computePaths: typeof computePaths;
  runProvingRun: typeof runProvingRun;
  listProvingRuns: typeof listProvingRuns;
  proposeThresholdAmendment: typeof proposeThresholdAmendment;
  citeProvingRun: typeof citeProvingRun;
  listCharterVersions: typeof listCharterVersions;
  assessCharter: typeof assessCharter;
  recordDossierPublished: typeof recordDossierPublished;
  listSources: typeof listSources;
  addSource: typeof addSource;
  loadSampleSources: typeof loadSampleSources;
  draftFromSource: typeof draftFromSource;
  listDraftingRuns: typeof listDraftingRuns;
  fileFinding: typeof fileFinding;
  formatShare: typeof formatShare;
  insightsAsOf: typeof insightsAsOf;
  isSyntheticClaim: typeof isSyntheticClaim;
}

/**
 * Every entry must be `true`. A mismatch makes that entry's type `false`, which is not assignable to `true`, so
 * `tsc --noEmit` reports the line that drifted.
 */
const PINS = {
  /* src/core/db.ts */
  CollectionName: true as Equal<CollectionName, Spec.CollectionName>,

  /* src/core/types.ts — edits to CharterAmendment */
  AmendmentSource: true as Equal<T.AmendmentSource, Spec.AmendmentSource>,
  AmendmentProvenance: true as Equal<Shape<T.AmendmentProvenance>, Shape<Spec.AmendmentProvenance>>,
  "CharterAmendment.source": true as Equal<CharterAmendment["source"], Spec.AmendmentSource>,
  "CharterAmendment optional additions": true as Equal<
    Pick<CharterAmendment, "provingRunId" | "provenance">,
    { provingRunId?: string; provenance?: T.AmendmentProvenance }
  >,

  /* src/core/types.ts — appended block */
  RoutingThresholdKey: true as Equal<T.RoutingThresholdKey, Spec.RoutingThresholdKey>,
  "RoutingThresholdKey = THRESHOLD_KEYS": true as Equal<T.RoutingThresholdKey, ThresholdKey>,
  RoutingPolicy: true as Equal<Shape<T.RoutingPolicy>, Shape<Spec.RoutingPolicy>>,
  "RoutingPolicy = AppConfig.routing": true as Equal<Shape<T.RoutingPolicy>, Shape<AppConfig["routing"]>>,
  Share: true as Equal<Shape<T.Share>, Shape<Spec.Share>>,
  DurationStat: true as Equal<Shape<T.DurationStat>, Shape<Spec.DurationStat>>,
  CohortOptions: true as Equal<Shape<T.CohortOptions>, Shape<Spec.CohortOptions>>,
  CohortStatus: true as Equal<Shape<T.CohortStatus>, Shape<Spec.CohortStatus>>,
  CohortResult: true as Equal<Shape<T.CohortResult>, Shape<Spec.CohortResult>>,
  TraceLifecycle: true as Equal<T.TraceLifecycle, Spec.TraceLifecycle>,
  TraceEvent: true as Equal<Shape<T.TraceEvent>, Shape<Spec.TraceEvent>>,
  CaseAttributes: true as Equal<Shape<T.CaseAttributes>, Shape<Spec.CaseAttributes>>,
  TraceCase: true as Equal<Shape<T.TraceCase>, Shape<Spec.TraceCase>>,
  EventLog: true as Equal<Shape<T.EventLog>, Shape<Spec.EventLog>>,
  PathVariant: true as Equal<Shape<T.PathVariant>, Shape<Spec.PathVariant>>,
  FlowEdge: true as Equal<Shape<T.FlowEdge>, Shape<Spec.FlowEdge>>,
  PathsReport: true as Equal<Shape<T.PathsReport>, Shape<Spec.PathsReport>>,
  StepDwell: true as Equal<Shape<T.StepDwell>, Shape<Spec.StepDwell>>,
  DwellReport: true as Equal<Shape<T.DwellReport>, Shape<Spec.DwellReport>>,
  DriverTarget: true as Equal<T.DriverTarget, Spec.DriverTarget>,
  DriverRow: true as Equal<Shape<T.DriverRow>, Shape<Spec.DriverRow>>,
  ProvingScenario: true as Equal<T.ProvingScenario, Spec.ProvingScenario>,
  ProvingFlip: true as Equal<Shape<T.ProvingFlip>, Shape<Spec.ProvingFlip>>,
  ProvingRun: true as Equal<Shape<T.ProvingRun>, Shape<Spec.ProvingRun>>,
  CharterVersionRef: true as Equal<Shape<T.CharterVersionRef>, Shape<Spec.CharterVersionRef>>,
  CharterDelta: true as Equal<Shape<T.CharterDelta>, Shape<Spec.CharterDelta>>,
  CharterRedline: true as Equal<Shape<T.CharterRedline>, Shape<Spec.CharterRedline>>,
  VersionCohort: true as Equal<Shape<T.VersionCohort>, Shape<Spec.VersionCohort>>,
  VersionComparison: true as Equal<Shape<T.VersionComparison>, Shape<Spec.VersionComparison>>,
  DossierFormat: true as Equal<T.DossierFormat, Spec.DossierFormat>,
  DossierManifest: true as Equal<Shape<T.DossierManifest>, Shape<Spec.DossierManifest>>,
  ControlEnforcement: true as Equal<T.ControlEnforcement, Spec.ControlEnforcement>,
  Hallmark: true as Equal<Shape<T.Hallmark>, Shape<Spec.Hallmark>>,
  StepWarrant: true as Equal<T.StepWarrant, Spec.StepWarrant>,
  FinenessCheck: true as Equal<Shape<T.FinenessCheck>, Shape<Spec.FinenessCheck>>,
  FinenessReport: true as Equal<Shape<T.FinenessReport>, Shape<Spec.FinenessReport>>,
  SourceKind: true as Equal<T.SourceKind, Spec.SourceKind>,
  SourceDocument: true as Equal<Shape<T.SourceDocument>, Shape<Spec.SourceDocument>>,
  FindingKind: true as Equal<T.FindingKind, Spec.FindingKind>,
  FindingStatus: true as Equal<T.FindingStatus, Spec.FindingStatus>,
  SourceFinding: true as Equal<Shape<T.SourceFinding>, Shape<Spec.SourceFinding>>,
  DraftRejection: true as Equal<T.DraftRejection, Spec.DraftRejection>,
  DraftingRun: true as Equal<Shape<T.DraftingRun>, Shape<Spec.DraftingRun>>,

  /* src/core/service.ts */
  MeridianService: true as Equal<Pick<MeridianService, keyof Spec.ServiceAdditions>, Shape<Spec.ServiceAdditions>>,

  /* lead-owned final files */
  InsightDeps: true as Equal<Shape<InsightDeps>, Shape<Spec.InsightDeps>>,
  DemoIo: true as Equal<Shape<DemoIo>, Shape<Spec.DemoIo>>,
  DemoSection: true as Equal<DemoSection, Spec.DemoSection>,

  /* stub modules */
  FinenessContext: true as Equal<Shape<FinenessContext>, Shape<Spec.FinenessContext>>,
  functions: true as Equal<Shape<Landed>, Shape<Spec.Functions>>,
} satisfies Record<string, true>;

describe("Phase 0 contract (type-level pins)", () => {
  it("holds: every pin compiled to true", () => {
    expect(Object.values(PINS).every((v) => v === true)).toBe(true);
    expect(Object.keys(PINS).length).toBeGreaterThan(50);
  });

  it("keeps the runtime constants the contract fixes", () => {
    const keys: readonly T.RoutingThresholdKey[] = THRESHOLD_KEYS;
    expect([...keys].sort()).toEqual(["routing.autoApproveLimitCents", "routing.maxFraudScore", "routing.minGradeScore"]);
    expect(MIN_RATE_N).toBe(30);
    expect(MIN_SUPPORT).toBe(5);
  });
});
