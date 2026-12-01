/**
 * Pure view-model helpers shared by pages, components, and API messages (no I/O, no React).
 */
import type { AgentDescriptor } from "@/core/agent";
import { runningClocks } from "@/core/regulatory";
import type { AgentId, ClaimRecord, ClaimStatus, ExecutionMode, GradeReport, IntegrationStatus, SlaClock } from "@/core/types";

export const STATUS_LABELS: Record<ClaimStatus, string> = {
  received: "Received",
  in_progress: "In progress",
  awaiting_human: "Awaiting review",
  info_requested: "Info requested",
  approved: "Approved",
  denied: "Denied",
  paid: "Paid",
  closed: "Closed",
  failed: "Failed",
};

/** Display order for status filters (pipeline order). */
export const STATUS_ORDER: ClaimStatus[] = ["received", "in_progress", "awaiting_human", "info_requested", "approved", "denied", "paid", "closed", "failed"];

export function isClaimStatus(v: unknown): v is ClaimStatus {
  return typeof v === "string" && (STATUS_ORDER as string[]).includes(v);
}

export function claimantName(claim: ClaimRecord): string {
  return claim.intake?.claimant.name || claim.submission.claimantName || "Unknown claimant";
}

export function policyNumber(claim: ClaimRecord): string | undefined {
  return claim.intake?.policyNumber ?? claim.submission.policyNumber;
}

/** Best-known loss amount: intake's normalized estimate, else the declared FNOL estimate. */
export function claimAmountCents(claim: ClaimRecord): number | undefined {
  return claim.intake?.estimatedLossCents ?? claim.submission.estimatedLossCents;
}

/** The decided payout when there is one, else the verification recommendation. */
export function payoutCents(claim: ClaimRecord): { cents: number; kind: "decided" | "recommended" } | undefined {
  if (claim.decision) return { cents: claim.decision.payoutCents, kind: "decided" };
  if (claim.verification) return { cents: claim.verification.recommendedPayoutCents, kind: "recommended" };
  return undefined;
}

/** Latest final grade, else latest grade of any stage (mirrors the dashboard's headline grade). */
export function latestGrade(claim: ClaimRecord): GradeReport | undefined {
  const byTime = (gs: GradeReport[]) => [...gs].sort((a, b) => a.gradedAt.localeCompare(b.gradedAt)).at(-1);
  return byTime(claim.grades.filter((g) => g.stage === "final")) ?? byTime(claim.grades);
}

/**
 * The most urgent clock still running as of `asOf` (open, or breached and not yet satisfied). An open §7A decision
 * clock that a timely §7B more-time notice extended is skipped while the extension holds: the 45-day status-letter
 * cadence governs it instead. Once a status letter is missed the extension has lapsed and the clock counts from its
 * own due date again (runningClocks; the compliance evaluation reports DECISION_OVERDUE). Pass the claim's display
 * "now" (nowForClaim).
 */
export function nextDeadline(claim: ClaimRecord, asOf: Date): SlaClock | undefined {
  return runningClocks(claim.compliance.clocks, asOf)[0];
}

export function lossType(claim: ClaimRecord): string | undefined {
  return claim.intake?.lossType;
}

/* ───────────────────────────── Agents ───────────────────────────── */

const INTEGRATION_FOR_AGENT: Record<AgentId, IntegrationStatus["id"][]> = {
  "intake-agent": ["anthropic"],
  "verification-agent": ["anthropic"],
  "assayer-agent": ["anthropic"],
  "comms-agent": ["anthropic", "email"],
  "crm-agent": ["salesforce"],
  "payment-agent": ["stripe"],
  "ops-agent": ["vercel"],
  "compliance-agent": [],
};

/**
 * How an agent currently runs, derived from integration status: AI agents report llm/simulated,
 * integration agents live/mock. Agents with no external dependency (the compliance agent) run as "system".
 */
export function agentModes(agentId: AgentId, statuses: IntegrationStatus[]): { source: string; mode: ExecutionMode }[] {
  const ids = INTEGRATION_FOR_AGENT[agentId] ?? [];
  const found = ids.map((id) => statuses.find((s) => s.id === id)).filter((s): s is IntegrationStatus => s !== undefined);
  return found.length > 0 ? found.map((s) => ({ source: s.label, mode: s.mode })) : [{ source: "In-process", mode: "system" }];
}

/** Agents whose execution mode depends on an integration (e.g. "stripe" → Stripe Payment Agent). */
export function agentsUsingIntegration(id: IntegrationStatus["id"], roster: AgentDescriptor[]): AgentDescriptor[] {
  return roster.filter((a) => (INTEGRATION_FOR_AGENT[a.id] ?? []).includes(id));
}

export function agentName(agentId: AgentId | "human", roster: AgentDescriptor[]): string {
  if (agentId === "human") return "Human reviewer";
  return roster.find((a) => a.id === agentId)?.name ?? agentId;
}

/** Distinct two-letter avatars (several agent names share initials, e.g. "C… Agent"). */
const AGENT_MONOGRAMS: Partial<Record<AgentId, string>> = {
  "intake-agent": "SU",
  "verification-agent": "VE",
  "assayer-agent": "AS",
  "crm-agent": "SF",
  "comms-agent": "CM",
  "payment-agent": "ST",
  "compliance-agent": "CP",
  "ops-agent": "OP",
};

export function agentMonogram(agent: Pick<AgentDescriptor, "id" | "name">): string {
  return AGENT_MONOGRAMS[agent.id] ?? agentInitials(agent.name);
}

export function agentInitials(name: string): string {
  const words = name.replace(/[^A-Za-z ]/g, " ").split(/\s+/).filter(Boolean);
  return words
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
}

/** CSS class for a Process Charter lane ("Systems of Record" → "lane-systems-of-record"). */
export function laneClass(lane: string): string {
  return `lane-${lane.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
}

/**
 * Home-page review callout title: "4 claims waiting for a human decision · 18 waiting on information from the
 * claimant", leaving out a part that is zero. The review queue holds both kinds of claim.
 */
export function queueTitle(awaitingDecision: number, awaitingInfo: number): string {
  const claims = (n: number) => `${n} claim${n === 1 ? "" : "s"}`;
  if (awaitingDecision === 0) return `${claims(awaitingInfo)} waiting on information from the claimant`;
  const decision = `${claims(awaitingDecision)} waiting for a human decision`;
  return awaitingInfo > 0 ? `${decision} · ${awaitingInfo} waiting on information from the claimant` : decision;
}
