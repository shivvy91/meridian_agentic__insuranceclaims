/**
 * Correctness review of the Proving Run (regression tests for defects found by cross-checking a full cohort run).
 *
 * On the 70-claim cohort the cohort summary and the Worked Paths table both count 19 straight-through claims, while
 * the proving run recorded afterwards says "straight-through 16 of 70 before". Neither number is wrong: "before" is
 * a replay under the routing in force NOW, and three wave-A claims went straight through under charter 1.0.0 with a
 * payout the 1.1.0 limit already sends to a person. The run did not say so, which left two sections of one report
 * disagreeing without an explanation.
 */
import { describe, expect, it } from "vitest";
// Helpers first: they load the agent registry, the root of the agent import graph.
import "../helpers";
import { DEFAULT_PROCESS_CHARTER, DEFAULT_ROUTING, applyCharterChange, effectiveRouting } from "@/agents/assayer/charter";
import { routeForDecision } from "@/agents/assayer/grading";
import type { ClaimRecord, ProcessCharter, ProvingScenario } from "@/core/types";
import { computeProvingRun } from "@/insights/proving-run";
import { makeClaimFixture, makeGrade } from "../ui/fixtures";

const AT = "2026-11-30T12:00:00.000Z";
const HOLDER = "holder@example.com";
const POLICIES = [{ policyNumber: "POL-1", holderEmail: HOLDER }];
const V10: ProcessCharter = structuredClone(DEFAULT_PROCESS_CHARTER);
const V11 = applyCharterChange(V10, { kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 500_000, to: 250_000 }, { at: AT });
/** A later version that LOOSENS the governed limit again (an accepted amendment can do that to the charter). */
const V12_LOOSER = applyCharterChange(V11, { kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 250_000, to: 400_000 }, { at: AT });

/** A claim file whose stored pre-decision routing is exactly what the real routing rules produce under `charter`. */
function claim(id: string, payout: number, charter: ProcessCharter): ClaimRecord {
  const c = makeClaimFixture({
    id,
    status: "closed",
    submission: { channel: "web", receivedAt: AT, narrative: "n", claimantName: "Pat Holder", claimantEmail: HOLDER, policyNumber: "POL-1" },
    intake: {
      claimant: { name: "Pat Holder", email: HOLDER, role: "insured" },
      policyNumber: "POL-1",
      lossType: "collision",
      summary: "s",
      damagedItems: [],
      estimatedLossCents: payout + 50_000,
      injuriesReported: false,
      missingInformation: [],
      completenessScore: 1,
      confidence: 0.95,
      extractedAt: AT,
      mode: "simulated",
    },
    verification: {
      policyFound: true,
      policyInForceAtLoss: true,
      covered: true,
      exclusionsTriggered: [],
      fraudSignals: [],
      fraudScore: 0,
      documentChecks: [],
      proofOfLossComplete: true,
      recommendedReserveCents: payout,
      recommendedPayoutCents: payout,
      recommendation: "approve",
      rationale: "r",
      confidence: 0.9,
      verifiedAt: AT,
      mode: "simulated",
    },
  });
  const routing = routeForDecision(c, effectiveRouting(DEFAULT_ROUTING, charter), 95, [], charter.version, { holderEmail: HOLDER });
  c.grades = [{ ...makeGrade("pre_decision", AT, 95, "A"), charterVersion: charter.version, routing, mode: "simulated" }];
  return c;
}

const storedStraightThrough = (claims: readonly ClaimRecord[]) => claims.filter((c) => c.grades[0].routing.decision === "straight_through").length;
const whatIf = (to: number): ProvingScenario => ({ kind: "what_if", key: "routing.autoApproveLimitCents", to });

describe("computeProvingRun: 'before' is a replay under the routing in force, and the run says when that differs from history", () => {
  it("names the claims that went straight through under an older, looser version but count as routed to a person before", () => {
    const claims = [
      claim("C-OLD-4000", 400_000, V10), // straight-through under 1.0.0 ($5,000); today's $2,500 limit gates it
      claim("C-OLD-3000", 300_000, V10), // the same
      claim("C-OLD-2000", 200_000, V10), // straight-through then and now
      claim("C-NEW-2000", 200_000, V11),
      claim("C-NEW-3000", 300_000, V11), // a person had it under 1.1.0
    ];
    expect(storedStraightThrough(claims)).toBe(4);

    const r = computeProvingRun({ scenario: whatIf(150_000), active: V11, charters: new Map([[V10.version, V10], [V11.version, V11]]), operator: { ...DEFAULT_ROUTING }, claims, policies: POLICIES, at: AT });

    // The replay itself is unchanged: 2 of the 5 are straight-through under today's rules, and both flip.
    expect(r.population).toEqual({ claims: 5, replayed: 5, notReplayable: 0, baselineMismatch: 0 });
    expect(r.straightThrough).toEqual({ before: { hits: 2, n: 5 }, after: { hits: 0, n: 5 } });
    expect(r.flipped.map((f) => f.claimId)).toEqual(["C-NEW-2000", "C-OLD-2000"]);

    // 4 claims were straight-through when graded, "before" says 2: the run must account for the other 2.
    const notes = r.notes.join(" ");
    expect(notes).toContain("2 replayed claims went straight through under the charter version they were graded under");
    expect(notes).toContain("v1.1.0");
    expect(notes).toMatch(/"before" \(2\) is lower than the 4 that were straight-through when graded/);
  });

  it("says nothing extra when every replayed claim routes today as it did when graded", () => {
    const claims = [claim("C-A", 200_000, V11), claim("C-B", 300_000, V11), claim("C-C", 100_000, V10)];
    const r = computeProvingRun({ scenario: whatIf(150_000), active: V11, charters: new Map([[V10.version, V10], [V11.version, V11]]), operator: { ...DEFAULT_ROUTING }, claims, policies: POLICIES, at: AT });
    expect(r.straightThrough.before).toEqual({ hits: 2, n: 3 });
    expect(r.notes.join(" ")).not.toContain("when graded");
  });

  it("accounts for the opposite case too: a claim a person had under a stricter version that today's looser charter would pass", () => {
    const claims = [
      claim("C-GATED-3000", 300_000, V11), // human review under 1.1.0 ($2,500); straight-through under 1.2.0 ($4,000)
      claim("C-ST-2000", 200_000, V11),
    ];
    expect(storedStraightThrough(claims)).toBe(1);
    const r = computeProvingRun({
      scenario: whatIf(350_000),
      active: V12_LOOSER,
      charters: new Map([[V11.version, V11], [V12_LOOSER.version, V12_LOOSER]]),
      operator: { ...DEFAULT_ROUTING },
      claims,
      policies: POLICIES,
      at: AT,
    });
    expect(r.straightThrough).toEqual({ before: { hits: 2, n: 2 }, after: { hits: 2, n: 2 } });
    const notes = r.notes.join(" ");
    expect(notes).toContain("1 replayed claim waited for a person under the charter version it was graded under");
    expect(notes).toMatch(/"before" \(2\) is higher than the 1 that was straight-through when graded/);
  });
});
