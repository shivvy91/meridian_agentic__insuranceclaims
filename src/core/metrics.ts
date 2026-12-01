/**
 * Dashboard KPIs — pure functions over claim files and the calibration log (no I/O).
 */
import type { ClaimRecord, ClaimStatus, DashboardMetrics, CalibrationEntry, GradeReport } from "./types";

export const CLAIM_STATUSES: readonly ClaimStatus[] = [
  "received",
  "in_progress",
  "awaiting_human",
  "info_requested",
  "approved",
  "denied",
  "paid",
  "closed",
  "failed",
];

export function emptyStatusCounts(): Record<ClaimStatus, number> {
  return Object.fromEntries(CLAIM_STATUSES.map((s) => [s, 0])) as Record<ClaimStatus, number>;
}

/** The claim's most authoritative grade: the latest final grade, else the latest grade of any stage. */
export function headlineGrade(claim: ClaimRecord): GradeReport | undefined {
  const latest = (grades: GradeReport[]) => [...grades].sort((a, b) => a.gradedAt.localeCompare(b.gradedAt)).at(-1);
  return latest(claim.grades.filter((g) => g.stage === "final")) ?? latest(claim.grades);
}

export function isStraightThrough(claim: ClaimRecord): boolean {
  return claim.review?.straightThrough !== undefined || claim.decision?.decidedBy.id === "straight-through-policy";
}

const ratio = (num: number, den: number): number | null => (den === 0 ? null : num / den);
const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Straight-through share of decided claims: decided claims the straight-through policy decided, over every decided
 * claim. The one definition behind the "Straight-through" KPI on the Command Center, /api/metrics and AI Operations.
 */
export function straightThroughOfDecided(claims: readonly ClaimRecord[]): { decided: number; straightThrough: number; rate: number | null } {
  const decided = claims.filter((c) => c.decision !== undefined);
  const straightThrough = decided.filter(isStraightThrough).length;
  return { decided: decided.length, straightThrough, rate: ratio(straightThrough, decided.length) };
}

export function computeMetrics(claims: readonly ClaimRecord[], decisions: readonly CalibrationEntry[], ledgerOk: boolean): DashboardMetrics {
  const byStatus = emptyStatusCounts();
  for (const c of claims) byStatus[c.status] += 1;

  const straightThrough = straightThroughOfDecided(claims);

  const gradeScores = claims.map(headlineGrade).filter((g): g is GradeReport => g !== undefined).map((g) => g.overallScore);
  const avgGrade = ratio(
    gradeScores.reduce((sum, s) => sum + s, 0),
    gradeScores.length,
  );

  const clocks = claims.flatMap((c) => c.compliance.clocks);
  const met = clocks.filter((k) => k.status === "met").length;
  const breached = clocks.filter((k) => k.status === "breached").length;

  return {
    totalClaims: claims.length,
    byStatus,
    straightThroughRate: straightThrough.rate ?? 0,
    straightThroughClaims: straightThrough.straightThrough,
    decidedClaims: straightThrough.decided,
    avgGradeScore: avgGrade === null ? null : round1(avgGrade),
    humanAgreementRate: ratio(decisions.filter((d) => d.agreed).length, decisions.length),
    slaMetRate: ratio(met, met + breached),
    openSlaClocks: clocks.filter((k) => k.status === "open").length,
    totalPaidCents: claims.reduce((sum, c) => sum + (c.payment?.status === "posted" ? c.payment.amountCents : 0), 0),
    ledgerOk,
  };
}
