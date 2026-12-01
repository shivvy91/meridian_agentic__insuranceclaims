import { describe, expect, it } from "vitest";
import {
  REGULATORY_PROFILES,
  addRegulatoryDays,
  clockCounting,
  closeClock,
  describeDayCounting,
  extendDecisionClock,
  extensionHolds,
  extensionLapse,
  initComplianceState,
  makeClock,
  markProofOfLoss,
  missedStatusCycles,
  profileForState,
  rearmStatusClock,
  rebaseJurisdiction,
  refreshClockStatuses,
  regulatoryDueAt,
  runningClocks,
  satisfyClock,
  statusLetterEffect,
} from "@/core/regulatory";

const DAY = 86_400_000;
// Sunday, 3 p.m. UTC.
const T0 = new Date("2026-11-29T15:00:00.000Z");
const at = (days: number) => new Date(T0.getTime() + days * DAY).toISOString();
const clockOf = (state: ReturnType<typeof initComplianceState>, key: string) => state.clocks.find((c) => c.key === key);

describe("deadlines run to the end of the due day (UTC)", () => {
  it("a 15-day clock from a 3 p.m. notice is due at 23:59:59.999 on day 15, not at 3 p.m.", () => {
    const ack = makeClock("ack_15d", T0.toISOString(), profileForState("TX"));
    expect(ack.dueAt).toBe("2026-12-14T23:59:59.999Z");
    // A letter sent at 9 p.m. on the due day is on time; one sent after midnight is late.
    const lateEvening = [structuredClone(ack)];
    expect(satisfyClock(lateEvening, "ack_15d", "2026-12-14T21:00:00.000Z")?.status).toBe("met");
    const nextDay = [structuredClone(ack)];
    expect(satisfyClock(nextDay, "ack_15d", "2026-12-15T00:00:00.000Z")?.status).toBe("breached");
  });

  it("regulatoryDueAt keeps the day arithmetic of addRegulatoryDays and only moves the time to end of day", () => {
    expect(addRegulatoryDays(T0, 21, "calendar").toISOString()).toBe("2026-12-20T15:00:00.000Z");
    expect(regulatoryDueAt(T0, 21, "calendar").toISOString()).toBe("2026-12-20T23:59:59.999Z");
    // Business days skip the weekend: Sunday + 1 business day = Monday.
    expect(regulatoryDueAt(T0, 1, "business").toISOString()).toBe("2026-11-30T23:59:59.999Z");
  });

  it("refreshClockStatuses does not breach a clock during its due day", () => {
    const clocks = [makeClock("ack_15d", T0.toISOString(), profileForState("TX"))];
    expect(refreshClockStatuses(clocks, new Date("2026-12-14T23:00:00.000Z"))).toEqual([]);
    expect(refreshClockStatuses(clocks, new Date("2026-12-15T00:00:00.000Z"))).toEqual(["ack_15d"]);
  });
});

describe("per-clock day counting", () => {
  it("Delaware counts the acknowledgment in business days but the decision and status windows in calendar days", () => {
    const de = profileForState("DE");
    expect([clockCounting(de, "ack_15d"), clockCounting(de, "decision_21d"), clockCounting(de, "status_45d")]).toEqual(["business", "calendar", "calendar"]);
    const ack = makeClock("ack_15d", T0.toISOString(), de);
    const decision = makeClock("decision_21d", T0.toISOString(), de);
    const status = makeClock("status_45d", T0.toISOString(), de, 1);
    expect(ack.label).toContain("(15 business days)");
    expect(decision.label).toContain("(21 days)");
    expect(status.label).toContain("(45 days)");
    expect(ack.dueAt).toBe(regulatoryDueAt(T0, 15, "business").toISOString());
    expect(decision.dueAt).toBe(regulatoryDueAt(T0, 21, "calendar").toISOString());
    expect(status.dueAt).toBe(regulatoryDueAt(T0, 45, "calendar").toISOString());
    expect(describeDayCounting(de)).toBe("Business days (ack, reply); calendar days (decision, status)");
  });

  it("Kentucky counts every clock in business days", () => {
    const ky = profileForState("KY");
    expect(makeClock("decision_21d", T0.toISOString(), ky).label).toContain("(21 business days)");
    expect(makeClock("status_45d", T0.toISOString(), ky, 2).label).toContain("(90 business days)");
    expect(makeClock("decision_21d", T0.toISOString(), ky).dueAt).toBe(regulatoryDueAt(T0, 21, "business").toISOString());
    expect(describeDayCounting(ky)).toBe("Business days");
  });

  it("the model profile counts calendar days everywhere, and the per-clock fields default to dayCounting", () => {
    const model = profileForState("TX");
    expect(model.decisionCounting).toBeUndefined();
    expect(clockCounting(model, "decision_21d")).toBe("calendar");
    expect(describeDayCounting(model)).toBe("Calendar days");
    for (const p of REGULATORY_PROFILES) expect(["calendar", "business"]).toContain(clockCounting(p, "status_45d"));
  });
});

