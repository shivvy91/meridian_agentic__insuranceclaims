/**
 * Runs golden cases through the REAL pipeline and records what happened.
 *
 * Each case gets its own Meridian instance in its own temp data dir (no cross-case leakage — e.g. two collision
 * cases on one policy must not look like duplicates of each other) and a frozen clock. The pipeline is exactly
 * what production runs: createMeridian → submitClaim(autoAdvance) → intake → crm_open → acknowledge → verify →
 * grade → human gate (straight-through claims continue to decision, payment and close). Integrations are forced
 * to their in-process mocks and routing to the documented defaults, so a developer's .env cannot change a score.
 *
 * Clock: SAMPLE_POLICIES is built relative to the day the module loads, so a calendar-fixed date would push loss
 * dates outside the policy periods. `policyBookBase()` recovers that day from the policy book itself and the
 * clock is frozen at 12:00 UTC on it — fixed for the run, aligned with the policy terms.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type { AppConfig } from "@/core/config";
import { MDL_902 } from "@/core/regulatory";
import { createMeridian, type DeepPartial } from "@/core/runtime";
import type { AuditEvent, ClaimRecord, FnolSubmission } from "@/core/types";
import { buildSamplePolicies, SAMPLE_POLICIES } from "@/data/policies";
import { missingInfoKeys } from "./missing-info";
import { policyByNumber } from "./oracle";
import type { CaseObservation, EvalCase, LlmTelemetry, ObservedRouting, Recommendation } from "./types";

const DAY_MS = 86_400_000;

/** The documented straight-through policy the labels assume (ARCHITECTURE.md §3, BUILD_SPEC §3.3). */
export const EVAL_ROUTING: AppConfig["routing"] = { mode: "risk_based", autoApproveLimitCents: 500_000, minGradeScore: 85, maxFraudScore: 0.25 };

/** 12:00 UTC on the day SAMPLE_POLICIES was materialized (searches ±2 days around now). */
export function policyBookBase(now: Date = new Date()): Date {
  const sameDates = (base: Date) =>
    buildSamplePolicies(base).every((p, i) => p.effectiveDate === SAMPLE_POLICIES[i]?.effectiveDate && p.expirationDate === SAMPLE_POLICIES[i]?.expirationDate);
  const noon = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 12);
  for (const offset of [0, -1, 1, -2, 2]) {
    const candidate = new Date(noon + offset * DAY_MS);
    if (sameDates(candidate)) return candidate;
  }
  throw new Error("Could not align the eval clock with the policy book (SAMPLE_POLICIES dates are not relative to a nearby day)");
}

export interface RunnerOptions {
  base: Date;
  /** Parent directory; each case writes to <rootDir>/<case id>. */
  rootDir: string;
  llmMode: "simulated" | "llm";
}

export function evalConfig(llmMode: RunnerOptions["llmMode"]): DeepPartial<AppConfig> {
  return {
    llm: { mode: llmMode },
    routing: EVAL_ROUTING,
    stripe: { live: false },
    salesforce: { live: false },
    email: { live: false },
    vercel: { live: false },
  };
}

function tag(submission: FnolSubmission, scenario: string): FnolSubmission {
  return { ...submission, scenario: scenario.slice(0, 64) };
}

export async function runCase(c: EvalCase, opts: RunnerOptions): Promise<CaseObservation> {
  const dataDir = join(opts.rootDir, c.id);
  mkdirSync(dataDir, { recursive: true });
  const frozen = opts.base.getTime();
  const meridian = createMeridian({ dataDir, now: () => new Date(frozen), config: evalConfig(opts.llmMode) });

  let claim: ClaimRecord;
  let latencyMs = 0;
  try {
    for (const [i, prior] of (c.priorSubmissions?.(opts.base) ?? []).entries()) {
      await meridian.submitClaim(tag(prior, `eval:${c.id}:prior${i + 1}`));
    }
    const t0 = performance.now();
    claim = await meridian.submitClaim(tag(c.build(opts.base), `eval:${c.id}`));
    latencyMs = Math.round(performance.now() - t0);
  } catch (err) {
    return errorObservation(c.id, err instanceof Error ? err.message : String(err));
  }

  const events = await meridian.listAudit({ claimId: claim.id });
  const ledger = await meridian.verifyLedger();
  return observe(c.id, claim, events, ledger.ok, latencyMs);
}

function errorObservation(caseId: string, error: string): CaseObservation {
  return {
    caseId,
    claimId: "",
    status: "error",
    error,
    routing: { decision: "not_reached", reasons: [] },
    compliance: { acknowledgmentSent: false, acknowledgmentHasRef: false },
    ledgerOk: false,
    llm: emptyTelemetry(),
    latencyMs: 0,
  };
}

