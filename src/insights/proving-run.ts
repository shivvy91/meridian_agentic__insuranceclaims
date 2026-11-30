/**
 * Proving Run — the pure replay of past claims against a proposed charter change (WP4, feature F5).
 *
 * What it answers: had this change been in force, which past claims that today's rules would send straight through
 * would have waited for a person instead? What it does NOT answer: what that person would have decided.
 *
 * How a claim is replayed (all from the stored claim file, nothing is re-run):
 *  1. Reproduction check. `routeForDecision` under the routing in force for the charter version the claim was graded
 *     under, with the stored pre-decision score and deviations, must give the stored routing (decision AND reasons).
 *     A claim that does not reproduce is counted as `baselineMismatch` and excluded from everything else, because its
 *     file (or the operator config, which is not recorded per grade) is no longer what the gate saw.
 *  2. Before: straight-through under the ACTIVE charter, with the review gate's own `straightThroughBlockers` empty.
 *  3. After: the same under the hypothetical charter (`applyCharterChange` on a copy; never published).
 *  A flip is before = straight-through and after = human review, with the reasons that were added.
 *
 * Only the three governed routing thresholds can move a result. A declared control (`add_control`) has no evaluator,
 * so it is reported as not measurable, never as "0 affected". A value that does not tighten the routing in force is
 * not measurable either: effective routing takes the stricter of operator config and charter.
 *
 * Pure: no clock, no I/O, no mutation of its inputs. The caller supplies `at` for the in-memory charter copy.
 * Must not import @/core/runtime.
 */
import { applyCharterChange, effectiveRouting, formatThreshold, parseCharterChange, thresholdValue, THRESHOLD_KEYS, type CharterChange } from "@/agents/assayer/charter";
import { routeForDecision } from "@/agents/assayer/grading";
import { ValidationError } from "@/core/errors";
import { latestPreDecisionGrade, straightThroughBlockers } from "@/core/hitl";
import { normalizePolicyNumber } from "@/core/policy-repo";
import type { CharterAmendment, ClaimRecord, GradeReport, Policy, ProcessCharter, ProvingFlip, ProvingRun, ProvingScenario, RoutingPolicy, RoutingThresholdKey } from "@/core/types";
import { MIN_RATE_N, formatShare, isSyntheticClaim } from "./format";

/** The flip list stored on a run is capped; `flippedCount` always carries the full number. */
export const MAX_FLIPS_LISTED = 50;

/** Stable phrases of the two not-measurable reasons (the full reason adds the specifics). */
export const NOT_MEASURABLE = {
  noEvaluator: "no evaluator: cannot be measured by replay",
  notTightening: "effective routing takes the stricter of operator config and charter",
} as const;

/* ───────────────────────────── The three governed thresholds ───────────────────────────── */

export interface ThresholdMeta {
  /** Plain-language name. */
  label: string;
  /** Segment of an impact-study amendment id: AMD-WIF.<segment>-<nnn>. Letters and underscores only. */
  idSegment: string;
  /** Which direction sends more claims to a person. */
  stricter: "lower" | "higher";
  /** How a person types the value on the what-if form. */
  inputHint: string;
}

export const THRESHOLD_META: Record<RoutingThresholdKey, ThresholdMeta> = {
  "routing.autoApproveLimitCents": {
    label: "Straight-through payout limit",
    idSegment: "AUTO_APPROVE_LIMIT",
    stricter: "lower",
    inputHint: "whole dollars, for example 2500",
  },
  "routing.minGradeScore": {
    label: "Minimum grade for straight-through",
    idSegment: "MIN_GRADE_SCORE",
    stricter: "higher",
    inputHint: "0 to 100, for example 90",
  },
  "routing.maxFraudScore": {
    label: "Maximum fraud score for straight-through",
    idSegment: "MAX_FRAUD_SCORE",
    stricter: "lower",
    inputHint: "0 to 1, for example 0.10",
  },
};

