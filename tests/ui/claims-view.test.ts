import { describe, expect, it } from "vitest";
import type { AgentDescriptor } from "@/core/agent";
import {
  agentInitials,
  agentModes,
  agentMonogram,
  agentName,
  agentsUsingIntegration,
  claimAmountCents,
  claimantName,
  isClaimStatus,
  laneClass,
  latestGrade,
  nextDeadline,
  payoutCents,
  queueTitle,
} from "@/lib/claims-view";
import { STATUSES, makeClaimFixture, makeGrade } from "./fixtures";

const ROSTER = [
  { id: "payment-agent", name: "Stripe Payment Agent" },
  { id: "comms-agent", name: "Communications Agent" },
  { id: "crm-agent", name: "Salesforce FSC Agent" },
] as AgentDescriptor[];

/** "Now" for the fixture's clocks: after its Dec 20 decision date, before its Jan 13 status letter. */
const JAN_1 = new Date("2027-01-01T12:00:00.000Z");

describe("claim view helpers", () => {
  it("prefers intake data over raw FNOL fields", () => {
    const claim = makeClaimFixture();
    expect(claimantName(claim)).toBe("Marcus Ellery");
    expect(claimAmountCents(claim)).toBe(1_850_000);
    claim.intake = {
      claimant: { name: "M. Ellery", role: "insured" },
      lossType: "water_damage",
      summary: "",
      damagedItems: [],
      estimatedLossCents: 1_800_000,
      injuriesReported: false,
      missingInformation: [],
      completenessScore: 1,
      confidence: 1,
      extractedAt: "2026-11-29T12:00:00.000Z",
      mode: "simulated",
    };
    expect(claimantName(claim)).toBe("M. Ellery");
    expect(claimAmountCents(claim)).toBe(1_800_000);
    expect(claimantName(makeClaimFixture({ submission: { channel: "web", receivedAt: "2026-11-29T00:00:00Z", narrative: "x" } }))).toBe("Unknown claimant");
  });

  it("reports decided payouts ahead of recommendations", () => {
    const claim = makeClaimFixture();
    expect(payoutCents(claim)).toBeUndefined();
    claim.decision = { outcome: "approved", payoutCents: 1_620_000, decidedAt: "2026-11-30T00:00:00Z", decidedBy: { type: "human", id: "adjuster.lee" } };
    expect(payoutCents(claim)).toEqual({ cents: 1_620_000, kind: "decided" });
  });

  it("picks the latest final grade, else the latest grade", () => {
    const claim = makeClaimFixture({
      grades: [makeGrade("pre_decision", "2026-11-29T12:05:00Z", 70, "C"), makeGrade("pre_decision", "2026-11-29T12:06:00Z", 75, "C")],
    });
    expect(latestGrade(claim)?.overallScore).toBe(75);
    claim.grades.unshift(makeGrade("final", "2026-11-29T12:10:00Z", 91, "A"));
    expect(latestGrade(claim)?.letter).toBe("A");
    expect(latestGrade(makeClaimFixture())).toBeUndefined();
  });

  it("finds the most urgent running clock (ignores satisfied clocks)", () => {
    expect(nextDeadline(makeClaimFixture(), JAN_1)?.key).toBe("decision_21d");
    const allMet = makeClaimFixture();
    allMet.compliance.clocks = allMet.compliance.clocks.map((c) => ({ ...c, status: "met" as const, satisfiedAt: c.dueAt }));
    expect(nextDeadline(allMet, JAN_1)).toBeUndefined();
  });

  it("skips a §7A decision clock that a §7B more-time notice extended: the status-letter clock is next", () => {
    // Decision clock due Dec 20 (now past), extended by a notice on Dec 18; the §7B letter is due Jan 13.
    const extended = makeClaimFixture();
    extended.compliance.clocks = extended.compliance.clocks.map((c) => (c.key === "decision_21d" ? { ...c, extendedAt: "2026-12-18T12:00:00.000Z" } : c));
    expect(nextDeadline(extended, JAN_1)?.key).toBe("status_45d");
    expect(nextDeadline(extended, JAN_1)?.dueAt).toBe("2027-01-13T12:00:00.000Z");
    // A breached decision clock still counts (as in the compliance evaluation), extended or not.
    const breached = makeClaimFixture();
    breached.compliance.clocks = breached.compliance.clocks.map((c) => (c.key === "decision_21d" ? { ...c, status: "breached" as const, extendedAt: "2026-12-18T12:00:00.000Z" } : c));
    expect(nextDeadline(breached, JAN_1)?.key).toBe("decision_21d");
  });

  it("counts an extended decision clock again once a missed §7B status letter voided the extension", () => {
    const extended = makeClaimFixture();
    extended.compliance.clocks = extended.compliance.clocks.map((c) => (c.key === "decision_21d" ? { ...c, extendedAt: "2026-12-18T12:00:00.000Z" } : c));
    // Jan 20: the cycle-1 letter due Jan 13 was never sent, so the Dec 20 decision date binds again and is the next deadline.
    const lapsedOn = new Date("2027-01-20T12:00:00.000Z");
    expect(nextDeadline(extended, lapsedOn)).toMatchObject({ key: "decision_21d", dueAt: "2026-12-20T12:00:00.000Z" });
    // Sent on Jan 12 instead (on time), the extension holds: nothing else is running.
    const kept = structuredClone(extended);
    kept.compliance.clocks = kept.compliance.clocks.map((c) => (c.key === "status_45d" ? { ...c, status: "met" as const, satisfiedAt: "2027-01-12T12:00:00.000Z" } : c));
    expect(nextDeadline(kept, lapsedOn)).toBeUndefined();
  });

  it("validates claim statuses", () => {
    expect(isClaimStatus("awaiting_human")).toBe(true);
    expect(isClaimStatus("pending")).toBe(false);
    expect(isClaimStatus(undefined)).toBe(false);
  });

  it("titles the review callout by who the queued claims are waiting on, leaving out a zero part", () => {
    expect(queueTitle(4, 18)).toBe("4 claims waiting for a human decision · 18 waiting on information from the claimant");
    expect(queueTitle(1, 0)).toBe("1 claim waiting for a human decision");
    expect(queueTitle(0, 18)).toBe("18 claims waiting on information from the claimant");
    expect(queueTitle(0, 1)).toBe("1 claim waiting on information from the claimant");
  });
});

