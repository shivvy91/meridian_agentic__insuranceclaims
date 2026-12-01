/**
 * Pure view-model helpers for the claim file, review queue and governance pages (no React, no I/O).
 * Builds on the shared helpers in @/lib/claims-view; nothing here mutates a claim.
 */
import { isExtended } from "@/core/regulatory";
import type { ClaimRecord, ClaimStatus, GradeReport, SlaClock, StepId, StepState } from "@/core/types";
import { claimAmountCents, nextDeadline } from "@/lib/claims-view";

export function latestPreDecisionGrade(claim: ClaimRecord): GradeReport | undefined {
  return claim.grades.filter((g) => g.stage === "pre_decision").at(-1);
}

export function isReviewable(status: ClaimStatus): boolean {
  return status === "awaiting_human" || status === "info_requested";
}

/** A run can be (re)started when it has not begun, stalled mid-run, or failed (advance retries the failed step). */
export function canAdvance(status: ClaimStatus): boolean {
  return status === "received" || status === "in_progress" || status === "failed";
}

/** The step the run is positioned at: first step that is neither completed nor skipped. */
export function currentStepId(steps: readonly StepState[]): StepId | undefined {
  return steps.find((s) => s.status !== "completed" && s.status !== "skipped")?.id;
}

/** Most urgent regulatory deadline first; claims without a running clock last; stable by age then id. */
export function sortByUrgency(claims: readonly ClaimRecord[]): ClaimRecord[] {
  const due = (c: ClaimRecord) => {
    const clock = nextDeadline(c);
    return clock ? new Date(clock.dueAt).getTime() : Number.POSITIVE_INFINITY;
  };
  return [...claims].sort((a, b) => due(a) - due(b) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export type UrgencyTone = "danger" | "warning" | "info" | "neutral";

const URGENT_WINDOW_MS = 3 * 86_400_000;

/** Overdue → danger; due within 3 days → warning; otherwise info. */
export function urgencyTone(dueAt: string | undefined, now: Date): UrgencyTone {
  if (!dueAt) return "neutral";
  const ms = new Date(dueAt).getTime() - now.getTime();
  if (Number.isNaN(ms)) return "neutral";
  if (ms < 0) return "danger";
  return ms <= URGENT_WINDOW_MS ? "warning" : "info";
}

/**
 * Tone for a clock's current state: met → success, breached → danger, open → by urgency. An open decision clock
 * extended by a §7B more-time notice is info: its 21-day date no longer binds; the status-letter clocks carry the urgency.
 */
export function clockTone(clock: SlaClock, now: Date): UrgencyTone | "success" {
  if (clock.status === "met") return "success";
  if (clock.status === "breached") return "danger";
  if (clock.status === "not_applicable") return "neutral";
  if (isExtended(clock)) return "info";
  return urgencyTone(clock.dueAt, now);
}

export interface PayoutBreakdown {
  lossCents?: number;
  limitCents?: number;
  /** min(loss, limit) */
  cappedCents?: number;
  deductibleCents?: number;
  /** max(0, min(loss, limit) − deductible), recomputed for display; the verification agent's figure is authoritative. */
  computedPayoutCents?: number;
  recommendedPayoutCents?: number;
  /** True when the display recomputation and the agent's recommendation disagree (e.g. not covered → $0). */
  differs: boolean;
}

export function payoutBreakdown(claim: ClaimRecord): PayoutBreakdown {
  const v = claim.verification;
  const lossCents = claimAmountCents(claim);
  const coverage = v?.coverageMatched;
  const cappedCents = lossCents !== undefined && coverage ? Math.min(lossCents, coverage.limitCents) : undefined;
  const computedPayoutCents = cappedCents !== undefined && coverage ? Math.max(0, cappedCents - coverage.deductibleCents) : undefined;
  const recommendedPayoutCents = v?.recommendedPayoutCents;
  return {
    lossCents,
    limitCents: coverage?.limitCents,
    cappedCents,
    deductibleCents: coverage?.deductibleCents,
    computedPayoutCents,
    recommendedPayoutCents,
    differs: computedPayoutCents !== undefined && recommendedPayoutCents !== undefined && computedPayoutCents !== recommendedPayoutCents,
  };
}

/** Charter node labels keyed by step id. */
export function stepLabels(nodes: readonly { id: StepId; label: string }[]): Partial<Record<StepId, string>> {
  return Object.fromEntries(nodes.map((n) => [n.id, n.label]));
}
