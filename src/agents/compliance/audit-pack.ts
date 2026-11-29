/**
 * Examiner-ready audit pack for one claim (NAIC MDL-902 §4: the claim file must let pertinent events and
 * their dates be reconstructed). Pure: built from the claim file, its audit events and a ledger verification.
 *
 * Letters are exported as metadata plus SHA-256 fingerprints of their bodies (not the bodies), so an examiner
 * can match a produced copy against the file without the pack carrying claimant correspondence. Every
 * timeline event is re-hashed against its own prevHash; the whole-chain proof comes from `verification`.
 */
import { createHash } from "node:crypto";
import { hashEvent, maskEmail } from "@/core/ledger";
import { clockCounting, profileForState } from "@/core/regulatory";
import type { ActorRef, AuditEvent, ClaimRecord, ComplianceFinding, ISODate, LedgerVerification, SlaClock } from "@/core/types";
import { findingControl } from "./evaluate";

export const AUDIT_PACK_FORMAT = "meridian.audit-pack/v1";

const DAY_MS = 86_400_000;

export type AuditPackTimelineEntry = {
  seq: number;
  ts: ISODate;
  action: string;
  category: AuditEvent["category"];
  actor: string;
  step?: string;
  mode?: string;
  regulatoryRefs: string[];
  detail: Record<string, unknown>;
  prevHash: string;
  hash: string;
  /** sha256(prevHash + event) recomputed and equal to the stored hash. */
  hashValid: boolean;
};

export type AuditPackCommunication = {
  id: string;
  kind: string;
  sentAt: ISODate;
  to: string;
  from: string;
  subject: string;
  provider: string;
  providerMessageId: string;
  mode: string;
  generatedBy: string;
  regulatoryRefs: string[];
  bodySha256: { text: string; html: string };
};

export type AuditPackClock = Omit<SlaClock, "cycle"> & { cycle: number | null; elapsedDays: number | null };

export type AuditPackFinding = ComplianceFinding & { control: string | null };

export type AuditPack = {
  format: typeof AUDIT_PACK_FORMAT;
  generatedAt: ISODate;
  regime: {
    framework: string;
    jurisdiction: string;
    /** dayCounting = acknowledgment/reply counting; decision and status windows may count differently. */
    profile: { id: string; label: string; dayCounting: string; decisionCounting: string; statusCounting: string; verification: string; source: string };
  };
  claim: Record<string, unknown>;
  timeline: AuditPackTimelineEntry[];
  steps: { id: string; agent: string; status: string; attempts: number; startedAt: ISODate | null; endedAt: ISODate | null; mode: string | null; summary: string | null; error: string | null }[];
  trace: ClaimRecord["run"]["trace"];
  communications: AuditPackCommunication[];
  clocks: AuditPackClock[];
  findings: AuditPackFinding[];
  findingSummary: { critical: number; warning: number; info: number };
  attestation: NonNullable<ClaimRecord["compliance"]["attestation"]> | null;
  grades: Record<string, unknown>[];
  review: Record<string, unknown> | null;
  chainProof: {
    ok: boolean;
    count: number;
    headHash: string;
    brokenAtSeq: number | null;
    reason: string | null;
    claimEventCount: number;
    firstSeq: number | null;
    lastSeq: number | null;
    /** Every claim event's stored hash matches a recomputation over its content. */
    claimEventsHashValid: boolean;
    invalidSeqs: number[];
  };
  disclaimer: string;
};

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function actorLabel(a: ActorRef): string {
  return `${a.type}:${a.id}`;
}

function timelineEntry(e: AuditEvent): AuditPackTimelineEntry {
  const { hash, ...rest } = e;
  return {
    seq: e.seq,
    ts: e.ts,
    action: e.action,
    category: e.category,
    actor: actorLabel(e.actor),
    ...(e.step ? { step: e.step } : {}),
    ...(e.mode ? { mode: e.mode } : {}),
    regulatoryRefs: e.regulatoryRefs ?? [],
    detail: e.detail,
    prevHash: e.prevHash,
    hash,
    hashValid: hashEvent(e.prevHash, rest) === hash,
  };
}

