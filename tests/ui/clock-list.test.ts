import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ClockList } from "@/components/claim/ClockList";
import { clockTone, decidedAfterLapse, missedCyclesLabel, sortByUrgency, urgencyTone } from "@/components/claim/claim-view";
import type { ClaimRecord, SlaClock } from "@/core/types";
import { nextDeadline } from "@/lib/claims-view";
import { makeClaimFixture } from "./fixtures";

// The fixture's §7A decision clock is due Dec 20, 2026 and its §7B status letter Jan 13, 2027; "now" is 12 days past the decision date.
const NOW = new Date("2027-01-01T12:00:00.000Z");
// A week after the cycle-1 status letter was due: unsent, it voids the extension (as evaluateCompliance's DECISION_OVERDUE does).
const AFTER_MISSED_LETTER = new Date("2027-01-20T12:00:00.000Z");
const NOTICE_AT = "2026-12-18T12:00:00.000Z";

function withClocks(decision: Partial<SlaClock>, status: Partial<SlaClock> = {}, id = "CLM-2026-000001"): ClaimRecord {
  const claim = makeClaimFixture({ id });
  claim.compliance.clocks = claim.compliance.clocks.map((c) => (c.key === "decision_21d" ? { ...c, ...decision } : c.key === "status_45d" ? { ...c, ...status } : c));
  return claim;
}
const withDecision = (patch: Partial<SlaClock>, id = "CLM-2026-000001") => withClocks(patch, {}, id);

const decisionClock = (claim: ClaimRecord) => claim.compliance.clocks.find((c) => c.key === "decision_21d")!;
const statusClock = (claim: ClaimRecord) => claim.compliance.clocks.find((c) => c.key === "status_45d")!;
const tone = (claim: ClaimRecord, now: Date) => clockTone(decisionClock(claim), now, claim.compliance.clocks);
const render = (claim: ClaimRecord, now = NOW) => renderToStaticMarkup(createElement(ClockList, { clocks: claim.compliance.clocks, now }));
/** The rendered list item for one clock (its label is the fixture's "Decision" / "Status"). */
const row = (html: string, label: string) => html.split("<li ").find((li) => li.includes(`cl-label">${label}`)) ?? "";

describe("decision clock extended by a §7B more-time notice", () => {
  it("is not overdue: the next deadline is the status letter, in an info tone", () => {
    const extended = withDecision({ extendedAt: NOTICE_AT });
    expect(tone(extended, NOW)).toBe("info");
    expect(nextDeadline(extended, NOW)?.key).toBe("status_45d");
    expect(urgencyTone(nextDeadline(extended, NOW)?.dueAt, NOW)).toBe("info");

    // Without the notice the same clock is 12 days overdue.
    const unextended = withDecision({});
    expect(tone(unextended, NOW)).toBe("danger");
    expect(urgencyTone(nextDeadline(unextended, NOW)?.dueAt, NOW)).toBe("danger");
  });

  it("shows the extension and its date in the clock list instead of an overdue countdown", () => {
    const html = render(withDecision({ extendedAt: NOTICE_AT }));
    expect(html).toContain("Extended by §7B notice on Dec 18, 2026 · 45-day status letters govern");
    expect(html).not.toContain("Overdue");
    expect(html).toContain("cl-item cl-info");
    expect(render(withDecision({}))).toContain("Overdue by 12 days");
  });

  it("a decision made after the 21-day date under the extension reads as met within the extension", () => {
    const claim = withDecision({ extendedAt: NOTICE_AT, status: "met", satisfiedAt: "2027-01-05T12:00:00.000Z" });
    const html = render(claim);
    expect(html).toContain("Met · extended by §7B notice on Dec 18, 2026");
    expect(html).not.toContain("Met on time");
    expect(tone(claim, NOW)).toBe("success");
    expect(decidedAfterLapse(decisionClock(claim), claim.compliance.clocks)).toBe(false);
  });

  it("ranks an extended claim by its status-letter clock, after a claim whose unextended decision clock is due sooner", () => {
    const extended = withDecision({ extendedAt: NOTICE_AT }, "CLM-2026-000001");
    const dueSooner = withDecision({ dueAt: "2027-01-05T12:00:00.000Z" }, "CLM-2026-000002");
    expect(sortByUrgency([extended, dueSooner], NOW).map((c) => c.id)).toEqual(["CLM-2026-000002", "CLM-2026-000001"]);
  });
});

