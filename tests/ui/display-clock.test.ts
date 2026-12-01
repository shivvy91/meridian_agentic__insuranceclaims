/** Which clock a relative date is measured from (src/lib/display-clock.ts, ADR 0016 "Time"). */
import { describe, expect, it } from "vitest";
import { displayClock, nowForClaim, nowForEvent } from "@/lib/display-clock";

const wall = new Date("2026-12-01T12:00:00.000Z");
const endsAt = "2027-01-20T12:00:00.000Z";
const synthetic = { id: "CLM-1", submission: { scenario: "cohort:clean-auto" } } as never;
const real = { id: "CLM-2", submission: { scenario: undefined } } as never;

describe("display clock", () => {
  it("measures synthetic claims from the cohort's end and real claims from the wall clock", () => {
    const clock = displayClock(wall, { loaded: true, endsAt }, [synthetic, real]);
    expect(nowForClaim(clock, synthetic).toISOString()).toBe(endsAt);
    expect(nowForClaim(clock, real)).toBe(wall);
  });

  it("measures events of synthetic claims, and events dated after the wall clock, from the cohort's end", () => {
    const clock = displayClock(wall, { loaded: true, endsAt }, [synthetic, real]);
    expect(nowForEvent(clock, { claimId: "CLM-1", ts: "2026-12-02T00:00:00.000Z" }).toISOString()).toBe(endsAt);
    expect(nowForEvent(clock, { claimId: undefined, ts: "2027-01-19T00:00:00.000Z" }).toISOString()).toBe(endsAt);
    expect(nowForEvent(clock, { claimId: "CLM-2", ts: "2026-11-30T00:00:00.000Z" })).toBe(wall);
  });

  it("is the wall clock everywhere without a cohort, and once the wall clock has passed the cohort's end", () => {
    const none = displayClock(wall, { loaded: false }, [real]);
    expect(nowForClaim(none, real)).toBe(wall);
    expect(none.simulated.getTime()).toBe(wall.getTime());
    const later = new Date("2027-03-01T00:00:00.000Z");
    expect(nowForClaim(displayClock(later, { loaded: true, endsAt }, [synthetic]), synthetic).getTime()).toBe(later.getTime());
  });
});
