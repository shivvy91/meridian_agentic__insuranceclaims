/**
 * src/insights/format.ts — the shared small-sample presentation rules: counts first, a percentage only at
 * n >= MIN_RATE_N; the "as of" moment for forward-dated cohort history; the synthetic-claim marker.
 */
import { describe, expect, it } from "vitest";
import type { ClaimRecord, CohortStatus } from "@/core/types";
import { COHORT_SCENARIO_PREFIX, MIN_RATE_N, MIN_SUPPORT, formatShare, insightsAsOf, isSyntheticClaim } from "@/insights/format";

describe("thresholds", () => {
  it("pins the small-sample floors the insight pages and docs quote", () => {
    expect(MIN_RATE_N).toBe(30);
    expect(MIN_SUPPORT).toBe(5);
  });
});

describe("formatShare", () => {
  it("prints counts only below MIN_RATE_N", () => {
    expect(formatShare({ hits: 4, n: 12 })).toBe("4 of 12");
    expect(formatShare({ hits: 0, n: 1 })).toBe("0 of 1");
    expect(formatShare({ hits: 29, n: 29 })).toBe("29 of 29");
  });

  it("adds a whole-number percentage from exactly MIN_RATE_N", () => {
    expect(formatShare({ hits: 4, n: 35 })).toBe("4 of 35 (11%)");
    expect(formatShare({ hits: 15, n: 30 })).toBe("15 of 30 (50%)");
    expect(formatShare({ hits: 0, n: 30 })).toBe("0 of 30 (0%)");
    expect(formatShare({ hits: 70, n: 70 })).toBe("70 of 70 (100%)");
  });

  it("never prints a percentage for a small sample, whatever the ratio", () => {
    for (let n = 0; n < MIN_RATE_N; n++) {
      for (const hits of [0, Math.floor(n / 2), n]) expect(formatShare({ hits, n })).not.toContain("%");
    }
  });

  it("rounds the percentage to the nearest whole number", () => {
    expect(formatShare({ hits: 1, n: 30 })).toBe("1 of 30 (3%)"); // 3.33
    expect(formatShare({ hits: 1, n: 40 })).toBe("1 of 40 (3%)"); // 2.5 rounds up
    expect(formatShare({ hits: 199, n: 200 })).toBe("199 of 200 (100%)"); // 99.5 rounds up
    expect(formatShare({ hits: 2, n: 3000 })).toBe("2 of 3000 (0%)");
  });

  it("handles an empty population without dividing by zero", () => {
    expect(formatShare({ hits: 0, n: 0 })).toBe("0 of 0");
  });

  it("clamps malformed counts instead of printing NaN, negatives or more hits than cases", () => {
    expect(formatShare({ hits: 40, n: 35 })).toBe("35 of 35 (100%)");
    expect(formatShare({ hits: -3, n: 10 })).toBe("0 of 10");
    expect(formatShare({ hits: Number.NaN, n: Number.NaN })).toBe("0 of 0");
    expect(formatShare({ hits: 5, n: Number.POSITIVE_INFINITY })).toBe("0 of 0");
    expect(formatShare({ hits: 2.9, n: 31.7 })).toBe("2 of 31 (6%)");
  });
});

describe("insightsAsOf", () => {
  const now = new Date("2026-11-29T12:00:00.000Z");

  it("is the runtime clock when no cohort is loaded", () => {
    expect(insightsAsOf(now, { loaded: false }).toISOString()).toBe(now.toISOString());
  });

  it("is the end of the cohort's simulated clock when that is later than now", () => {
    const cohort: CohortStatus = { loaded: true, dayZero: "2026-11-29T12:00:00.000Z", endsAt: "2027-01-18T12:00:00.000Z" };
    expect(insightsAsOf(now, cohort).toISOString()).toBe("2027-01-18T12:00:00.000Z");
  });

  it("is the runtime clock when the cohort ended in the past", () => {
    const cohort: CohortStatus = { loaded: true, endsAt: "2026-10-01T00:00:00.000Z" };
    expect(insightsAsOf(now, cohort).toISOString()).toBe(now.toISOString());
  });

  it("ignores a missing or unreadable endsAt", () => {
    expect(insightsAsOf(now, { loaded: true }).toISOString()).toBe(now.toISOString());
    expect(insightsAsOf(now, { loaded: true, endsAt: "not a date" }).toISOString()).toBe(now.toISOString());
    expect(insightsAsOf(now, { loaded: true, endsAt: "" }).toISOString()).toBe(now.toISOString());
  });

  it("returns a new Date, so a caller cannot move the runtime clock by mutating the result", () => {
    const asOf = insightsAsOf(now, { loaded: false });
    expect(asOf).not.toBe(now);
    asOf.setUTCFullYear(2000);
    expect(now.toISOString()).toBe("2026-11-29T12:00:00.000Z");
  });
});

describe("isSyntheticClaim", () => {
  const claim = (scenario?: string): Pick<ClaimRecord, "submission"> => ({
    submission: { channel: "web", receivedAt: "2026-11-29T12:00:00.000Z", narrative: "n", ...(scenario === undefined ? {} : { scenario }) },
  });

  it("is true only for a scenario tag that starts with the cohort prefix", () => {
    expect(COHORT_SCENARIO_PREFIX).toBe("cohort:");
    expect(isSyntheticClaim(claim("cohort:golden-014:A"))).toBe(true);
    expect(isSyntheticClaim(claim("cohort:"))).toBe(true);
  });

  it("is false for demo scenarios, untagged claims and look-alike tags", () => {
    expect(isSyntheticClaim(claim("clean-auto"))).toBe(false);
    expect(isSyntheticClaim(claim())).toBe(false);
    expect(isSyntheticClaim(claim(""))).toBe(false);
    expect(isSyntheticClaim(claim("my-cohort:1"))).toBe(false);
    expect(isSyntheticClaim(claim("Cohort:1"))).toBe(false);
  });
});
