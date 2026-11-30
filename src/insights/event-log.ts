/**
 * Trace Register — the event log built from the audit ledger (WP2).
 *
 * One TraceEvent per step-level ledger row (step.started, step.completed, step.waiting, step.skipped, step.failed,
 * step.reopened, review.info_requested), ordered by ledger sequence only: on the injected clock many rows of one
 * run share a timestamp, so `seq` is the one key that keeps the order the events were written in.
 *
 * What the register does not hold: anything below a step (tool calls, LLM calls, letters) and anything the ledger
 * never recorded. A claim with no step rows in the ledger is flagged `ledgerBacked: false` and listed in
 * `degradedCaseIds`; its events are rebuilt from run.trace end times (none, when the claim has not started) and given
 * negative sequence numbers so they can never be mistaken for ledger positions.
 *
 * Pure: no clock, no I/O. The output for a fixed input is deterministic (cases by id, events by seq).
 */
import { CANONICAL_STEP_ORDER } from "@/agents/assayer/charter";
import { STRAIGHT_THROUGH_ACTOR, latestPreDecisionGrade } from "@/core/hitl";
import type {
  ActorRef,
  AuditEvent,
  CaseAttributes,
  ClaimRecord,
  EventLog,
  ExecutionMode,
  ISODate,
  ProcessCharter,
  Share,
  StepId,
  StepStatus,
  TraceCase,
  TraceEvent,
  TraceLifecycle,
} from "@/core/types";
import { isSyntheticClaim } from "./format";
import { compareVersions } from "./versions";

/** Ledger action → lifecycle value. A Map, so a hostile action name ("constructor", "__proto__") matches nothing. */
export const LIFECYCLE_BY_ACTION: ReadonlyMap<string, TraceLifecycle> = new Map<string, TraceLifecycle>([
  ["step.started", "start"],
  ["step.completed", "complete"],
  ["step.waiting", "suspend"],
  ["step.skipped", "skip"],
  ["step.failed", "fail"],
  ["step.reopened", "reopen"],
  ["review.info_requested", "info_request"],
]);

/** run.trace status → lifecycle, for the degraded fallback (a trace only records how a step attempt ended). */
const LIFECYCLE_BY_TRACE_STATUS: ReadonlyMap<StepStatus, TraceLifecycle> = new Map<StepStatus, TraceLifecycle>([
  ["completed", "complete"],
  ["waiting", "suspend"],
  ["skipped", "skip"],
  ["failed", "fail"],
]);

const EXECUTION_MODES: ReadonlySet<string> = new Set<ExecutionMode>(["llm", "simulated", "mock", "live", "human", "system"]);
const ACTOR_TYPES: ReadonlySet<string> = new Set<ActorRef["type"]>(["agent", "human", "system"]);
const UNKNOWN = "unknown";

/** Code-owned band edges (never tuned from data): fraud score 0 | ≤ 0.25 | ≤ 0.5 | above. */
export function fraudBandOf(score: number | undefined): CaseAttributes["fraudBand"] {
  if (typeof score !== "number" || !Number.isFinite(score)) return "unknown";
  if (score <= 0) return "none";
  if (score <= 0.25) return "low";
  if (score <= 0.5) return "elevated";
  return "high";
}

/** Code-owned band edges in integer cents: 0 | under $1,000 | up to and including $5,000 | above. */
export function payoutBandOf(cents: number | undefined): CaseAttributes["payoutBand"] {
  if (typeof cents !== "number" || !Number.isFinite(cents) || cents <= 0) return "none";
  if (cents < 100_000) return "under_1k";
  if (cents <= 500_000) return "1k_to_5k";
  return "over_5k";
}

const text = (v: unknown): string => (typeof v === "string" && v.trim() !== "" ? v : UNKNOWN);

/**
 * What the review gate did with the claim: `straight_through` when the straight-through policy decided it,
 * `human_review` when it waited for a person (including a gate override of a straight-through grade), otherwise
 * the latest pre-decision grade's routing; `not_graded` when no pre-decision grade is on file.
 */
function routingOf(claim: ClaimRecord): CaseAttributes["routing"] {
  const grade = latestPreDecisionGrade(claim);
  if (!grade) return "not_graded";
  if (claim.review?.straightThrough && !claim.review.final) return "straight_through";
  if (claim.review) return "human_review";
  return grade.routing.decision === "straight_through" ? "straight_through" : "human_review";
}

