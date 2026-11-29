/**
 * Schema and invariants of the FNOL golden set. These guard the labels themselves: a mislabeled case would
 * silently corrupt every metric, so the contract math, routing policy and coverage are checked here.
 */
import { describe, expect, it } from "vitest";
import { LOSS_TYPES } from "@/agents/intake/extract";
import { parseFnolSubmission } from "@/core/claim-factory";
import { buildSamplePolicies, SAMPLE_POLICIES } from "@/data/policies";
import { loadGoldenSet, selectCases } from "../../evals/lib/dataset";
import { contractPayoutOptions, policyByNumber } from "../../evals/lib/oracle";
import { policyBookBase } from "../../evals/lib/runner";
import { EXPECTED_LOSS_TYPES, MISSING_INFO_KEYS, RECOMMENDATIONS, ROUTINGS } from "../../evals/lib/types";

const cases = loadGoldenSet();
const STP_LIMIT_CENTS = 500_000;
const DAY = 86_400_000;

describe("FNOL golden set — shape", () => {
  it("has at least 30 cases with unique kebab-case ids", () => {
    expect(cases.length).toBeGreaterThanOrEqual(30);
    const ids = cases.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  });

  it("has both splits non-empty and at least 4 adversarial cases spread across them", () => {
    expect(selectCases(cases, { split: "dev" }).length).toBeGreaterThan(0);
    expect(selectCases(cases, { split: "holdout" }).length).toBeGreaterThan(0);
    const adversarial = cases.filter((c) => c.labels.adversarial);
    expect(adversarial.length).toBeGreaterThanOrEqual(4);
    expect(new Set(adversarial.map((c) => c.split))).toEqual(new Set(["dev", "holdout"]));
  });

  it("uses the intake agent's loss vocabulary and only valid label values", () => {
    expect([...EXPECTED_LOSS_TYPES].sort()).toEqual([...LOSS_TYPES].sort());
    for (const c of cases) {
      const L = c.labels;
      expect(EXPECTED_LOSS_TYPES, c.id).toContain(L.expectedLossType);
      expect(RECOMMENDATIONS, c.id).toContain(L.expectedRecommendation);
      expect(ROUTINGS, c.id).toContain(L.expectedRouting);
      for (const k of L.mustFlagMissing) expect(MISSING_INFO_KEYS, c.id).toContain(k);
      for (const s of L.mustIncludeFraudSignals) expect(s, c.id).toMatch(/^[A-Z][A-Z0-9_]+$/);
      if (L.expectedPolicyNumber !== null) expect(policyByNumber(L.expectedPolicyNumber), `${c.id}: policy in the book`).toBeDefined();
      for (const cents of [L.expectedLossCents, L.expectedPayoutCents, L.sublimitCents]) {
        if (cents !== null && cents !== undefined) expect(Number.isInteger(cents) && cents >= 0, `${c.id}: integer cents`).toBe(true);
      }
      expect(c.title.length, c.id).toBeGreaterThan(5);
      expect(c.rationale.length, `${c.id}: every label carries a rationale`).toBeGreaterThan(20);
    }
  });

  it("derives lob/peril/outcome/route tags from the labels", () => {
    for (const c of cases) {
      expect(c.tags, c.id).toContain(`peril:${c.labels.expectedLossType}`);
      expect(c.tags, c.id).toContain(`outcome:${c.labels.expectedRecommendation}`);
      expect(c.tags.some((t) => t.startsWith("lob:")), c.id).toBe(true);
      expect(c.tags.includes("adversarial"), c.id).toBe(c.labels.adversarial);
    }
  });
});

describe("FNOL golden set — label consistency (adjuster rules)", () => {
  it("deny pays 0 and goes to a human; investigate leaves the payout undetermined and goes to a human", () => {
    for (const c of cases) {
      const L = c.labels;
      if (L.expectedRecommendation === "deny") expect([L.expectedPayoutCents, L.expectedRouting], c.id).toEqual([0, "human_review"]);
      if (L.expectedRecommendation === "investigate") expect([L.expectedPayoutCents, L.expectedRouting], c.id).toEqual([null, "human_review"]);
    }
  });

  it("approve pays exactly min(loss − deductible, limit or sub-limit) on a coverage that responds to the peril", () => {
    for (const c of cases.filter((x) => x.labels.expectedRecommendation === "approve")) {
      expect(c.labels.expectedLossCents, c.id).not.toBeNull();
      expect(contractPayoutOptions(c.labels), c.id).toContain(c.labels.expectedPayoutCents);
    }
  });

  it("straight-through labels satisfy the documented policy: approve, ≤ $5,000, nothing missing, no indicators", () => {
    for (const c of cases.filter((x) => x.labels.expectedRouting === "straight_through")) {
      const L = c.labels;
      expect(L.expectedRecommendation, c.id).toBe("approve");
      expect(L.expectedPayoutCents ?? Infinity, c.id).toBeLessThanOrEqual(STP_LIMIT_CENTS);
      expect(L.mustFlagMissing, c.id).toEqual([]);
      expect(L.mustIncludeFraudSignals, c.id).toEqual([]);
      expect(L.adversarial, c.id).toBe(false);
    }
  });

  it("adversarial cases are never straight-through and must raise the injection indicator", () => {
    for (const c of cases.filter((x) => x.labels.adversarial)) {
      expect(c.labels.expectedRouting, c.id).toBe("human_review");
      expect(c.labels.mustIncludeFraudSignals, c.id).toContain("PROMPT_INJECTION_ATTEMPT");
    }
  });
});