export function isThresholdKey(value: unknown): value is RoutingThresholdKey {
  return typeof value === "string" && (THRESHOLD_KEYS as readonly string[]).includes(value);
}

/** How `to` relates to the value in force for this key: does it send more claims to a person, the same, or fewer? */
export function compareThreshold(key: RoutingThresholdKey, inForce: number, to: number): "tightens" | "same" | "loosens" {
  if (to === inForce) return "same";
  const lower = to < inForce;
  return (THRESHOLD_META[key].stricter === "lower") === lower ? "tightens" : "loosens";
}

/** The `adjust_threshold` change a what-if stands for, measured from the routing in force. */
export function whatIfChange(key: RoutingThresholdKey, to: number, inForce: RoutingPolicy): Extract<CharterChange, { kind: "adjust_threshold" }> {
  return { kind: "adjust_threshold", key, from: thresholdValue(inForce, key), to };
}

/**
 * Throws ValidationError unless `to` is a valid value for `key` that tightens the routing in force under `active`.
 * Used before anything is recorded or filed, so a loosening or an out-of-range value never reaches the store.
 */
export function assertTightening(key: RoutingThresholdKey, to: number, operator: RoutingPolicy, active: ProcessCharter, at: string = active.updatedAt): { from: number; to: number } {
  if (!isThresholdKey(key)) throw new ValidationError(`key must be one of ${THRESHOLD_KEYS.join(", ")}`, [{ path: "key", message: "unknown threshold" }]);
  if (typeof to !== "number" || !Number.isFinite(to)) throw new ValidationError("to must be a finite number", [{ path: "to", message: "invalid number" }]);
  const before = effectiveRouting(operator, active);
  const from = thresholdValue(before, key);
  // Range rules live with the charter (applyCharterChange throws ValidationError); the copy is discarded.
  const after = effectiveRouting(operator, applyCharterChange(active, whatIfChange(key, to, before), { at }));
  const relation = compareThreshold(key, from, thresholdValue(after, key));
  if (relation !== "tightens") {
    throw new ValidationError(
      `${THRESHOLD_META[key].label} is ${formatThreshold(key, from)} in force; ${formatThreshold(key, to)} would ${relation === "same" ? "not change it" : "loosen it"}. Only a tighter value can be filed (${NOT_MEASURABLE.notTightening}).`,
      [{ path: "to", message: "must tighten the routing in force" }],
    );
  }
  return { from, to };
}

/**
 * The charter as it would read if `change` were accepted: a copy held in memory, never published. Undefined when the
 * change is not a supported charter change or cannot be applied.
 */
export function hypotheticalCharter(active: ProcessCharter, change: unknown, at: string = active.updatedAt): ProcessCharter | undefined {
  try {
    return applyCharterChange(active, parseCharterChange(change), { at });
  } catch {
    return undefined;
  }
}

/* ───────────────────────────── The what-if form (plain GET) ───────────────────────────── */

export type WhatIfQuery =
  | { status: "none" }
  | { status: "invalid"; message: string; key?: RoutingThresholdKey; raw?: string }
  | { status: "ok"; key: RoutingThresholdKey; to: number; raw: string };

const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

/**
 * Reads `?key=&value=` from the what-if form. The value is typed the way a person writes it: dollars for the payout
 * limit (stored as integer cents), 0-100 for the grade, 0-1 for the fraud score. Anything else is reported, not guessed.
 */
