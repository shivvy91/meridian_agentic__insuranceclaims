import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ClockList } from "@/components/claim/ClockList";
import { clockTone, sortByUrgency, urgencyTone } from "@/components/claim/claim-view";
import type { ClaimRecord, SlaClock } from "@/core/types";
import { nextDeadline } from "@/lib/claims-view";
import { makeClaimFixture } from "./fixtures";

// The fixture's §7A decision clock is due Dec 20, 2026 and its §7B status letter Jan 13, 2027; "now" is 12 days past the decision date.
const NOW = new Date("2027-01-01T12:00:00.000Z");
const NOTICE_AT = "2026-12-18T12:00:00.000Z";

function withDecision(patch: Partial<SlaClock>, id = "CLM-2026-000001"): ClaimRecord {
  const claim = makeClaimFixture({ id });
  claim.compliance.clocks = claim.compliance.clocks.map((c) => (c.key === "decision_21d" ? { ...c, ...patch } : c));
  return claim;
}

const decisionClock = (claim: ClaimRecord) => claim.compliance.clocks.find((c) => c.key === "decision_21d")!;
const render = (claim: ClaimRecord) => renderToStaticMarkup(createElement(ClockList, { clocks: claim.compliance.clocks, now: NOW }));

describe("decision clock extended by a §7B more-time notice", () => {
  it("is not overdue: the next deadline is the status letter, in an info tone", () => {
    const extended = withDecision({ extendedAt: NOTICE_AT });
    expect(clockTone(decisionClock(extended), NOW)).toBe("info");
    expect(nextDeadline(extended)?.key).toBe("status_45d");
    expect(urgencyTone(nextDeadline(extended)?.dueAt, NOW)).toBe("info");

    // Without the notice the same clock is 12 days overdue.
    const unextended = withDecision({});
    expect(clockTone(decisionClock(unextended), NOW)).toBe("danger");
    expect(urgencyTone(nextDeadline(unextended)?.dueAt, NOW)).toBe("danger");
  });

  it("shows the extension and its date in the clock list instead of an overdue countdown", () => {
    const html = render(withDecision({ extendedAt: NOTICE_AT }));
    expect(html).toContain("Extended by §7B notice on Dec 18, 2026 · 45-day status letters govern");
    expect(html).not.toContain("Overdue");
    expect(html).toContain("cl-item cl-info");
    expect(render(withDecision({}))).toContain("Overdue by 12 days");
  });

  it("a decision made after the 21-day date under the extension reads as met within the extension", () => {
    const html = render(withDecision({ extendedAt: NOTICE_AT, status: "met", satisfiedAt: "2027-01-05T12:00:00.000Z" }));
    expect(html).toContain("Met · extended by §7B notice on Dec 18, 2026");
    expect(html).not.toContain("Met on time");
  });

  it("ranks an extended claim by its status-letter clock, after a claim whose unextended decision clock is due sooner", () => {
    const extended = withDecision({ extendedAt: NOTICE_AT }, "CLM-2026-000001");
    const dueSooner = withDecision({ dueAt: "2027-01-05T12:00:00.000Z" }, "CLM-2026-000002");
    expect(sortByUrgency([extended, dueSooner]).map((c) => c.id)).toEqual(["CLM-2026-000002", "CLM-2026-000001"]);
  });
});