describe("closeClock", () => {
  it("records a status cycle that is already past due as breached instead of not_applicable", () => {
    const state = initComplianceState({ notificationAt: T0.toISOString(), jurisdiction: "TX" });
    const changed = closeClock(state, "status_45d", at(60));
    expect(changed.map((c) => c.status)).toEqual(["breached"]);
    expect(clockOf(state, "status_45d")?.status).toBe("breached");
  });

  it("marks a cycle that is not yet due as not_applicable", () => {
    const state = initComplianceState({ notificationAt: T0.toISOString(), jurisdiction: "TX" });
    closeClock(state, "status_45d", new Date(at(20)));
    expect(clockOf(state, "status_45d")?.status).toBe("not_applicable");
  });
});

describe("§7B extension of the decision clock", () => {
  it("extends an open decision clock before it is due; the 21-day date then neither breaches it nor makes a late decision late", () => {
    const state = initComplianceState({ notificationAt: T0.toISOString(), jurisdiction: "TX" });
    markProofOfLoss(state, T0.toISOString());
    expect(extendDecisionClock(state.clocks, at(2))?.extendedAt).toBe(at(2));
    // Only the first timely notice counts.
    expect(extendDecisionClock(state.clocks, at(5))).toBeUndefined();
    expect(clockOf(state, "decision_21d")?.extendedAt).toBe(at(2));

    expect(refreshClockStatuses(state.clocks, new Date(at(30)))).not.toContain("decision_21d");
    expect(clockOf(state, "decision_21d")?.status).toBe("open");
    expect(satisfyClock(state.clocks, "decision_21d", at(30))?.status).toBe("met");
  });

  it("does not extend a clock that is already due, breached or satisfied", () => {
    const state = initComplianceState({ notificationAt: T0.toISOString(), jurisdiction: "TX" });
    markProofOfLoss(state, T0.toISOString());
    expect(extendDecisionClock(state.clocks, at(22))).toBeUndefined();
    refreshClockStatuses(state.clocks, new Date(at(22)));
    expect(clockOf(state, "decision_21d")?.status).toBe("breached");
    expect(extendDecisionClock(state.clocks, at(22))).toBeUndefined();
  });

  it("keeps the extension when the jurisdiction is rebased", () => {
    const state = initComplianceState({ notificationAt: T0.toISOString() });
    markProofOfLoss(state, T0.toISOString());
    extendDecisionClock(state.clocks, at(1));
    rebaseJurisdiction(state, "KY");
    expect(clockOf(state, "decision_21d")).toMatchObject({ extendedAt: at(1), label: expect.stringContaining("business days") });
  });

  it("an early more-time notice does not stand in for the 45-day letter when that cycle falls due after the decision deadline", () => {
    const early = initComplianceState({ notificationAt: T0.toISOString(), jurisdiction: "TX" });
    markProofOfLoss(early, T0.toISOString());
    expect(statusLetterEffect(early.clocks, at(18))).toMatchObject({ extendsDecision: true, satisfiesStatusCycle: false });

    // Proofs of loss on day 24: the decision (day 45) and the first 45-day letter fall due together → one letter serves both.
    const together = initComplianceState({ notificationAt: T0.toISOString(), jurisdiction: "TX" });
    markProofOfLoss(together, at(24));
    expect(statusLetterEffect(together.clocks, at(43))).toMatchObject({ extendsDecision: true, satisfiesStatusCycle: true });

    // No decision clock: an ordinary status letter.
    const plain = initComplianceState({ notificationAt: T0.toISOString(), jurisdiction: "TX" });
    expect(statusLetterEffect(plain.clocks, at(43))).toMatchObject({ extendsDecision: false, satisfiesStatusCycle: true });
  });
});