function clockEntry(c: SlaClock): AuditPackClock {
  const elapsedDays = c.satisfiedAt ? Math.max(0, Math.floor((new Date(c.satisfiedAt).getTime() - new Date(c.startedAt).getTime()) / DAY_MS)) : null;
  return {
    key: c.key,
    label: c.label,
    regulatoryRef: c.regulatoryRef,
    startedAt: c.startedAt,
    dueAt: c.dueAt,
    ...(c.satisfiedAt ? { satisfiedAt: c.satisfiedAt } : {}),
    ...(c.extendedAt ? { extendedAt: c.extendedAt } : {}),
    status: c.status,
    cycle: c.cycle ?? null,
    elapsedDays,
  };
}

function claimSummary(claim: ClaimRecord): Record<string, unknown> {
  const { submission: s, intake, verification: v, decision, payment } = claim;
  return {
    id: claim.id,
    status: claim.status,
    createdAt: claim.createdAt,
    updatedAt: claim.updatedAt,
    charterVersion: claim.run.charterVersion,
    channel: s.channel,
    notificationAt: s.receivedAt,
    scenario: s.scenario ?? null,
    policyNumber: intake?.policyNumber ?? s.policyNumber ?? null,
    lineOfBusiness: intake?.lineOfBusiness ?? null,
    claimant: {
      name: intake?.claimant.name ?? s.claimantName ?? null,
      email: (intake?.claimant.email ?? s.claimantEmail) ? maskEmail(intake?.claimant.email ?? s.claimantEmail ?? "") : null,
      role: intake?.claimant.role ?? null,
    },
    loss: {
      type: intake?.lossType ?? null,
      date: intake?.lossDate ?? s.lossDate ?? null,
      location: intake?.lossLocation ?? s.lossLocation ?? null,
      estimatedLossCents: intake?.estimatedLossCents ?? s.estimatedLossCents ?? null,
      attachments: (s.attachments ?? []).map((a) => ({ name: a.name, kind: a.kind })),
      missingInformation: intake?.missingInformation ?? [],
    },
    verification: v
      ? {
          recommendation: v.recommendation,
          policyFound: v.policyFound,
          policyInForceAtLoss: v.policyInForceAtLoss,
          covered: v.covered,
          coverage: v.coverageMatched ?? null,
          exclusionsTriggered: v.exclusionsTriggered,
          fraudScore: v.fraudScore,
          fraudSignals: v.fraudSignals.map((f) => ({ code: f.code, severity: f.severity })),
          proofOfLossComplete: v.proofOfLossComplete,
          recommendedPayoutCents: v.recommendedPayoutCents,
          recommendedReserveCents: v.recommendedReserveCents,
          mode: v.mode,
          verifiedAt: v.verifiedAt,
        }
      : null,
    decision: decision
      ? { outcome: decision.outcome, payoutCents: decision.payoutCents, provision: decision.provision ?? null, decidedAt: decision.decidedAt, decidedBy: actorLabel(decision.decidedBy) }
      : null,
    payment: payment
      ? {
          rail: payment.rail,
          mode: payment.mode,
          outboundPaymentId: payment.outboundPaymentId,
          amountCents: payment.amountCents,
          currency: payment.currency,
          status: payment.status,
          idempotencyKey: payment.idempotencyKey,
          createdAt: payment.createdAt,
          updatedAt: payment.updatedAt,
          failureReason: payment.failureReason ?? null,
        }
      : null,
    systemOfRecord: { mode: claim.crm.mode ?? null, claimId: claim.crm.claimId ?? null, accountId: claim.crm.accountId ?? null, policyId: claim.crm.policyId ?? null, warnings: claim.crm.warnings },
    proofOfLossReceivedAt: claim.compliance.proofOfLossReceivedAt ?? null,
  };
}

function reviewSummary(claim: ClaimRecord): Record<string, unknown> | null {
  const r = claim.review;
  if (!r) return null;
  return {
    requestedAt: r.requestedAt,
    reasons: r.reasons,
    straightThrough: r.straightThrough ?? null,
    history: r.history.map((h) => ({
      reviewer: h.reviewer,
      decision: h.decision,
      decidedAt: h.decidedAt,
      approvedPayoutCents: h.approvedPayoutCents ?? null,
      denialProvision: h.denialProvision ?? null,
      infoRequested: h.infoRequested ?? [],
      reasonCode: h.reasonCode ?? null,
      notes: h.notes ?? null,
    })),
    final: r.final ? { reviewer: r.final.reviewer, decision: r.final.decision, decidedAt: r.final.decidedAt } : null,
  };
}