describe("decision clock whose §7B extension lapsed (a status letter was missed)", () => {
  it("is overdue again from its own due date, in a danger tone, and is the next deadline", () => {
    const lapsed = withDecision({ extendedAt: NOTICE_AT });
    expect(tone(lapsed, AFTER_MISSED_LETTER)).toBe("danger");
    expect(nextDeadline(lapsed, AFTER_MISSED_LETTER)?.key).toBe("decision_21d");
    expect(urgencyTone(nextDeadline(lapsed, AFTER_MISSED_LETTER)?.dueAt, AFTER_MISSED_LETTER)).toBe("danger");
    // The same clock on Jan 1, before the letter fell due, is still extended.
    expect(tone(lapsed, NOW)).toBe("info");
  });

  it("says the extension lapsed and which status letter was missed, with the overdue count from the 21-day date", () => {
    const html = render(withDecision({ extendedAt: NOTICE_AT }), AFTER_MISSED_LETTER);
    const decision = row(html, "Decision");
    expect(decision).toContain("cl-item cl-danger");
    expect(decision).toContain("Extension lapsed (status letter cycle 1 missed) · Overdue by 31 days");
    expect(html).not.toContain("45-day status letters govern");
    expect(row(html, "Status")).toContain("Overdue by 7 days");
  });

  it("a status letter sent after its due date also voids the extension; one sent on time keeps it", () => {
    const late = withClocks({ extendedAt: NOTICE_AT }, { status: "breached", satisfiedAt: "2027-01-15T12:00:00.000Z" });
    expect(tone(late, AFTER_MISSED_LETTER)).toBe("danger");
    expect(row(render(late, AFTER_MISSED_LETTER), "Decision")).toContain("Extension lapsed (status letter cycle 1 missed)");

    const onTime = withClocks({ extendedAt: NOTICE_AT }, { status: "met", satisfiedAt: "2027-01-10T12:00:00.000Z" });
    expect(tone(onTime, AFTER_MISSED_LETTER)).toBe("info");
    expect(nextDeadline(onTime, AFTER_MISSED_LETTER)).toBeUndefined();
    expect(row(render(onTime, AFTER_MISSED_LETTER), "Decision")).toContain("45-day status letters govern");
  });

  it("a decision made after the 21-day date once the extension had lapsed reads as late, not as met within the extension", () => {
    const claim = withClocks({ extendedAt: NOTICE_AT, status: "met", satisfiedAt: "2027-01-18T12:00:00.000Z" }, { status: "breached" });
    expect(decidedAfterLapse(decisionClock(claim), claim.compliance.clocks)).toBe(true);
    expect(tone(claim, AFTER_MISSED_LETTER)).toBe("danger");
    const decision = row(render(claim, AFTER_MISSED_LETTER), "Decision");
    expect(decision).toContain("cl-item cl-danger");
    expect(decision).toContain("Decided 29 days after the due date · extension lapsed (status letter cycle 1 missed)");
    expect(decision).not.toContain("Met");
    expect(statusClock(claim).satisfiedAt).toBeUndefined();
  });

  it("ranks a claim with a lapsed extension by its overdue decision clock, ahead of one whose deadline is later", () => {
    const lapsed = withDecision({ extendedAt: NOTICE_AT }, "CLM-2026-000001");
    const later = withClocks({ dueAt: "2027-01-10T12:00:00.000Z" }, {}, "CLM-2026-000002");
    expect(sortByUrgency([later, lapsed], AFTER_MISSED_LETTER).map((c) => c.id)).toEqual(["CLM-2026-000001", "CLM-2026-000002"]);
    // Judged on Jan 1 instead, the extension still holds and the other claim's decision date comes first.
    expect(sortByUrgency([lapsed, later], NOW).map((c) => c.id)).toEqual(["CLM-2026-000002", "CLM-2026-000001"]);
    // One "now" per claim (the display clock) is accepted too.
    expect(sortByUrgency([later, lapsed], () => AFTER_MISSED_LETTER).map((c) => c.id)).toEqual(["CLM-2026-000001", "CLM-2026-000002"]);
  });

  it("names every missed cycle", () => {
    const cycle = (n: number) => ({ ...statusClock(makeClaimFixture()), cycle: n });
    expect(missedCyclesLabel([cycle(1)])).toBe("cycle 1");
    expect(missedCyclesLabel([cycle(1), cycle(2)])).toBe("cycles 1 and 2");
    expect(missedCyclesLabel([cycle(1), cycle(2), cycle(3)])).toBe("cycles 1, 2 and 3");
  });
});
