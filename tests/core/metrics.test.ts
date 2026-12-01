import { describe, expect, it } from "vitest";
import { CLAIM_STATUSES, computeMetrics, emptyStatusCounts, headlineGrade, straightThroughOfDecided } from "@/core/metrics";
import type { ClaimRecord, ClaimStatus, CalibrationEntry, GradeReport, SlaClock } from "@/core/types";

const AT = "2026-11-01T00:00:00.000Z";

function grade(stage: GradeReport["stage"], overallScore: number, gradedAt = AT): GradeReport {
  return {
    id: `g-${stage}-${overallScore}`,
    stage,
    gradedAt,
    charterVersion: "1.0.0",
    overallScore,
    letter: "B",
    dimensions: [],
    deviations: [],
    agentScores: [],
    routing: { decision: "human_review", reasons: [] },
    recommendations: [],
    narrative: "",
    mode: "simulated",
  };
}

function clock(key: SlaClock["key"], status: SlaClock["status"]): SlaClock {
  return { key, label: key, regulatoryRef: "ref", startedAt: AT, dueAt: AT, status };
}

function claim(id: string, status: ClaimStatus, extra: Partial<ClaimRecord> = {}): ClaimRecord {
  return {
    id,
    createdAt: AT,
    updatedAt: AT,
    status,
    submission: { channel: "web", receivedAt: AT, narrative: "n" },
    grades: [],
    crm: { participantIds: [], claimItemIds: [], claimCoverageIds: [], warnings: [] },
    communications: [],
    compliance: { jurisdiction: "TX", regime: "NAIC_MDL_902", profileId: "NAIC-MDL-902", clocks: [], findings: [] },
    run: { charterVersion: "1.0.0", steps: [], trace: [] },
    ...extra,
  };
}

const human = { type: "human" as const, id: "adjuster" };
const straightThrough = { type: "system" as const, id: "straight-through-policy" };

function payment(amountCents: number, status: "posted" | "processing" | "failed") {
  return { rail: "stripe_global_payouts" as const, mode: "mock" as const, recipientId: "r", outboundPaymentId: `o-${amountCents}`, amountCents, currency: "usd" as const, status, idempotencyKey: "k", createdAt: AT, updatedAt: AT };
}

function decision(agreed: boolean): CalibrationEntry {
  return {
    id: `d-${agreed}`,
    claimId: "c",
    at: AT,
    reviewer: "r",
    agentRecommendation: { recommendation: "approve", payoutCents: 1 },
    humanDecision: { decision: "approve", payoutCents: 1 },
    agreed,
    delta: "",
  };
}

describe("computeMetrics", () => {
  it("returns zeroed / null metrics for an empty book", () => {
    expect(computeMetrics([], [], true)).toEqual({
      totalClaims: 0,
      byStatus: emptyStatusCounts(),
      straightThroughRate: 0,
      straightThroughClaims: 0,
      decidedClaims: 0,
      avgGradeScore: null,
      humanAgreementRate: null,
      slaMetRate: null,
      openSlaClocks: 0,
      totalPaidCents: 0,
      ledgerOk: true,
    });
    expect(Object.keys(emptyStatusCounts()).sort()).toEqual([...CLAIM_STATUSES].sort());
  });

  it("computes every KPI over a mixed book", () => {
    const claims = [
      claim("st", "closed", {
        review: { requestedAt: AT, reasons: [], history: [], straightThrough: { at: AT, reasons: [] } },
        decision: { outcome: "approved", payoutCents: 268_000, decidedAt: AT, decidedBy: straightThrough },
        payment: payment(268_000, "posted"),
        grades: [grade("pre_decision", 80), grade("final", 94, "2026-11-02T00:00:00.000Z")],
        compliance: { jurisdiction: "TX", regime: "NAIC_MDL_902", profileId: "x", clocks: [clock("ack_15d", "met"), clock("decision_21d", "met"), clock("status_45d", "not_applicable")], findings: [] },
      }),
      claim("adj", "paid", {
        decision: { outcome: "approved", payoutCents: 1_620_000, decidedAt: AT, decidedBy: human },
        payment: payment(1_620_000, "posted"),
        grades: [grade("pre_decision", 71)],
        compliance: { jurisdiction: "CO", regime: "NAIC_MDL_902", profileId: "x", clocks: [clock("ack_15d", "met"), clock("decision_21d", "breached")], findings: [] },
      }),
      claim("pending-pay", "approved", { decision: { outcome: "approved", payoutCents: 50_000, decidedAt: AT, decidedBy: human }, payment: payment(50_000, "processing") }),
      claim("deny", "closed", { decision: { outcome: "denied", payoutCents: 0, provision: "P", decidedAt: AT, decidedBy: human } }),
      claim("wait", "awaiting_human", { compliance: { jurisdiction: "FL", regime: "NAIC_MDL_902", profileId: "x", clocks: [clock("ack_15d", "met"), clock("status_45d", "open")], findings: [] } }),
    ];
    const m = computeMetrics(claims, [decision(true), decision(false), decision(false), decision(true)], false);

    expect(m.totalClaims).toBe(5);
    expect(m.byStatus).toMatchObject({ closed: 2, paid: 1, approved: 1, awaiting_human: 1, failed: 0 });
    expect(m.straightThroughRate).toBe(1 / 4);
    // The KPI shows its numerator and denominator: decided claims only ("wait" has no decision yet).
    expect(m).toMatchObject({ straightThroughClaims: 1, decidedClaims: 4 });
    expect(straightThroughOfDecided(claims)).toEqual({ decided: 4, straightThrough: 1, rate: 1 / 4 });
    expect(m.avgGradeScore).toBe(82.5); // final 94 (not pre 80) and 71
    expect(m.humanAgreementRate).toBe(0.5);
    expect(m.slaMetRate).toBe(4 / 5);
    expect(m.openSlaClocks).toBe(1);
    expect(m.totalPaidCents).toBe(268_000 + 1_620_000); // processing payouts are not "paid"
    expect(m.ledgerOk).toBe(false);
  });

  it("has no straight-through rate until a claim is decided (the dashboard reports 0)", () => {
    expect(straightThroughOfDecided([claim("wait", "awaiting_human")])).toEqual({ decided: 0, straightThrough: 0, rate: null });
    expect(computeMetrics([claim("wait", "awaiting_human")], [], true)).toMatchObject({ straightThroughRate: 0, straightThroughClaims: 0, decidedClaims: 0 });
  });

  it("rounds the average grade to one decimal", () => {
    const claims = [claim("a", "closed", { grades: [grade("final", 90)] }), claim("b", "closed", { grades: [grade("final", 85)] }), claim("c", "closed", { grades: [grade("final", 86)] })];
    expect(computeMetrics(claims, [], true).avgGradeScore).toBe(87);
    expect(computeMetrics([claim("d", "closed", { grades: [grade("final", 88.26)] })], [], true).avgGradeScore).toBe(88.3);
  });
});

describe("headlineGrade", () => {
  it("prefers the latest final grade, else the latest grade of any stage", () => {
    expect(headlineGrade(claim("x", "closed"))).toBeUndefined();
    expect(headlineGrade(claim("x", "closed", { grades: [grade("pre_decision", 70), grade("pre_decision", 75, "2026-11-03T00:00:00.000Z")] }))?.overallScore).toBe(75);
    expect(headlineGrade(claim("x", "closed", { grades: [grade("final", 60), grade("pre_decision", 99, "2026-11-05T00:00:00.000Z")] }))?.overallScore).toBe(60);
  });
});