describe("agent view helpers", () => {
  it("derives agent modes from integration status", () => {
    expect(agentModes("intake-agent", STATUSES)).toEqual([{ source: "Claude (Anthropic API)", mode: "simulated" }]);
    expect(agentModes("crm-agent", STATUSES)).toEqual([{ source: "Salesforce Financial Services Cloud", mode: "live" }]);
    expect(agentModes("comms-agent", STATUSES).map((m) => m.mode)).toEqual(["simulated", "mock"]);
    expect(agentModes("compliance-agent", STATUSES)).toEqual([{ source: "In-process", mode: "system" }]);
  });

  it("lists agents that depend on an integration", () => {
    expect(agentsUsingIntegration("stripe", ROSTER).map((a) => a.id)).toEqual(["payment-agent"]);
    expect(agentsUsingIntegration("email", ROSTER).map((a) => a.id)).toEqual(["comms-agent"]);
  });

  it("names agents, initials, and lane classes", () => {
    expect(agentName("payment-agent", ROSTER)).toBe("Stripe Payment Agent");
    expect(agentName("human", ROSTER)).toBe("Human reviewer");
    expect(agentInitials("Salesforce FSC Agent")).toBe("SF");
    expect(agentInitials("Vercel Ops Agent")).toBe("VO");
    const monograms = ["intake-agent", "verification-agent", "assayer-agent", "crm-agent", "comms-agent", "payment-agent", "compliance-agent", "ops-agent"].map((id) =>
      agentMonogram({ id: id as AgentDescriptor["id"], name: "Some Agent" }),
    );
    expect(new Set(monograms).size).toBe(8);
    expect(agentMonogram({ id: "assayer-agent", name: "Assayer Agent" })).toBe("AS");
    expect(laneClass("Systems of Record")).toBe("lane-systems-of-record");
    expect(laneClass("Intake")).toBe("lane-intake");
  });
});