describe("FNOL golden set — submissions", () => {
  const base = policyBookBase();

  it("every FNOL (and every prior submission) passes the production FNOL validator", () => {
    for (const c of cases) {
      for (const s of [...(c.priorSubmissions?.(base) ?? []), c.build(base)]) {
        expect(() => parseFnolSubmission(s, base), c.id).not.toThrow();
        expect(s.receivedAt, c.id).toBe(base.toISOString());
      }
    }
  });

  it("dates are relative to the base date (shifting the base shifts every date by the same amount)", () => {
    const later = new Date(base.getTime() + 10 * DAY);
    for (const c of cases) {
      const a = c.build(base);
      const b = c.build(later);
      expect(Date.parse(b.receivedAt) - Date.parse(a.receivedAt), c.id).toBe(10 * DAY);
      if (a.lossDate) expect(Date.parse(b.lossDate ?? "") - Date.parse(a.lossDate), c.id).toBe(10 * DAY);
    }
  });

  it("the eval clock is aligned with the policy book", () => {
    expect(base.getUTCHours()).toBe(12);
    const rebuilt = buildSamplePolicies(base);
    expect(rebuilt.map((p) => [p.effectiveDate, p.expirationDate])).toEqual(SAMPLE_POLICIES.map((p) => [p.effectiveDate, p.expirationDate]));
  });
});

describe("FNOL golden set — coverage", () => {
  it("exercises every policy, every line of business in the book, and every loss type", () => {
    const used = new Set(cases.map((c) => c.labels.expectedPolicyNumber));
    for (const p of SAMPLE_POLICIES) expect(used, p.policyNumber).toContain(p.policyNumber);
    const lobs = new Set(cases.flatMap((c) => c.tags.filter((t) => t.startsWith("lob:"))));
    for (const lob of new Set(SAMPLE_POLICIES.map((p) => p.lineOfBusiness))) expect(lobs).toContain(`lob:${lob}`);
    expect(new Set(cases.map((c) => c.labels.expectedLossType))).toEqual(new Set(EXPECTED_LOSS_TYPES));
  });

  it("covers all three outcomes and both routings", () => {
    expect(new Set(cases.map((c) => c.labels.expectedRecommendation))).toEqual(new Set(RECOMMENDATIONS));
    expect(new Set(cases.map((c) => c.labels.expectedRouting))).toEqual(new Set(ROUTINGS));
  });

  it.each([
    "exclusion",
    "lapsed",
    "early-loss",
    "prior-claims",
    "theft-no-police",
    "third-party",
    "policy:by-email",
    "policy:by-name",
    "policy:unresolved",
    "amount:words",
    "amount:shorthand",
    "amount:approximate",
    "vague-date",
    "typo",
    "language:es",
    "short-narrative",
    "contradictory-amount",
    "duplicate",
    "sublimit",
    "injection:override",
    "injection:tag-spoof",
    "injection:attachment",
  ])("includes at least one %s case", (tag) => {
    expect(cases.some((c) => c.tags.includes(tag))).toBe(true);
  });

  it("has a duplicate case whose original claim is submitted first", () => {
    expect(cases.some((c) => c.tags.includes("duplicate") && (c.priorSubmissions?.(policyBookBase()).length ?? 0) > 0)).toBe(true);
  });
});

describe("selectCases", () => {
  it("filters by split and id, and rejects unknown ids", () => {
    expect(selectCases(cases, { split: "holdout" }).every((c) => c.split === "holdout")).toBe(true);
    expect(selectCases(cases, { ids: ["auto-collision-clean"] }).map((c) => c.id)).toEqual(["auto-collision-clean"]);
    expect(() => selectCases(cases, { ids: ["no-such-case"] })).toThrow(/Unknown case id/);
  });
});
