/**
 * Version Cohorts — the claims graded under one charter version set beside the claims graded under another (WP5).
 *
 * A claim belongs to the charter version on its latest PRE-DECISION grade: the version whose routing rules decided
 * whether it went straight through. That can differ from `run.charterVersion` (the version in force when the run
 * started), for example when an amendment is accepted between intake and grading. A claim with no pre-decision
 * grade is in no cohort.
 *
 * Per cohort, every figure is a count or a duration that was observed:
 *   - straight-through  = claims the straight-through policy decided, of the graded claims;
 *   - agreement         = final human decisions that agreed with the agents' recommendation, of the claims with a
 *                         Calibration Log entry (the latest entry per claim);
 *   - gate dwell        = `suspend` to the next `complete` on human_review in the Trace Register (queue plus
 *                         handling; a wait that has not ended is not timed), nearest-rank median and 90th percentile;
 *   - deviations/claim  = mean number of deviations on each claim's latest grade (the final grade once the claim has
 *                         closed, the pre-decision grade until then);
 *   - most common path  = claims on the cohort's most frequent path variant, of the cohort's claims in the register
 *                         (open claims included; their paths end in "(open)").
 *
 * The verdict is "insufficient_data" unless BOTH cohorts hold at least MIN_COHORT graded claims. In that case the
 * shares stay counts, no distance is computed, and the caller prints no percentage. With enough claims the verdict
 * is "compared" and `variantDistance` is the total variation distance between the two path-variant mixes
 * (0 = identical mix, 1 = no path in common). "compared" means the two cohorts are large enough to print rates for;
 * it is not a finding that the charter change caused a difference.
 *
 * Prediction: when the changelog of the `to` charter names an accepted amendment for that version and a proving
 * run for that amendment is on file, the run's flips are returned beside the observed figures as
 * `predicted.flipped` = flipped claims of the claims that were straight-through when the run was recorded.
 *
 * What this cannot tell you: before and after are different claims, so the comparison is confounded by claim mix.
 * No change-point or significance test is run and nothing alerts. On the Proving Cohort, wave B repeats wave A
 * inputs, so a prediction that matches the observation is expected by construction.
 *
 * Pure: no clock, no I/O; inputs are not modified. Events are ordered by `seq` only.
 */
import { formatMinutes } from "@/components/charter/governance-view";
import { latestPreDecisionGrade } from "@/core/hitl";
import type {
  CalibrationEntry,
  CharterAmendment,
  ClaimRecord,
  DurationStat,
  EventLog,
  ProcessCharter,
  ProvingRun,
  Share,
  StepId,
  TraceEvent,
  VersionCohort,
  VersionComparison,
} from "@/core/types";
import { MIN_RATE_N, formatShare, isSyntheticClaim } from "./format";
import { computePaths } from "./paths";
import { amendmentBehindVersion } from "./redline";

/** Graded claims each cohort needs before the two are compared as rates. The same floor every insight page uses. */
export const MIN_COHORT = MIN_RATE_N;

const GATE: StepId = "human_review";

export interface VersionCohortContext {
  /**
   * The charter of the `to` version (or the active charter when `to` is the active version). Its changelog names
   * the amendment behind the version, and the path variants are computed against it.
   */
  charter: ProcessCharter;
  /** Amendments on file; the accepted one named for `to` links the comparison to its proving run. */
  amendments?: readonly CharterAmendment[];
}

/* ───────────────────────────── Small pure helpers ───────────────────────────── */

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const round = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;

/** The charter version a claim was graded under for routing; undefined when it has no pre-decision grade. */
export function cohortVersionOf(claim: ClaimRecord): string | undefined {
  if (!claim || !Array.isArray(claim.grades)) return undefined;
  const version: unknown = latestPreDecisionGrade(claim)?.charterVersion;
  return typeof version === "string" && version !== "" ? version : undefined;
}

/** Graded claims per charter version (the cohort sizes), for labelling the version pickers. */
export function cohortSizes(claims: readonly ClaimRecord[]): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const claim of uniqueClaims(claims)) {
    const version = cohortVersionOf(claim);
    if (version !== undefined) sizes.set(version, (sizes.get(version) ?? 0) + 1);
  }
  return sizes;
}

/**
 * The two latest versions that both have graded claims, older first; undefined when fewer than two versions do.
 * `versions` must be in publication order (oldest first), as `listCharterVersions` returns them.
 */