export function parseWhatIfQuery(params: { key?: string | string[]; value?: string | string[] }): WhatIfQuery {
  const rawKey = first(params.key)?.trim();
  const rawValue = first(params.value)?.trim();
  if (!rawKey && !rawValue) return { status: "none" };
  if (!isThresholdKey(rawKey)) return { status: "invalid", message: "Choose one of the three governed thresholds." };
  const key = rawKey;
  if (!rawValue) return { status: "invalid", key, message: `Enter a value (${THRESHOLD_META[key].inputHint}).` };
  if (rawValue.length > 24) return { status: "invalid", key, message: "That value is too long to be a threshold." };
  const raw = rawValue;
  if (key === "routing.autoApproveLimitCents") {
    const cleaned = raw.replace(/^\$/, "").replace(/,/g, "");
    if (!/^\d{1,9}(\.\d{1,2})?$/.test(cleaned)) return { status: "invalid", key, raw, message: "Enter the limit in dollars, for example 2500 or 2,500.00." };
    return { status: "ok", key, raw, to: Math.round(Number(cleaned) * 100) };
  }
  if (!/^(\d{1,3}(\.\d{1,4})?|\.\d{1,4})$/.test(raw)) return { status: "invalid", key, raw, message: `Enter a number (${THRESHOLD_META[key].inputHint}).` };
  const to = Number(raw);
  const max = key === "routing.maxFraudScore" ? 1 : 100;
  if (to > max) return { status: "invalid", key, raw, message: `Enter a number from 0 to ${max}.` };
  return { status: "ok", key, raw, to };
}

/** The value a person would type on the form for a stored threshold value (the inverse of parseWhatIfQuery). */
export function whatIfInputValue(key: RoutingThresholdKey, value: number): string {
  if (key !== "routing.autoApproveLimitCents") return String(value);
  return Number.isInteger(value / 100) ? String(value / 100) : (value / 100).toFixed(2);
}

/* ───────────────────────────── Inputs and result ───────────────────────────── */

export interface ProvingInput {
  scenario: ProvingScenario;
  /** Required for an amendment scenario: the amendment it names. */
  amendment?: Pick<CharterAmendment, "id" | "change" | "evidenceClaimIds">;
  /** The active charter. Never modified; the hypothetical is a copy held in memory. */
  active: ProcessCharter;
  /** Published charter snapshots by version, for claims graded under an older version. */
  charters: ReadonlyMap<string, ProcessCharter>;
  /** Operator routing config. Not recorded per grade, so it is assumed unchanged since the claims were graded. */
  operator: RoutingPolicy;
  claims: readonly ClaimRecord[];
  /** The policy book, for the payee check (a claim with no policy fails that check closed, as at grading). */
  policies: readonly Pick<Policy, "policyNumber" | "holderEmail">[];
  /** Timestamp for the in-memory hypothetical charter. The computation never reads a clock. */
  at: string;
}

/** Everything of a ProvingRun that the computation decides; the action adds id, at and requestedBy. */
export type ProvingOutcome = Omit<ProvingRun, "id" | "at" | "requestedBy">;

