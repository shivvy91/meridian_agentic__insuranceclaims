/**
 * The Proving Cohort's inputs: FNOL builders only.
 *
 * A cohort wave submits the five demo scenarios and the development-split cases of the FNOL golden set (with the
 * earlier claim a duplicate case needs). Only the `build` functions are used: no label, tag-derived expectation or
 * threshold is read, so the cohort cannot become a tuning target (AGENTS invariant 10). Holdout cases, including
 * the "post-fix-blind" challenge, are excluded here and by a test in tests/insights/cohort.test.ts.
 *
 * Import discipline: the dataset is imported directly. evals/lib/runner must not be imported from src/insights
 * (it imports the runtime, which imports this package), so the policy-book day is re-derived here.
 */
import type { FnolSubmission, Policy } from "@/core/types";
import { buildSamplePolicies } from "@/data/policies";
import { DEMO_SCENARIOS } from "@/data/scenarios";
import { FNOL_GOLDEN } from "../../../evals/datasets/fnol-golden";
import type { EvalCase } from "../../../evals/lib/types";

const DAY_MS = 86_400_000;
/** A fixed day used only to count a case's prior submissions and to measure how far the policy book is shifted. */
const REFERENCE_NOON_MS = Date.UTC(2026, 0, 1, 12);

/** Tag carried by the holdout cases written after the engines were fixed; never a cohort input. */
export const BLIND_TAG = "post-fix-blind";

export type CohortBuilderSource = "demo" | "golden" | "golden_prior";

export interface CohortBuilder {
  /** Unique in the list; the tail of `submission.scenario` ("cohort:A:<id>"). */
  id: string;
  source: CohortBuilderSource;
  /** Demo scenario id or golden case id. */
  caseId: string;
  /** Builders that share a group arrive on the same day, in list order (a duplicate case follows its original). */
  group: string;
  /** The FNOL with every date relative to `base` (its arrival day). */
  build(base: Date): FnolSubmission;
}

/** Development split and not part of the blind challenge. The second test is redundant today and stays on purpose. */
export function isCohortEligible(c: Pick<EvalCase, "split" | "tags">): boolean {
  return c.split === "dev" && !c.tags.includes(BLIND_TAG);
}

/** The golden cases a cohort may use as inputs, in dataset order. */
export function cohortGoldenCases(dataset: readonly EvalCase[] = FNOL_GOLDEN): EvalCase[] {
  return dataset.filter(isCohortEligible);
}

/**
 * Every builder of one wave in canonical order: the five demo scenarios, then each eligible golden case preceded by
 * its prior submissions. The order is fixed (it does not depend on the seed) so `sample: N` always means the same
 * builders; the seed decides the order they arrive in.
 */
export function cohortBuilders(dataset: readonly EvalCase[] = FNOL_GOLDEN): CohortBuilder[] {
  const builders: CohortBuilder[] = DEMO_SCENARIOS.map((scenario) => ({
    id: scenario.id,
    source: "demo",
    caseId: scenario.id,
    group: `demo:${scenario.id}`,
    build: (base) => scenario.buildSubmission(base),
  }));
  for (const c of cohortGoldenCases(dataset)) {
    const group = `golden:${c.id}`;
    const priors = c.priorSubmissions?.(new Date(REFERENCE_NOON_MS)).length ?? 0;
    for (let i = 0; i < priors; i++) {
      builders.push({
        id: `${c.id}:prior${i + 1}`,
        source: "golden_prior",
        caseId: c.id,
        group,
        build: (base) => {
          const prior = c.priorSubmissions?.(base)[i];
          if (!prior) throw new Error(`Golden case ${c.id} has no prior submission ${i + 1}`);
          return prior;
        },
      });
    }
    builders.push({ id: c.id, source: "golden", caseId: c.id, group, build: (base) => c.build(base) });
  }
  return builders;
}

/**
 * The first `sample` builders of the canonical list (all of them when `sample` is undefined). A group is never
 * split: when the cut falls inside one, the rest of that group is included, so a duplicate case always arrives with
 * its original.
 */
export function sampleBuilders(builders: readonly CohortBuilder[], sample?: number): CohortBuilder[] {
  if (sample === undefined || sample >= builders.length) return [...builders];
  const head = builders.slice(0, Math.max(1, sample));
  const groups = new Set(head.map((b) => b.group));
  return builders.filter((b, i) => i < head.length || groups.has(b.group));
}

/* ───────────────────────────── Policy-book day ───────────────────────────── */

const dayNumber = (isoDay: string): number => Math.round(Date.parse(`${isoDay.slice(0, 10)}T00:00:00.000Z`) / DAY_MS);

/**
 * 12:00 UTC on the day the policy book was built.
 *
 * The sample policies carry dates relative to the day their module loaded, so the cohort's day 0 has to be that
 * day or loss dates fall outside the policy periods. It is recovered from the book itself (no clock is read): the
 * shift between the book's dates and a reference book built on a known day. Throws when `policies` is not the
 * sample book built relative to a single day.
 */
export function policyBookDay(policies: readonly Pick<Policy, "policyNumber" | "effectiveDate" | "expirationDate">[]): Date {
  const reference = buildSamplePolicies(new Date(REFERENCE_NOON_MS));
  const byNumber = new Map(policies.map((p) => [p.policyNumber, p]));
  const anchor = reference.find((p) => byNumber.has(p.policyNumber));
  const actual = anchor ? byNumber.get(anchor.policyNumber) : undefined;
  if (!anchor || !actual) throw new Error("Proving Cohort: the policy book has none of the sample policies, so its day cannot be derived");
  const shiftDays = dayNumber(actual.effectiveDate) - dayNumber(anchor.effectiveDate);
  const day = new Date(REFERENCE_NOON_MS + shiftDays * DAY_MS);
  const rebuilt = new Map(buildSamplePolicies(day).map((p) => [p.policyNumber, p]));
  const aligned =
    policies.length === rebuilt.size &&
    policies.every((p) => {
      const r = rebuilt.get(p.policyNumber);
      return r !== undefined && r.effectiveDate === p.effectiveDate && r.expirationDate === p.expirationDate;
    });
  if (!aligned) throw new Error("Proving Cohort: the policy book is not the sample book built relative to one day");
  return day;
}