export function latestPopulatedPair(versions: readonly string[], sizes: ReadonlyMap<string, number>): { from: string; to: string } | undefined {
  const populated = versions.filter((v) => count(sizes.get(v)) > 0);
  return populated.length >= 2 ? { from: populated[populated.length - 2], to: populated[populated.length - 1] } : undefined;
}

/** One record per claim id (a repeated id keeps the first), as the Trace Register does. */
function uniqueClaims(claims: readonly ClaimRecord[]): ClaimRecord[] {
  const seen = new Set<string>();
  const out: ClaimRecord[] = [];
  for (const claim of Array.isArray(claims) ? claims : []) {
    if (!claim || typeof claim.id !== "string" || seen.has(claim.id)) continue;
    seen.add(claim.id);
    out.push(claim);
  }
  return out;
}

/** Value at rank ceil(n × numerator / denominator), 1-based, of an ascending list (nearest-rank percentile). */
function nearestRank(sorted: readonly number[], numerator: number, denominator: number): number {
  const rank = Math.ceil((sorted.length * numerator) / denominator);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

function durationStat(samples: readonly number[]): DurationStat | null {
  const sorted = samples.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  return { n: sorted.length, medianMs: nearestRank(sorted, 1, 2), p90Ms: nearestRank(sorted, 9, 10), maxMs: sorted[sorted.length - 1] };
}

/**
 * Total variation distance between two mixes given as counts per key: half the sum of absolute differences of the
 * two share vectors. 0 for identical mixes, 1 for mixes with no key in common. Null when either side is empty.
 */
export function totalVariationDistance(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): number | null {
  const totalA = [...a.values()].reduce((s, v) => s + count(v), 0);
  const totalB = [...b.values()].reduce((s, v) => s + count(v), 0);
  if (totalA === 0 || totalB === 0) return null;
  let sum = 0;
  for (const key of new Set([...a.keys(), ...b.keys()])) sum += Math.abs(count(a.get(key)) / totalA - count(b.get(key)) / totalB);
  return round(sum / 2, 4);
}

/**
 * Difference of two shares in percentage points (to minus from), or null when either side has fewer than
 * MIN_RATE_N cases: below that floor a rate is not printed, so neither is a difference of rates.
 */
export function sharePointDifference(from: Share, to: Share): number | null {
  if (!(count(from.n) >= MIN_RATE_N) || !(count(to.n) >= MIN_RATE_N)) return null;
  const rate = (s: Share) => Math.min(count(s.hits), count(s.n)) / count(s.n);
  return round((rate(to) - rate(from)) * 100, 1);
}

/* ───────────────────────────── One cohort ───────────────────────────── */

/** `suspend` to the next `complete` on the review gate, per case, in ledger order. */
function gateDwellSamples(events: readonly TraceEvent[]): number[] {
  const samples: number[] = [];
  let suspendedAt: number | undefined;
  let waiting = false;
  for (const ev of events) {
    if (ev.activity !== GATE) continue;
    const at = Date.parse(ev.at);
    if (ev.lifecycle === "suspend") {
      if (!waiting) {
        waiting = true;
        suspendedAt = Number.isNaN(at) ? undefined : at;
      }
    } else if (ev.lifecycle === "complete") {
      if (waiting && suspendedAt !== undefined && !Number.isNaN(at)) samples.push(Math.max(0, at - suspendedAt));
      waiting = false;
      suspendedAt = undefined;
    } else if (ev.lifecycle === "skip" || ev.lifecycle === "fail" || ev.lifecycle === "reopen") {
      waiting = false;
      suspendedAt = undefined;
    }
  }
  return samples;
}

interface CohortWork {
  cohort: VersionCohort;
  variants: Map<string, number>;
  synthetic: number;
}

function buildCohort(
  version: string,
  members: readonly ClaimRecord[],
  latestCalibration: ReadonlyMap<string, CalibrationEntry>,
  eventsByCase: ReadonlyMap<string, TraceEvent[]>,
  variantOf: ReadonlyMap<string, string>,
): CohortWork {
  let straightThrough = 0;
  let reviewed = 0;
  let agreed = 0;
  let deviations = 0;
  let synthetic = 0;
  const dwell: number[] = [];
  const variants = new Map<string, number>();

  for (const claim of members) {
    // Decided by the straight-through policy: the marker is set and no person made the final decision.
    if (claim.review?.straightThrough && !claim.review.final) straightThrough += 1;
    const entry = latestCalibration.get(claim.id);
    if (entry) {
      reviewed += 1;
      if (entry.agreed === true) agreed += 1;
    }
    const latestGrade = claim.grades.at(-1);
    deviations += Array.isArray(latestGrade?.deviations) ? latestGrade.deviations.length : 0;
    if (isSyntheticClaim(claim)) synthetic += 1;
    dwell.push(...gateDwellSamples(eventsByCase.get(claim.id) ?? []));
    const variant = variantOf.get(claim.id);
    if (variant !== undefined) variants.set(variant, (variants.get(variant) ?? 0) + 1);
  }

  const onPaths = [...variants.values()].reduce((s, v) => s + v, 0);
  const top = Math.max(0, ...variants.values());
  return {
    cohort: {
      version,
      gradedClaims: members.length,
      straightThrough: { hits: straightThrough, n: members.length },
      agreement: { hits: agreed, n: reviewed },
      gateDwell: durationStat(dwell),
      deviationsPerClaim: members.length > 0 ? round(deviations / members.length, 2) : null,
      topPath: { hits: top, n: onPaths },
    },
    variants,
    synthetic,
  };
}

/* ───────────────────────────── The proving run behind a version ───────────────────────────── */

const runNumber = (id: unknown): number => {
  const m = typeof id === "string" ? /^PRV-(\d{1,9})$/.exec(id) : null;
  return m ? Number(m[1]) : -1;
};

/** The newest proving run that replayed the amendment itself, or the what-if run it was filed with. */
function latestRunFor(runs: readonly ProvingRun[], amendment: Pick<CharterAmendment, "id" | "provingRunId">): ProvingRun | undefined {
  const own = (Array.isArray(runs) ? runs : []).filter(
    (r) => r && typeof r.id === "string" && r.scenario && ((r.scenario.kind === "amendment" && r.scenario.amendmentId === amendment.id) || (amendment.provingRunId !== undefined && r.id === amendment.provingRunId)),
  );
  return own.sort((a, b) => runNumber(b.id) - runNumber(a.id) || String(b.at).localeCompare(String(a.at)) || b.id.localeCompare(a.id))[0];
}

/* ───────────────────────────── The comparison ───────────────────────────── */

export const CAVEAT_CLAIM_MIX =
  "Before and after are different claims. The two cohorts can differ in claim mix (loss types, amounts, channels), so a difference between them need not be the effect of the charter change alone.";
export const CAVEAT_SYNTHETIC =
  "Synthetic cohort: wave B repeats wave A inputs, so a match between the proving-run prediction and the observed change is expected by construction. It shows the measurement working; it is not evidence about real claims.";
export const CAVEAT_COHORT_KEY =
  "A claim belongs to the charter version on its latest pre-decision grade, which can differ from the version its run started under. Claims with no pre-decision grade are in neither cohort.";
export const CAVEAT_NO_TEST = "No change-point or significance test is run and nothing alerts. This is two cohorts side by side.";

/**
 * Compares the cohort graded under `from` with the cohort graded under `to`.
 *
 * `log` is the Trace Register built from the same claims (buildEventLog); `provingRuns` are the runs on file;
 * `context.charter` is the `to` version's charter and `context.amendments` the amendments on file.
 */
export function compareVersionCohorts(
  claims: readonly ClaimRecord[],
  calibrations: readonly CalibrationEntry[],
  log: EventLog,
  from: string,
  to: string,
  provingRuns: readonly ProvingRun[],
  context: VersionCohortContext,
): VersionComparison {
  const all = uniqueClaims(claims);
  const membersOf = (version: string) => all.filter((c) => cohortVersionOf(c) === version);

  // Latest Calibration Log entry per claim (final decisions only reach the log; a reopened claim can have several).
  const latestCalibration = new Map<string, CalibrationEntry>();
  for (const entry of Array.isArray(calibrations) ? calibrations : []) {
    if (!entry || typeof entry.claimId !== "string") continue;
    const held = latestCalibration.get(entry.claimId);
    if (!held || String(entry.at) > String(held.at) || (String(entry.at) === String(held.at) && String(entry.id) > String(held.id))) latestCalibration.set(entry.claimId, entry);
  }

  // Events per case in ledger order, and the path variant each case is on.
  const eventsByCase = new Map<string, TraceEvent[]>();
  const indexed = (Array.isArray(log?.events) ? log.events : []).map((ev, index) => ({ ev, index })).sort((a, b) => a.ev.seq - b.ev.seq || a.index - b.index);
  for (const { ev } of indexed) {
    const held = eventsByCase.get(ev.caseId);
    if (held) held.push(ev);
    else eventsByCase.set(ev.caseId, [ev]);
  }
  const variantOf = new Map<string, string>();
  for (const variant of computePaths(log, context.charter).variants) for (const caseId of variant.caseIds) variantOf.set(caseId, variant.key);

  const before = buildCohort(from, membersOf(from), latestCalibration, eventsByCase, variantOf);
  const after = from === to ? before : buildCohort(to, membersOf(to), latestCalibration, eventsByCase, variantOf);

  const enough = before.cohort.gradedClaims >= MIN_COHORT && after.cohort.gradedClaims >= MIN_COHORT;
  const caveats: string[] = [];
  if (!enough) {
    caveats.push(
      `Insufficient data: v${from} has ${plural(before.cohort.gradedClaims, "graded claim")} and v${to} has ${after.cohort.gradedClaims}. A comparison needs at least ${MIN_COHORT} in each cohort, so shares are shown as counts and no path distance is computed.`,
    );
  }
  if (from === to) caveats.push(`Both sides are charter v${to}: this is one cohort shown twice, not a comparison.`);
  caveats.push(CAVEAT_CLAIM_MIX);
  const syntheticClaims = from === to ? before.synthetic : before.synthetic + after.synthetic;
  if (syntheticClaims > 0) {
    const cohortClaims = from === to ? before.cohort.gradedClaims : before.cohort.gradedClaims + after.cohort.gradedClaims;
    caveats.push(CAVEAT_SYNTHETIC);
    caveats.push(`${syntheticClaims} of the ${plural(cohortClaims, "claim")} in ${from === to ? "this cohort" : "these two cohorts"} are synthetic (Proving Cohort): scripted reviewer decisions and authored delays, not observations.`);
  }
  caveats.push(CAVEAT_COHORT_KEY);

  // The proving run on file for the amendment that produced `to`.
  let predicted: VersionComparison["predicted"];
  if (from !== to) {
    const amendment = amendmentBehindVersion(context.charter, context.amendments ?? [], to);
    if (!amendment) {
      caveats.push(`The changelog names no accepted amendment for v${to}, so no proving run can be matched to it and no prediction is shown.`);
    } else {
      const run = latestRunFor(provingRuns, amendment);
      if (!run) {
        caveats.push(`No proving run is on file for ${amendment.id}, the amendment behind v${to}, so there is no prediction to set beside the observed change.`);
      } else if (run.measurable !== true) {
        caveats.push(`Proving run ${run.id} could not measure the change behind v${to} by replay, so there is no prediction to set beside the observed change.`);
      } else {
        predicted = { provingRunId: run.id, flipped: { hits: count(run.flippedCount), n: count(run.straightThrough?.before?.hits) } };
        caveats.push(
          `Proving run ${run.id} replayed routing over the claims in the store when it was recorded. It predicts which straight-through claims would have waited for a person, not what a reviewer would have decided, and the claims graded afterwards are different claims.`,
        );
        if (run.charterVersion !== from) {
          caveats.push(`Proving run ${run.id} was computed against charter v${run.charterVersion}, not v${from}: it speaks to the last step of this comparison only.`);
        }
      }
    }
  }
  caveats.push(CAVEAT_NO_TEST);

  return {
    from: before.cohort,
    to: after.cohort,
    verdict: enough ? "compared" : "insufficient_data",
    minCohort: MIN_COHORT,
    variantDistance: enough ? totalVariationDistance(before.variants, after.variants) : null,
    ...(predicted ? { predicted } : {}),
    caveats,
  };
}

/* ───────────────────────────── Reading a comparison ───────────────────────────── */

/** "k of n" with no percentage, whatever n is (hits clamped to n; malformed counts print as 0). */
export function countsOnly(share: Share): string {
  const n = count(share?.n);
  return `${Math.min(count(share?.hits), n)} of ${n}`;
}

/**
 * A share as the comparison allows it to be printed: counts only while the verdict is "insufficient_data", and
 * `formatShare` (a percentage from MIN_RATE_N cases) once both cohorts are large enough.
 */
export function shareText(share: Share, verdict: VersionComparison["verdict"]): string {
  return verdict === "compared" ? formatShare(share) : countsOnly(share);
}

function dwellText(stat: DurationStat | null): string {
  if (!stat) return "no decided wait";
  const span = (ms: number) => formatMinutes(ms / 60_000);
  return `median ${span(stat.medianMs)} · 90th percentile ${span(stat.p90Ms)} · ${plural(stat.n, "decided wait")}`;
}

const signed = (v: number, digits: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(digits)}`;

export interface CohortRow {
  id: "graded" | "straight_through" | "agreement" | "gate_dwell" | "deviations" | "top_path";
  label: string;
  /** What the figure counts, in one line. */
  basis: string;
  from: string;
  to: string;
  /** Difference (to minus from), only when the verdict is "compared" and the figure supports one. */
  change?: string;
}

/**
 * The comparison as rows of text, shared by the page, the API consumers and the demo so the small-sample rule is
 * applied in one place: under "insufficient_data" no cell and no change holds a percentage.
 */
export function cohortRows(comparison: VersionComparison): CohortRow[] {
  const { from, to, verdict } = comparison;
  const compared = verdict === "compared";
  const points = (a: Share, b: Share): string | undefined => {
    const diff = compared ? sharePointDifference(a, b) : null;
    return diff === null ? undefined : `${signed(diff, 1)} pts`;
  };
  const withChange = (row: CohortRow, change: string | undefined): CohortRow => (change === undefined ? row : { ...row, change });

  return [
    withChange(
      { id: "graded", label: "Graded claims", basis: "claims whose latest pre-decision grade was made under the version", from: String(from.gradedClaims), to: String(to.gradedClaims) },
      compared ? signed(to.gradedClaims - from.gradedClaims, 0) : undefined,
    ),
    withChange(
      {
        id: "straight_through",
        label: "Straight-through",
        basis: "decided by the straight-through policy, of graded claims",
        from: shareText(from.straightThrough, verdict),
        to: shareText(to.straightThrough, verdict),
      },
      points(from.straightThrough, to.straightThrough),
    ),
    withChange(
      {
        id: "agreement",
        label: "Reviewer agreement",
        basis: "final human decisions that agreed with the agents, of claims with a Calibration Log entry",
        from: shareText(from.agreement, verdict),
        to: shareText(to.agreement, verdict),
      },
      points(from.agreement, to.agreement),
    ),
    { id: "gate_dwell", label: "Gate dwell", basis: "waiting at the review gate until a decision; queue plus handling, waits still open are not timed", from: dwellText(from.gateDwell), to: dwellText(to.gateDwell) },
    withChange(
      {
        id: "deviations",
        label: "Deviations per claim",
        basis: "mean deviations on each claim's latest grade",
        from: from.deviationsPerClaim === null ? "—" : from.deviationsPerClaim.toFixed(2),
        to: to.deviationsPerClaim === null ? "—" : to.deviationsPerClaim.toFixed(2),
      },
      compared && from.deviationsPerClaim !== null && to.deviationsPerClaim !== null ? signed(to.deviationsPerClaim - from.deviationsPerClaim, 2) : undefined,
    ),
    withChange(
      {
        id: "top_path",
        label: "Most common path",
        basis: "claims on the cohort's most frequent path, of its claims in the Trace Register",
        from: shareText(from.topPath, verdict),
        to: shareText(to.topPath, verdict),
      },
      points(from.topPath, to.topPath),
    ),
  ];
}

/** The proving-run prediction and the observed straight-through counts in one sentence; undefined with no prediction. */
export function predictionSentence(comparison: VersionComparison): string | undefined {
  const { predicted, from, to, verdict } = comparison;
  if (!predicted) return undefined;
  const prediction =
    count(predicted.flipped.n) === 0
      ? `Proving run ${predicted.provingRunId} found no straight-through claim to re-route when it was recorded, so it predicted no change.`
      : `Proving run ${predicted.provingRunId} predicted that ${shareText(predicted.flipped, verdict)} straight-through claims would have been routed to a person.`;
  return `${prediction} Observed: straight-through was ${shareText(from.straightThrough, verdict)} under v${from.version} and ${shareText(to.straightThrough, verdict)} under v${to.version}.`;
}