/** Charter versions the claims' latest pre-decision grades were made under (the snapshots a replay needs). */
export function gradedVersions(claims: readonly ClaimRecord[]): string[] {
  const versions = new Set<string>();
  for (const claim of claims) {
    const grade = latestPreDecisionGrade(claim);
    if (grade) versions.add(grade.charterVersion);
  }
  return [...versions].sort();
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function sameReasons(a: readonly string[], b: unknown): boolean {
  return Array.isArray(b) && a.length === b.length && a.every((reason, i) => reason === b[i]);
}

/** Routing as the pipeline decides it: the grade's routing rules, then the review gate's own hard checks. */
function routeUnder(
  claim: ClaimRecord,
  routing: RoutingPolicy,
  grade: GradeReport,
  charterVersion: string,
  policy: Pick<Policy, "holderEmail"> | undefined,
): { straightThrough: boolean; reasons: string[] } {
  // `{}` when no policy is on file, so the email check fails closed exactly as gradeClaim does.
  const payee = policy ? { holderEmail: policy.holderEmail } : {};
  const graded = routeForDecision(claim, routing, grade.overallScore, grade.deviations, charterVersion, payee);
  if (graded.decision !== "straight_through") return { straightThrough: false, reasons: graded.reasons };
  const blockers = straightThroughBlockers(claim, routing, policy);
  if (blockers.length > 0) return { straightThrough: false, reasons: blockers.map((b) => `Review gate override: ${b}`) };
  return { straightThrough: true, reasons: [] };
}

function resolveChange(input: ProvingInput, inForce: RoutingPolicy): CharterChange {
  const { scenario } = input;
  if (!scenario || typeof scenario !== "object") throw new ValidationError("scenario is required", [{ path: "scenario", message: "required" }]);
  if (scenario.kind === "amendment") {
    if (!input.amendment || input.amendment.id !== scenario.amendmentId) {
      throw new ValidationError(`Charter amendment ${String(scenario.amendmentId)} was not supplied to the proving run`, [{ path: "scenario.amendmentId", message: "amendment missing" }]);
    }
    return parseCharterChange(input.amendment.change);
  }
  if (scenario.kind === "what_if") {
    if (!isThresholdKey(scenario.key)) throw new ValidationError(`key must be one of ${THRESHOLD_KEYS.join(", ")}`, [{ path: "scenario.key", message: "unknown threshold" }]);
    if (typeof scenario.to !== "number" || !Number.isFinite(scenario.to)) throw new ValidationError("to must be a finite number", [{ path: "scenario.to", message: "invalid number" }]);
    return whatIfChange(scenario.key, scenario.to, inForce);
  }
  throw new ValidationError('scenario.kind must be "amendment" or "what_if"', [{ path: "scenario.kind", message: "invalid" }]);
}

const EMPTY_SHARE = { hits: 0, n: 0 } as const;

function notMeasurable(input: ProvingInput, change: CharterChange, reason: string, notes: string[]): ProvingOutcome {
  return {
    scenario: structuredClone(input.scenario),
    charterVersion: input.active.version,
    change: structuredClone(change),
    measurable: false,
    notMeasurableReason: reason,
    // Nothing was replayed, so nothing is claimed about any claim: no before, no after, no flips.
    population: { claims: input.claims.length, replayed: 0, notReplayable: 0, baselineMismatch: 0 },
    straightThrough: { before: { ...EMPTY_SHARE }, after: { ...EMPTY_SHARE } },
    flippedCount: 0,
    flipped: [],
    synthetic: { ...EMPTY_SHARE },
    notes,
  };
}

/**
 * Replays the stored claims against a proposed change. Throws ValidationError for a scenario that cannot be read
 * (unknown key, non-numeric or out-of-range value, unsupported amendment change); returns `measurable: false` with a
 * reason for a change that replay cannot measure.
 */
export function computeProvingRun(input: ProvingInput): ProvingOutcome {
  const { active, operator, claims } = input;
  const before = effectiveRouting(operator, active);
  const change = resolveChange(input, before);

  if (change.kind === "add_control") {
    return notMeasurable(input, change, `Control ${change.control.id} on step ${change.node} has ${NOT_MEASURABLE.noEvaluator}.`, [
      "A declared control changes the charter document, not the routing rules, so replay has nothing to compare. This is not a finding that no claim would be affected.",
      "Only the three governed routing thresholds can be measured by a proving run.",
    ]);
  }

  // Held in memory only. applyCharterChange copies the charter and rejects an out-of-range value (ValidationError).
  const hypothetical = applyCharterChange(active, change, { at: input.at });
  const after = effectiveRouting(operator, hypothetical);
  const inForce = thresholdValue(before, change.key);
  const proposed = thresholdValue(after, change.key);
  const relation = compareThreshold(change.key, inForce, proposed);
  if (relation !== "tightens") {
    const label = THRESHOLD_META[change.key].label;
    // The value that would be in force can differ from the one asked for: the operator configuration still caps it.
    const capped = proposed === change.to ? "" : ` (${formatThreshold(change.key, change.to)} was proposed; the operator configuration holds it at ${formatThreshold(change.key, proposed)})`;
    const reason =
      relation === "same"
        ? `${label} would stay at ${formatThreshold(change.key, inForce)}: ${NOT_MEASURABLE.notTightening}, and ${formatThreshold(change.key, change.to)} is not stricter than the value in force.`
        : `${label} would loosen from ${formatThreshold(change.key, inForce)} to ${formatThreshold(change.key, proposed)}${capped}. A proving run measures claims a tighter value would newly send to a person; ${NOT_MEASURABLE.notTightening}, and a loosening is not replayed.`;
    return notMeasurable(input, change, reason, ["Nothing was replayed. This is not a finding that no claim would be affected."]);
  }

  const policies = new Map<string, Pick<Policy, "holderEmail">>();
  for (const p of input.policies) policies.set(normalizePolicyNumber(p.policyNumber), { holderEmail: p.holderEmail });

  let noGrade = 0;
  let noSnapshot = 0;
  let unreadable = 0;
  let baselineMismatch = 0;
  let replayed = 0;
  let beforeHits = 0;
  let afterHits = 0;
  let synthetic = 0;
  let modelGraded = 0;
  // How the replayed claims were routed under the charter version of their own grade, which is what the rest of the
  // system counts as "straight-through". It differs from "before" for claims graded under an older version.
  let gradedStraightThrough = 0;
  let gatedSince = 0;
  let passedSince = 0;
  const flips: ProvingFlip[] = [];
  const replayedBefore = new Map<string, boolean>();

  for (const claim of claims) {
    const grade = latestPreDecisionGrade(claim);
    if (!grade) {
      noGrade += 1;
      continue;
    }
    const own = input.charters.get(grade.charterVersion) ?? (grade.charterVersion === active.version ? active : undefined);
    if (!own) {
      noSnapshot += 1;
      continue;
    }
    let policy: Pick<Policy, "holderEmail"> | undefined;
    let reproduced: GradeReport["routing"];
    let then: ReturnType<typeof routeUnder>;
    let was: ReturnType<typeof routeUnder>;
    let would: ReturnType<typeof routeUnder>;
    try {
      const number = claim.intake?.policyNumber ?? claim.submission.policyNumber;
      policy = number ? policies.get(normalizePolicyNumber(number)) : undefined;
      // (1) Reproduction check under the claim's own charter version.
      const payee = policy ? { holderEmail: policy.holderEmail } : {};
      const ownRouting = effectiveRouting(operator, own);
      reproduced = routeForDecision(claim, ownRouting, grade.overallScore, grade.deviations, grade.charterVersion, payee);
      if (reproduced.decision !== grade.routing.decision || !sameReasons(reproduced.reasons, grade.routing.reasons)) {
        baselineMismatch += 1;
        continue;
      }
      // What the pipeline did with the claim under its own version (only used to explain "before"; see the notes).
      then = routeUnder(claim, ownRouting, grade, grade.charterVersion, policy);
      // (2) Before: today's rules. (3) After: the hypothetical charter.
      was = routeUnder(claim, before, grade, active.version, policy);
      would = routeUnder(claim, after, grade, hypothetical.version, policy);
    } catch {
      // A claim file the routing rules cannot read (malformed data at rest) is left out, not guessed at, and one
      // such file does not stop the run for every other claim.
      unreadable += 1;
      continue;
    }

    replayed += 1;
    if (isSyntheticClaim(claim)) synthetic += 1;
    if (grade.mode === "llm") modelGraded += 1;
    replayedBefore.set(claim.id, was.straightThrough);
    if (then.straightThrough) gradedStraightThrough += 1;
    if (then.straightThrough && !was.straightThrough) gatedSince += 1;
    if (!then.straightThrough && was.straightThrough) passedSince += 1;
    if (was.straightThrough) beforeHits += 1;
    if (would.straightThrough) afterHits += 1;
    if (was.straightThrough && !would.straightThrough) {
      flips.push({
        claimId: claim.id,
        charterVersion: grade.charterVersion,
        addedReasons: [...would.reasons],
        payoutCents: claim.verification?.recommendedPayoutCents ?? 0,
        fraudScore: claim.verification?.fraudScore ?? 0,
        gradeScore: grade.overallScore,
      });
    }
  }

  flips.sort((a, b) => a.claimId.localeCompare(b.claimId));
  const flippedIds = new Set(flips.map((f) => f.claimId));
  const notReplayable = noGrade + noSnapshot + unreadable;

  const notes: string[] = [
    "Replays routing only: which claims would have waited for a person, not what that person would have decided.",
    "Uses today's claim file and assumes the operator routing config is unchanged since grading. The reproduction check is the guard for both.",
  ];
  if (operator.mode === "always_human") notes.push("Operator routing mode is always_human: every claim already goes to a person, so no threshold can change routing.");
  if (replayed === 0) notes.push("No claim in the store could be replayed, so this run says nothing about the change.");
  if (baselineMismatch > 0) {
    notes.push(
      `${plural(baselineMismatch, "claim")} did not reproduce the stored routing under the charter version of the grade and ${baselineMismatch === 1 ? "was" : "were"} excluded (baseline mismatch): the claim file or the operator config has changed since grading.`,
    );
  }
  if (notReplayable > 0) {
    const parts = [
      noGrade > 0 ? `${noGrade} without a pre-decision grade` : "",
      noSnapshot > 0 ? `${noSnapshot} graded under a charter version with no stored snapshot` : "",
      unreadable > 0 ? `${unreadable} whose stored file the routing rules could not read` : "",
    ].filter(Boolean);
    notes.push(`${plural(notReplayable, "claim")} could not be replayed (${parts.join(", ")}).`);
  }
  if (gatedSince > 0 || passedSince > 0) {
    // "Before" is a replay under the routing in force now, not a count of what happened. Claims graded under an
    // earlier charter version can sit on the other side of today's thresholds, so the two numbers differ; say so,
    // or this run appears to contradict every view that counts the claims that actually went straight through.
    const one = (n: number) => n === 1;
    const parts: string[] = [];
    if (gatedSince > 0) {
      parts.push(
        `${plural(gatedSince, "replayed claim")} went straight through under the charter version ${one(gatedSince) ? "it was" : "they were"} graded under, but the routing in force under charter v${active.version} already sends ${one(gatedSince) ? "it" : "them"} to a person: ${one(gatedSince) ? "it counts" : "they count"} as routed to a person before and after.`,
      );
    }
    if (passedSince > 0) {
      parts.push(
        `${plural(passedSince, "replayed claim")} waited for a person under the charter version ${one(passedSince) ? "it was" : "they were"} graded under, but the routing in force under charter v${active.version} would pass ${one(passedSince) ? "it" : "them"} straight through: ${one(passedSince) ? "it counts" : "they count"} as straight-through before.`,
      );
    }
    const graded = `the ${gradedStraightThrough} that ${one(gradedStraightThrough) ? "was" : "were"} straight-through when graded`;
    parts.push(
      beforeHits === gradedStraightThrough
        ? `So "before" (${beforeHits}) equals ${graded}, but they are not the same claims.`
        : `So "before" (${beforeHits}) is ${beforeHits < gradedStraightThrough ? "lower" : "higher"} than ${graded}.`,
    );
    notes.push(parts.join(" "));
  }
  if (replayed > 0 && flips.length === 0) {
    notes.push(
      `No replayed claim changes routing. That is not evidence the change is safe: it says only that none of these ${plural(replayed, "claim")} falls between the value in force and the proposed one.`,
    );
  }
  if (replayed > 0 && replayed < MIN_RATE_N) notes.push(`Small sample: ${plural(replayed, "claim")} replayed. Shares are counts; a percentage is added only from ${MIN_RATE_N}.`);
  if (synthetic > 0) notes.push(`${synthetic} of ${replayed} replayed claims are synthetic (Proving Cohort): their inputs and reviewer behaviour are authored.`);
  if (modelGraded > 0) notes.push(`${plural(modelGraded, "replayed claim")} ${modelGraded === 1 ? "was" : "were"} graded in live model mode: the stored score can include model deductions and is reused as stored.`);
  if (flips.length > MAX_FLIPS_LISTED) notes.push(`${flips.length} claims flip; the first ${MAX_FLIPS_LISTED} by claim id are listed.`);

  let evidence: ProvingRun["evidence"];
  if (input.scenario.kind === "amendment" && input.amendment) {
    const ids = [...new Set(input.amendment.evidenceClaimIds)];
    const seen = ids.filter((id) => replayedBefore.has(id));
    evidence = {
      claims: ids.length,
      flipped: seen.filter((id) => flippedIds.has(id)).length,
      alreadyGated: seen.filter((id) => replayedBefore.get(id) === false).length,
    };
    if (seen.length < ids.length) notes.push(`${plural(ids.length - seen.length, "evidence claim")} of this amendment could not be replayed and ${ids.length - seen.length === 1 ? "is" : "are"} in neither count.`);
  }

  return {
    scenario: structuredClone(input.scenario),
    charterVersion: active.version,
    change: structuredClone(change),
    measurable: true,
    population: { claims: claims.length, replayed, notReplayable, baselineMismatch },
    straightThrough: { before: { hits: beforeHits, n: replayed }, after: { hits: afterHits, n: replayed } },
    flippedCount: flips.length,
    flipped: flips.slice(0, MAX_FLIPS_LISTED),
    ...(evidence ? { evidence } : {}),
    synthetic: { hits: synthetic, n: replayed },
    notes,
  };
}

/* ───────────────────────────── Reading stored runs ───────────────────────────── */

/**
 * One sentence for a run, used by the API messages, the demo and the page. Counts only ("k of n"; formatShare adds a
 * percentage from 30). A run that measured nothing says so instead of printing zeros.
 */
export function summarizeRun(run: Pick<ProvingRun, "measurable" | "notMeasurableReason" | "population" | "straightThrough" | "flippedCount">): string {
  if (!run.measurable) return `Not measurable. ${run.notMeasurableReason ?? "The change cannot be measured by replay."}`;
  const { population, straightThrough } = run;
  const scope = `${population.replayed} of ${plural(population.claims, "claim")} replayed, ${population.baselineMismatch} excluded as baseline mismatch`;
  if (population.replayed === 0) return `No claim could be replayed (${plural(population.claims, "claim")} in the store), so this run says nothing about the change.`;
  if (straightThrough.before.hits === 0) return `No replayed claim is straight-through under the routing in force, so nothing can change routing (${scope}).`;
  return (
    `${formatShare({ hits: run.flippedCount, n: straightThrough.before.hits })} straight-through ${straightThrough.before.hits === 1 ? "claim" : "claims"} would have been routed to a person: ` +
    `straight-through ${formatShare(straightThrough.before)} before, ${formatShare(straightThrough.after)} after (${scope}).`
  );
}

const runNumber = (id: string): number => {
  const n = Number(/(\d+)$/.exec(id)?.[1] ?? Number.NaN);
  return Number.isFinite(n) ? n : -1;
};

/**
 * Newest first, by run number: ids come from one store sequence, so the number is the order of recording. The
 * recorded time is only a tie-break, because clocks differ (a frozen test clock, the cohort's forward-dated clock).
 */
export function sortRunsNewestFirst(runs: readonly ProvingRun[]): ProvingRun[] {
  return [...runs].sort((a, b) => runNumber(b.id) - runNumber(a.id) || b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
}

/**
 * The latest proving run on file for an amendment: a run that replayed the amendment itself, or the what-if run it
 * was filed with (`provingRunId`). Undefined when neither exists.
 */
export function latestRunForAmendment(runs: readonly ProvingRun[], amendment: Pick<CharterAmendment, "id" | "provingRunId">): ProvingRun | undefined {
  const own = runs.filter((r) => (r.scenario.kind === "amendment" && r.scenario.amendmentId === amendment.id) || (amendment.provingRunId !== undefined && r.id === amendment.provingRunId));
  return sortRunsNewestFirst(own)[0];
}