/**
 * Builds the examiner-ready export. `events` may contain other claims' events (they are filtered out);
 * `opts.generatedAt` pins the timestamp for reproducible packs.
 */
export function buildAuditPack(claim: ClaimRecord, events: AuditEvent[], verification: LedgerVerification, opts: { generatedAt?: Date } = {}): AuditPack {
  const own = events.filter((e) => e.claimId === claim.id).sort((a, b) => a.seq - b.seq);
  const timeline = own.map(timelineEntry);
  const invalidSeqs = timeline.filter((t) => !t.hashValid).map((t) => t.seq);
  const profile = profileForState(claim.compliance.jurisdiction);
  const findings: AuditPackFinding[] = claim.compliance.findings.map((f) => ({ ...f, control: findingControl(f) }));
  const count = (sev: ComplianceFinding["severity"]) => findings.filter((f) => f.severity === sev).length;

  return {
    format: AUDIT_PACK_FORMAT,
    generatedAt: (opts.generatedAt ?? new Date()).toISOString(),
    regime: {
      framework: "NAIC Unfair Property/Casualty Claims Settlement Practices Model Regulation (MDL-902)",
      jurisdiction: claim.compliance.jurisdiction,
      profile: {
        id: profile.id,
        label: profile.label,
        dayCounting: profile.dayCounting,
        decisionCounting: clockCounting(profile, "decision_21d"),
        statusCounting: clockCounting(profile, "status_45d"),
        verification: profile.verification,
        source: profile.source,
      },
    },
    claim: claimSummary(claim),
    timeline,
    steps: claim.run.steps.map((s) => ({
      id: s.id,
      agent: s.agent,
      status: s.status,
      attempts: s.attempts,
      startedAt: s.startedAt ?? null,
      endedAt: s.endedAt ?? null,
      mode: s.mode ?? null,
      summary: s.summary ?? null,
      error: s.error ?? null,
    })),
    trace: claim.run.trace.map((t) => ({ ...t })),
    communications: [...claim.communications]
      .sort((a, b) => a.sentAt.localeCompare(b.sentAt))
      .map((c) => ({
        id: c.id,
        kind: c.kind,
        sentAt: c.sentAt,
        to: maskEmail(c.to),
        from: c.from,
        subject: c.subject,
        provider: c.provider,
        providerMessageId: c.providerMessageId,
        mode: c.mode,
        generatedBy: c.generatedBy,
        regulatoryRefs: c.regulatoryRefs,
        bodySha256: { text: sha256(c.bodyText), html: sha256(c.bodyHtml) },
      })),
    clocks: claim.compliance.clocks.map(clockEntry),
    findings,
    findingSummary: { critical: count("critical"), warning: count("warning"), info: count("info") },
    attestation: claim.compliance.attestation ?? null,
    grades: claim.grades.map((g) => ({
      id: g.id,
      stage: g.stage,
      gradedAt: g.gradedAt,
      charterVersion: g.charterVersion,
      overallScore: g.overallScore,
      letter: g.letter,
      routing: g.stage === "pre_decision" ? g.routing : null,
      deviations: g.deviations.map((d) => ({ type: d.type, severity: d.severity, step: d.step ?? null, control: d.control ?? null, detail: d.detail })),
      mode: g.mode,
    })),
    review: reviewSummary(claim),
    chainProof: {
      ok: verification.ok,
      count: verification.count,
      headHash: verification.headHash,
      brokenAtSeq: verification.brokenAtSeq ?? null,
      reason: verification.reason ?? null,
      claimEventCount: own.length,
      firstSeq: own[0]?.seq ?? null,
      lastSeq: own.at(-1)?.seq ?? null,
      claimEventsHashValid: invalidSeqs.length === 0,
      invalidSeqs,
    },
    disclaimer:
      "Generated by the Meridian proof of concept. MDL-902 is a model regulation; each state adopts its own version, and non-model profiles are illustrative. This pack is not legal advice.",
  };
}
