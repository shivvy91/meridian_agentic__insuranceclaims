/**
 * Correctness review of the Proving Cohort seeder: the marker it writes must be one its own reader accepts.
 *
 * `readCohortStatus` treats a marker that does not match its schema as absent (at most 100 notes). The seeder wrote
 * one note per seeding error with no bound, so a run in which a step failed systematically (every daily sweep and
 * most submissions, here) stored a marker the reader then rejected: the store held synthetic claims, the status read
 * `{ loaded: false }`, the synthetic banner was gone and so were the error notes. The worst seeding runs were the
 * ones that lost their label.
 */
import { describe, expect, it } from "vitest";
import { makeInsightDeps } from "../helpers";
import { DEFAULT_ROUTING } from "@/agents/assayer/charter";
import type { InsightDeps } from "@/insights/deps";
import { COHORT_ERROR_PREFIX, cohortErrorCount, cohortErrors, readCohortStatus, seedCohort } from "@/insights/cohort";
import { isSyntheticClaim } from "@/insights/format";

const SEEDING_TIMEOUT_MS = 180_000;

/** A sibling runtime in which only the first `working` submissions run; every other submission and every SLA sweep throws. */
function withSystematicFailures(deps: InsightDeps, working: number): InsightDeps {
  const spawn: InsightDeps["spawn"] = (now, patch) => {
    const sibling = deps.spawn(now, patch);
    let submissions = 0;
    return new Proxy(sibling, {
      get(target, prop, receiver) {
        if (prop === "submitClaim") {
          return async (...args: Parameters<typeof sibling.submitClaim>) => {
            submissions += 1;
            if (submissions > working) throw new Error("intake queue unavailable");
            return target.submitClaim(...args);
          };
        }
        if (prop === "slaSweep") {
          return async () => {
            throw new Error("sweep worker unavailable");
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  };
  return { ...deps, spawn };
}

describe("seedCohort: a run with many seeding errors", () => {
  it(
    "still leaves a marker its own reader accepts: loaded, with the errors on it",
    async () => {
      const parent = makeInsightDeps({ config: { routing: { ...DEFAULT_ROUTING } } });
      // Full plan (70 builders, 51 simulated days): 68 submissions and 41 sweeps fail, well over a hundred errors.
      const result = await seedCohort(withSystematicFailures(parent.deps, 2), { seed: 7, waves: 2 });

      // The store is half-seeded: two synthetic claims went through the pipeline.
      const synthetic = (await parent.meridian.listClaims()).filter(isSyntheticClaim);
      expect(synthetic).toHaveLength(2);
      expect(result.claims).toBe(2);
      expect(cohortErrors(result.status).length).toBeGreaterThan(0);

      // What every page reads afterwards. A half-seeded store must say it is a cohort and that seeding went wrong.
      const stored = await readCohortStatus(parent.deps.db);
      expect(stored.loaded).toBe(true);
      expect(stored).toEqual(result.status);
      const errors = cohortErrors(stored);
      expect(errors.some((e) => e.includes("intake queue unavailable"))).toBe(true);
      // The listed errors are bounded, and the ones left out are counted rather than dropped silently.
      expect((stored.notes ?? []).length).toBeLessThanOrEqual(100);
      expect(errors.at(-1)).toMatch(/^\d+ more seeding errors? (is|are) not listed \(109 in all\)/);
      // Callers report the true total, not the number of listed lines (41 here).
      expect(errors.length).toBeLessThan(109);
      expect(cohortErrorCount(stored)).toBe(109);
      for (const note of stored.notes ?? []) expect(note.length).toBeLessThanOrEqual(2_000);

      // The ledger event keeps the exact count.
      const seeded = (await parent.meridian.listAudit()).find((e) => e.action === "cohort.seeded");
      expect(seeded?.detail.errors).toBe(109);
    },
    SEEDING_TIMEOUT_MS,
  );

  it(
    "lists every error when there are only a few",
    async () => {
      const parent = makeInsightDeps({ config: { routing: { ...DEFAULT_ROUTING } } });
      const result = await seedCohort(withSystematicFailures(parent.deps, 1), { seed: 7, waves: 1, sample: 2 });
      const stored = await readCohortStatus(parent.deps.db);
      expect(stored).toEqual(result.status);
      const errors = cohortErrors(stored);
      // One-wave plan: 37 simulated days, 5 of them planned outage days, so 32 sweeps fail; plus the failed submissions.
      expect(errors.filter((e) => e.startsWith("SLA sweep on day")).length).toBe(32);
      expect(errors.some((e) => e.includes("more seeding error"))).toBe(false);
      expect((stored.notes ?? []).every((n) => !n.startsWith(COHORT_ERROR_PREFIX) || n.length > COHORT_ERROR_PREFIX.length)).toBe(true);
    },
    SEEDING_TIMEOUT_MS,
  );
});