describe("a missed §7B status letter voids the extension (extensionLapse / extensionHolds / runningClocks)", () => {
  /** Notified and proofs of loss on day 0 (decision due day 21), more-time notice on day 2; status cycle 1 due day 45. */
  function extended() {
    const state = initComplianceState({ notificationAt: T0.toISOString(), jurisdiction: "TX" });
    markProofOfLoss(state, T0.toISOString());
    extendDecisionClock(state.clocks, at(2));
    satisfyClock(state.clocks, "ack_15d", at(1));
    return { state, decision: clockOf(state, "decision_21d")! };
  }

  it("holds while every status letter due so far went out on time, and lapses once one is missed", () => {
    const { state, decision } = extended();
    expect(extensionHolds(state.clocks, decision, new Date(at(44)))).toBe(true);
    expect(runningClocks(state.clocks, new Date(at(44))).map((c) => c.key)).toEqual(["status_45d"]);

    // Day 47: the cycle-1 letter (due day 45) was never sent.
    const lapse = extensionLapse(state.clocks, decision, new Date(at(47)));
    expect(lapse.map((c) => c.cycle)).toEqual([1]);
    expect(missedStatusCycles(state.clocks, new Date(at(47)))).toEqual(lapse);
    expect(extensionHolds(state.clocks, decision, new Date(at(47)))).toBe(false);
    // The decision clock runs again from its own 21-day date, ahead of the missed letter.
    expect(runningClocks(state.clocks, new Date(at(47))).map((c) => c.key)).toEqual(["decision_21d", "status_45d"]);
    // The stored status is unchanged: the lapse is judged, not recorded.
    expect(decision.status).toBe("open");
  });

  it("a letter sent late also voids it; one sent on time keeps it to the next cycle", () => {
    const late = extended();
    rearmStatusClock(late.state, at(46));
    expect(extensionLapse(late.state.clocks, late.decision, new Date(at(50))).map((c) => c.cycle)).toEqual([1]);

    const onTime = extended();
    rearmStatusClock(onTime.state, at(44));
    expect(extensionHolds(onTime.state.clocks, onTime.decision, new Date(at(89)))).toBe(true);
    expect(extensionLapse(onTime.state.clocks, onTime.decision, new Date(at(91))).map((c) => c.cycle)).toEqual([2]);
  });

  it("a decided clock is judged at its decision, not later", () => {
    const decidedInTime = extended();
    satisfyClock(decidedInTime.state.clocks, "decision_21d", at(40));
    expect(extensionLapse(decidedInTime.state.clocks, decidedInTime.decision, new Date(at(60)))).toEqual([]);

    const decidedAfterMiss = extended();
    satisfyClock(decidedAfterMiss.state.clocks, "decision_21d", at(50));
    expect(decidedAfterMiss.decision.status).toBe("met");
    expect(extensionLapse(decidedAfterMiss.state.clocks, decidedAfterMiss.decision, new Date(at(50))).map((c) => c.cycle)).toEqual([1]);
  });

  it("an unextended clock has no extension to lapse", () => {
    const state = initComplianceState({ notificationAt: T0.toISOString(), jurisdiction: "TX" });
    markProofOfLoss(state, T0.toISOString());
    const decision = clockOf(state, "decision_21d")!;
    expect(extensionLapse(state.clocks, decision, new Date(at(60)))).toEqual([]);
    expect(extensionHolds(state.clocks, decision, new Date(at(60)))).toBe(false);
    expect(runningClocks(state.clocks, new Date(at(30))).map((c) => c.key)).toEqual(["ack_15d", "decision_21d", "status_45d"]);
  });
});