/** Case attributes for one claim. `payoutBand` bands the payout recommended at verification (the amount routing compares with its limit), not the amount finally paid. */
export function caseAttributesOf(claim: ClaimRecord): CaseAttributes {
  const outcome = claim.decision?.outcome;
  return {
    channel: claim.submission.channel,
    lossType: text(claim.intake?.lossType),
    lineOfBusiness: text(claim.intake?.lineOfBusiness),
    jurisdiction: text(claim.compliance.jurisdiction),
    routing: routingOf(claim),
    outcome: outcome === "approved" || outcome === "denied" ? outcome : "open",
    fraudBand: fraudBandOf(claim.verification?.fraudScore),
    payoutBand: payoutBandOf(claim.verification?.recommendedPayoutCents ?? claim.decision?.payoutCents),
    synthetic: isSyntheticClaim(claim),
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function wholeNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;
}

/** A ledger row becomes a TraceEvent only when it is a step-level action on a known step of a known claim. */
function toTraceEvent(row: AuditEvent, knownSteps: ReadonlySet<string>, knownCases: ReadonlySet<string>): TraceEvent | undefined {
  const lifecycle = typeof row.action === "string" ? LIFECYCLE_BY_ACTION.get(row.action) : undefined;
  if (!lifecycle) return undefined;
  if (typeof row.claimId !== "string" || !knownCases.has(row.claimId)) return undefined;
  // Ledger sequence numbers start at 1; anything else is not a ledger position (negatives are reserved for the fallback).
  if (typeof row.seq !== "number" || !Number.isInteger(row.seq) || row.seq < 1) return undefined;
  // An information request is always an event on the review gate, whatever step the row was filed under.
  const activity: unknown = lifecycle === "info_request" ? "human_review" : row.step;
  if (typeof activity !== "string" || !knownSteps.has(activity)) return undefined;

  const actor: unknown = row.actor;
  const actorId = isRecord(actor) && typeof actor.id === "string" && actor.id !== "" ? actor.id : UNKNOWN;
  const actorType = isRecord(actor) && typeof actor.type === "string" && ACTOR_TYPES.has(actor.type) ? (actor.type as ActorRef["type"]) : "system";
  const detail: Record<string, unknown> = isRecord(row.detail) ? row.detail : {};
  // step.reopened records `attempts` (executions so far); every other step row records `attempt`.
  const attempt = wholeNumber(detail.attempt) ?? wholeNumber(detail.attempts);
  const duration = typeof detail.durationMs === "number" && Number.isFinite(detail.durationMs) && detail.durationMs >= 0 ? detail.durationMs : undefined;

  return {
    caseId: row.claimId,
    seq: row.seq,
    at: String(row.ts),
    activity: activity as StepId,
    lifecycle,
    resource: actorId,
    resourceType: actorType,
    ...(typeof row.mode === "string" && EXECUTION_MODES.has(row.mode) ? { mode: row.mode } : {}),
    ...(attempt !== undefined ? { attempt } : {}),
    ...(duration !== undefined ? { durationMs: duration } : {}),
  };
}

/** Who a run.trace entry is attributed to when the ledger cannot say (degraded cases only). */
function fallbackActor(claim: ClaimRecord, step: StepId, lifecycle: TraceLifecycle, charter: ProcessCharter): ActorRef {
  const agent = claim.run.steps.find((s) => s.id === step)?.agent ?? charter.nodes.find((n) => n.id === step)?.agent;
  if (!agent) return { type: "system", id: UNKNOWN };
  if (agent !== "human") return { type: "agent", id: agent };
  if (lifecycle === "complete") {
    if (claim.review?.final) return { type: "human", id: claim.review.final.reviewer };
    if (claim.review?.straightThrough) return STRAIGHT_THROUGH_ACTOR;
  }
  return { type: "human", id: "review-queue" };
}

/** Events for a claim with no step rows in the ledger, from run.trace (end times only; no starts, attempts or durations). */
function traceFallback(claim: ClaimRecord, knownSteps: ReadonlySet<string>, charter: ProcessCharter): Omit<TraceEvent, "seq">[] {
  const out: Omit<TraceEvent, "seq">[] = [];
  for (const entry of claim.run.trace) {
    const lifecycle = LIFECYCLE_BY_TRACE_STATUS.get(entry.status);
    if (!lifecycle || typeof entry.step !== "string" || !knownSteps.has(entry.step)) continue;
    const actor = fallbackActor(claim, entry.step, lifecycle, charter);
    out.push({ caseId: claim.id, at: String(entry.at), activity: entry.step, lifecycle, resource: actor.id, resourceType: actor.type });
  }
  return out;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** One TraceEvent per step-level ledger row, ordered by ledger seq; claims without ledger rows are flagged degraded. */
export function buildEventLog(claims: readonly ClaimRecord[], events: readonly AuditEvent[], charter: ProcessCharter): EventLog {
  const knownSteps = new Set<string>([...CANONICAL_STEP_ORDER, ...charter.nodes.map((n) => n.id)]);

  // One case per claim id (a repeated id keeps the first record), in id order whatever order the claims arrive in.
  const claimById = new Map<string, ClaimRecord>();
  for (const claim of claims) if (!claimById.has(claim.id)) claimById.set(claim.id, claim);
  const ordered = [...claimById.values()].sort((a, b) => byText(a.id, b.id));
  const knownCases = new Set(claimById.keys());

  const ledgerEvents: TraceEvent[] = [];
  const backed = new Set<string>();
  for (const row of events) {
    const ev = toTraceEvent(row, knownSteps, knownCases);
    if (!ev) continue;
    ledgerEvents.push(ev);
    backed.add(ev.caseId);
  }

  const cases: TraceCase[] = [];
  const degradedCaseIds: string[] = [];
  const reconstructed: Omit<TraceEvent, "seq">[] = [];
  for (const claim of ordered) {
    // The rule is deliberately simple: a case is ledger-backed exactly when the ledger holds a step row for it.
    // (A claim that has not started is flagged too; its trace is empty, so it contributes no events.)
    const degraded = !backed.has(claim.id);
    if (degraded) {
      degradedCaseIds.push(claim.id);
      reconstructed.push(...traceFallback(claim, knownSteps, charter));
    }
    cases.push({
      caseId: claim.id,
      charterVersion: latestPreDecisionGrade(claim)?.charterVersion ?? claim.run.charterVersion,
      closed: claim.status === "closed",
      ledgerBacked: !degraded,
      attributes: caseAttributesOf(claim),
    });
  }

  // Reconstructed events get −N … −1 (case id order, then trace order): ordered within their case, never a ledger seq.
  const fallbackEvents: TraceEvent[] = reconstructed.map((ev, i) => ({ ...ev, seq: i - reconstructed.length }));
  const all = [...fallbackEvents, ...ledgerEvents]
    .map((ev, index) => ({ ev, index }))
    .sort((a, b) => a.ev.seq - b.ev.seq || a.index - b.index)
    .map(({ ev }) => ev);

  return { cases, events: all, degradedCaseIds };
}

/** The headline counts of a register, for the summary strip, the API and the demo line. */
export interface EventLogSummary {
  cases: number;
  events: number;
  closedCases: number;
  ledgerBackedCases: number;
  degradedCases: number;
  /** Synthetic (Proving Cohort) cases among all cases. */
  synthetic: Share;
  /** Charter versions the cases were graded under, oldest first (semver order: 1.9.0 before 1.10.0; unparseable strings last). */
  charterVersions: string[];
  /** Timestamps of the first and last event by sequence (absent for an empty register). */
  firstAt?: ISODate;
  lastAt?: ISODate;
}

export function summarizeEventLog(log: EventLog): EventLogSummary {
  const ledgerRows = log.events.filter((e) => e.seq > 0);
  const span = ledgerRows.length > 0 ? ledgerRows : log.events;
  return {
    cases: log.cases.length,
    events: log.events.length,
    closedCases: log.cases.filter((c) => c.closed).length,
    ledgerBackedCases: log.cases.filter((c) => c.ledgerBacked).length,
    degradedCases: log.degradedCaseIds.length,
    synthetic: { hits: log.cases.filter((c) => c.attributes.synthetic).length, n: log.cases.length },
    charterVersions: [...new Set(log.cases.map((c) => c.charterVersion))].sort(compareVersions),
    ...(span.length > 0 ? { firstAt: span[0].at, lastAt: span[span.length - 1].at } : {}),
  };
}
