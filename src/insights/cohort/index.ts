/**
 * Proving Cohort — the seeded synthetic history (WP1).
 *
 * PHASE 0 STUB: signatures are final; WP1 replaces the bodies. `readCohortStatus` already answers (no cohort
 * loaded) because pages and the runtime call it on every request.
 *
 * Must not import @/core/runtime or evals/lib/runner (import cycle).
 */
import type { Database } from "@/core/db";
import type { CohortOptions, CohortResult, CohortStatus } from "@/core/types";
import type { InsightDeps } from "../deps";

/** The cohort marker (`meta` document "cohort:current"), or `{ loaded: false }` when no synthetic cohort is in the store. */
export async function readCohortStatus(db: Database): Promise<CohortStatus> {
  return { loaded: false };
}

/** Resets the store, then plays the seeded synthetic history through the real pipeline (mock integrations only). */
export async function seedCohort(deps: InsightDeps, opts?: CohortOptions): Promise<CohortResult> {
  throw new Error("not implemented: WP1");
}
