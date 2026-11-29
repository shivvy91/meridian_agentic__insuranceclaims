/**
 * Proving Run actions — the persisted, audited side of the replay (WP4). The pure computation lives in
 * src/insights/proving-run.ts.
 *
 * PHASE 0 STUB: signatures are final; WP4 replaces the bodies. `listProvingRuns` and `citeProvingRun` already
 * answer (no runs, nothing to cite) because existing pages and `resolveAmendment` reach them on every call.
 *
 * Must not import @/core/runtime.
 */
import type { CharterAmendment, ProvingRun, ProvingScenario, RoutingThresholdKey } from "@/core/types";
import type { InsightDeps } from "./deps";

/** Read-only replay; persists the result (`proving_runs`, id PRV-<nnn>) and audits one event with counts. */
export async function runProvingRun(deps: InsightDeps, scenario: ProvingScenario, requestedBy: string): Promise<ProvingRun> {
  throw new Error("not implemented: WP4");
}

export async function listProvingRuns(deps: InsightDeps): Promise<ProvingRun[]> {
  return [];
}

/** Files a tighten-only threshold change as a proposed amendment (source "impact_study", id AMD-WIF.<KEY>-<nnn>). */
export async function proposeThresholdAmendment(
  deps: InsightDeps,
  input: { key: RoutingThresholdKey; to: number; proposedBy: string; provingRunId?: string },
): Promise<CharterAmendment> {
  throw new Error("not implemented: WP4");
}

/** Appends charter.amendment.proving_cited when a run exists for this amendment at the active version; otherwise does nothing. */
export async function citeProvingRun(deps: InsightDeps, amendmentId: string, reviewer: string): Promise<void> {
  // Phase 0: no proving runs exist yet, so there is never one to cite.
}
