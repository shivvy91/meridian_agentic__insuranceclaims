/**
 * Charter overlays for the UI: one claim's run drawn on the Process Charter (node statuses, deviations, traversed edges),
 * and the conformance heatmap aggregated over many claims.
 *
 * Not step logic: `asOf` defaults to the wall clock so a claim file viewed later shows clocks that have since lapsed.
 */
import type { ClaimRecord, ConformanceDeviation, ExecutionMode, ProcessCharter, StepId, StepStatus } from "@/core/types";
import { checkConformance, stepState } from "./conformance";
import { MINUTE_MS, round2 } from "./format";
import { charterStepOrder } from "./charter";

export interface CharterOverlay {
  nodes: { id: StepId; status: StepStatus | "not_reached"; deviations: ConformanceDeviation[]; mode?: ExecutionMode }[];
  edges: { from: StepId; to: StepId; traversed: boolean; condition?: string }[];
}

/** First charter step the run has not finished (completed/skipped); undefined once every step is done. */
export function runPosition(claim: ClaimRecord, charter: ProcessCharter): StepId | undefined {
  return charterStepOrder(charter).find((step) => {
    const status = stepState(claim, step)?.status;
    return status !== "completed" && status !== "skipped";
  });
}

/** Steps the token actually visited, in order of first entry (skipped steps are not visited). */
function visitedPath(claim: ClaimRecord): StepId[] {
  const path: StepId[] = [];
  for (const entry of claim.run.trace) {
    if (entry.status === "skipped" || path.includes(entry.step)) continue;
    path.push(entry.step);
  }
  const running = claim.run.steps.find((s) => s.status === "running");
  if (running && !path.includes(running.id)) path.push(running.id);
  return path;
}

/** Deviations as of `asOf`, checked up to the run's current position (so steps not yet due are not "missing"). */
export function claimDeviations(claim: ClaimRecord, charter: ProcessCharter, asOf: Date = new Date()): ConformanceDeviation[] {
  const position = runPosition(claim, charter);
  return checkConformance(claim, charter, asOf, position);
}

export function buildCharterOverlay(claim: ClaimRecord, charter: ProcessCharter, asOf: Date = new Date()): CharterOverlay {
  const deviations = claimDeviations(claim, charter, asOf);
  const path = visitedPath(claim);
  const hops = new Set(path.slice(1).map((to, i) => `${path[i]}→${to}`));
  return {
    nodes: charter.nodes.map((node) => {
      const state = stepState(claim, node.id);
      const status: StepStatus | "not_reached" = !state || (state.status === "pending" && state.attempts === 0) ? "not_reached" : state.status;
      return {
        id: node.id,
        status,
        deviations: deviations.filter((d) => d.step === node.id),
        ...(state?.mode ? { mode: state.mode } : {}),
      };
    }),
    edges: charter.edges.map((e) => ({
      from: e.from,
      to: e.to,
      traversed: hops.has(`${e.from}→${e.to}`),
      ...(e.condition ? { condition: e.condition } : {}),
    })),
  };
}

/**
 * Conformance heatmap rows, one per charter step: deviations pinned to the step across all claims, executions
 * (handler attempts), and the mean duration of completed executions in minutes (null when none are timed).
 */
export function aggregateConformance(
  claims: ClaimRecord[],
  charter: ProcessCharter,
  asOf: Date = new Date(),
): { step: StepId; deviations: number; avgDurationMins: number | null; executions: number }[] {
  const perClaim = claims.map((claim) => ({ claim, deviations: claimDeviations(claim, charter, asOf) }));
  return charterStepOrder(charter).map((step) => {
    let deviations = 0;
    let executions = 0;
    let totalMins = 0;
    let timed = 0;
    for (const { claim, deviations: devs } of perClaim) {
      deviations += devs.filter((d) => d.step === step).length;
      const state = stepState(claim, step);
      if (!state) continue;
      executions += state.attempts;
      if (state.status === "completed" && state.startedAt && state.endedAt) {
        totalMins += Math.max(0, new Date(state.endedAt).getTime() - new Date(state.startedAt).getTime()) / MINUTE_MS;
        timed += 1;
      }
    }
    return { step, deviations, avgDurationMins: timed > 0 ? round2(totalMins / timed) : null, executions };
  });
}