export function emptyTelemetry(): LlmTelemetry {
  return { calls: 0, byMode: {}, byTask: {}, fallbackReasons: {}, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, latencyMs: 0 };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const bump = (counts: Record<string, number>, key: string) => (counts[key] = (counts[key] ?? 0) + 1);

/**
 * LLM telemetry from the claim's own ledger (`llm.generate` events written by each AI agent). The model id the
 * events carry is deliberately NOT copied: reports name the execution mode, not a model.
 */
export function llmTelemetry(events: readonly AuditEvent[]): LlmTelemetry {
  const t = emptyTelemetry();
  for (const e of events) {
    if (e.action !== "llm.generate") continue;
    t.calls += 1;
    bump(t.byMode, e.mode ?? "unknown");
    const d = e.detail ?? {};
    bump(t.byTask, typeof d.task === "string" ? d.task : "unknown");
    if (typeof d.fallbackReason === "string" && d.fallbackReason) bump(t.fallbackReasons, d.fallbackReason);
    const usage = (d.usage ?? {}) as Record<string, unknown>;
    t.inputTokens += num(usage.inputTokens);
    t.outputTokens += num(usage.outputTokens);
    t.cacheReadTokens += num(usage.cacheReadTokens);
    t.latencyMs += num(d.latencyMs);
  }
  return t;
}

/** "Recommendation: approve — Covered collision loss …." → "Covered collision loss …" */
export function recommendationReason(rationale: string): string | undefined {
  const m = /Recommendation:\s*(?:approve|deny|investigate)\s*[—-]\s*(.+?)(?:\.\s|\.$|$)/.exec(rationale);
  return m?.[1]?.trim().slice(0, 220);
}

function routingOf(claim: ClaimRecord): { decision: ObservedRouting; reasons: string[] } {
  const pre = claim.grades.filter((g) => g.stage === "pre_decision").at(-1);
  if (pre) return { decision: pre.routing.decision, reasons: pre.routing.reasons };
  if (claim.review?.straightThrough) return { decision: "straight_through", reasons: claim.review.straightThrough.reasons };
  return { decision: "not_reached", reasons: [] };
}

export function observe(caseId: string, claim: ClaimRecord, events: readonly AuditEvent[], ledgerOk: boolean, latencyMs: number): CaseObservation {
  const failed = claim.run.steps.find((s) => s.status === "failed");
  const intake = claim.intake;
  const v = claim.verification;
  const ack = claim.communications.find((m) => m.kind === "acknowledgment");
  return {
    caseId,
    claimId: claim.id,
    status: claim.status,
    failedStep: failed?.id,
    error: failed?.error,
    intake: intake && {
      lossType: intake.lossType,
      policyNumber: intake.policyNumber,
      resolvedPolicyNumber: policyByNumber(intake.policyNumber)?.policyNumber ?? null,
      estimatedLossCents: intake.estimatedLossCents,
      missingInformation: intake.missingInformation,
      missingKeys: missingInfoKeys(intake.missingInformation),
      claimantRole: intake.claimant.role,
      lossDate: intake.lossDate,
      mode: intake.mode,
    },
    verification: v && {
      recommendation: v.recommendation as Recommendation,
      recommendedPayoutCents: v.recommendedPayoutCents,
      covered: v.covered,
      policyInForceAtLoss: v.policyInForceAtLoss,
      fraudSignals: v.fraudSignals.map((s) => s.code),
      fraudScore: v.fraudScore,
      exclusions: v.exclusionsTriggered.map((e) => e.provision),
      recommendationReason: recommendationReason(v.rationale),
      mode: v.mode,
    },
    routing: routingOf(claim),
    decision: claim.decision && { outcome: claim.decision.outcome, payoutCents: claim.decision.payoutCents, decidedBy: `${claim.decision.decidedBy.type}:${claim.decision.decidedBy.id}` },
    compliance: {
      acknowledgmentSent: !!ack,
      acknowledgmentHasRef: !!ack?.regulatoryRefs.includes(MDL_902.ack),
      acknowledgmentProvider: ack?.provider,
      ack15dStatus: claim.compliance.clocks.find((k) => k.key === "ack_15d")?.status,
    },
    ledgerOk,
    llm: llmTelemetry(events),
    latencyMs,
  };
}

/** Runs cases with a small worker pool (results keep the input order). Each case is isolated, so this is safe. */
export async function runCases(cases: readonly EvalCase[], opts: RunnerOptions, concurrency = 1, onDone?: (obs: CaseObservation, index: number) => void): Promise<CaseObservation[]> {
  const out: CaseObservation[] = new Array(cases.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= cases.length) return;
      out[i] = await runCase(cases[i], opts);
      onDone?.(out[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, cases.length)) }, worker));
  return out;
}
