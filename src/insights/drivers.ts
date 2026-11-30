/**
 * Deviation Drivers — where a target outcome is over-represented, one case attribute at a time (WP3).
 *
 * For a chosen target (any conformance deviation, sent to a person, reviewer override, SLA breach, rework) and for
 * each value of each case attribute, the claims with that value are compared with all the other claims:
 *
 *   in group = target hits among claims with the value, out of those claims
 *   rest     = target hits among the other claims, out of those claims
 *   difference = (rate in group − rate in the rest) × 100, in percentage points
 *
 * A row is `anecdotal` when either side has fewer than MIN_SUPPORT claims, otherwise `indicative`. Neither word is a
 * significance claim: no test is run, no interval is computed.
 *
 * What a row cannot tell you. It looks at one attribute at a time. Attributes travel together (loss type with line
 * of business, payout band with routing), so a difference on one can be produced entirely by another, and a
 * combination can behave differently from each attribute on its own. Read a row as a place to look, never as an
 * explanation of why the target happened.
 *
 * Deviations are evaluated with the existing conformance replay (`claimDeviations`) as of an explicit `asOf`: an
 * open regulatory clock is or is not overdue depending on when you ask, so the caller says when.
 *
 * Pure: no clock, no I/O.
 */
import { claimDeviations } from "@/agents/assayer/overlay";
import { ValidationError } from "@/core/errors";
import type {
  AuditEvent,
  CalibrationEntry,
  CaseAttributes,
  ClaimRecord,
  CohortStatus,
  ConformanceDeviation,
  DriverRow,
  DriverTarget,
  ISODate,
  ProcessCharter,
  Share,
  TraceCase,
} from "@/core/types";
import { MIN_SUPPORT, insightsAsOf } from "./format";

type AttributeKey = keyof CaseAttributes;

/** What each target means and which claims it can be assessed for. Keyed by DriverTarget, so a new target cannot be left out. */
const TARGETS: Record<DriverTarget, { label: string; meaning: string; population: string }> = {
  any_deviation: {
    label: "Any deviation",
    meaning: "The conformance replay reports at least one deviation of any severity on the claim's run, checked up to the step the run has reached.",
    population: "every claim",
  },
  sent_to_human: {
    label: "Sent to human",
    meaning: "The claim was not passed straight-through at the review gate: it waited for, or was decided by, a person.",
    population: "claims with a pre-decision grade",
  },
  reviewer_override: {
    label: "Reviewer override",
    meaning: "The reviewer's final decision disagreed with the agents' recommendation, as recorded in the Calibration Log.",
    population: "claims with a final human decision",
  },
  sla_breach: {
    label: "SLA breach",
    meaning: "A regulatory clock on the claim was satisfied late, or is overdue as of the evaluation time.",
    population: "every claim",
  },
  rework: {
    label: "Rework",
    meaning: "A step completed more than once on the claim's run.",
    population: "every claim",
  },
};

/** The five targets, in the order the tabs show them. */
export const DRIVER_TARGETS: readonly DriverTarget[] = Object.keys(TARGETS) as DriverTarget[];
export const DEFAULT_DRIVER_TARGET: DriverTarget = "any_deviation";

const TARGET_SET: ReadonlySet<string> = new Set(DRIVER_TARGETS);

export function driverTargetLabel(target: DriverTarget): string {
  return TARGETS[target].label;
}

export function driverTargetMeaning(target: DriverTarget): string {
  return TARGETS[target].meaning;
}

/** Which claims a target can be assessed for, in words ("every claim", "claims with a pre-decision grade", …). */
export function driverTargetPopulation(target: DriverTarget): string {
  return TARGETS[target].population;
}

/**
 * `?target=` → DriverTarget. Absent or empty means the default; anything else must be one of the five names
 * (case and surrounding spaces are ignored). Throws ValidationError, which the routes map to 400; the message lists
 * the accepted names and never echoes the rejected value.
 */
export function parseDriverTarget(raw: unknown): DriverTarget {
  if (raw === undefined || raw === null) return DEFAULT_DRIVER_TARGET;
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : undefined;
  if (value === "") return DEFAULT_DRIVER_TARGET;
  if (value !== undefined && TARGET_SET.has(value)) return value as DriverTarget;
  throw new ValidationError(`target must be one of: ${DRIVER_TARGETS.join(", ")}`, [{ path: "target", message: "unknown target" }]);
}

/** Display names of the case attributes. Keyed by attribute, so a new CaseAttributes field cannot be left out. */
const ATTRIBUTES: Record<AttributeKey, string> = {
  channel: "Channel",
  lossType: "Loss type",
  lineOfBusiness: "Line of business",
  jurisdiction: "Jurisdiction",
  routing: "Routing at the gate",
  outcome: "Outcome",
  fraudBand: "Fraud-score band",
  payoutBand: "Recommended-payout band",
  synthetic: "Synthetic cohort claim",
};

const ATTRIBUTE_KEYS: readonly AttributeKey[] = Object.keys(ATTRIBUTES) as AttributeKey[];

export function driverAttributeLabel(attribute: AttributeKey): string {
  return ATTRIBUTES[attribute] ?? String(attribute);
}

const VALUE_LABELS: Partial<Record<AttributeKey, ReadonlyMap<string, string>>> = {
  routing: new Map([
    ["straight_through", "straight-through"],
    ["human_review", "human review"],
    ["not_graded", "not graded"],
  ]),
  fraudBand: new Map([
    ["none", "none (score 0)"],
    ["low", "low (up to 0.25)"],
    ["elevated", "elevated (up to 0.5)"],
    ["high", "high (above 0.5)"],
    ["unknown", "unknown"],
  ]),
  payoutBand: new Map([
    ["none", "none"],
    ["under_1k", "under $1,000"],
    ["1k_to_5k", "$1,000 to $5,000"],
    ["over_5k", "over $5,000"],
  ]),
  synthetic: new Map([
    ["true", "yes"],
    ["false", "no"],
  ]),
};

/** A row's value in words (band edges spelled out, yes/no for the synthetic flag); any other value is shown as stored. */
export function driverValueLabel(attribute: AttributeKey, value: string): string {
  return VALUE_LABELS[attribute]?.get(value) ?? value;
}

/**
 * Attributes left out for a target because comparing on them would be circular: the attribute is the target, is
 * constant by construction, or is decided after the target rather than before it.
 */
const EXCLUDED: Record<DriverTarget, Partial<Record<AttributeKey, string>>> = {
  any_deviation: {},
  sent_to_human: {
    routing: "it is the target itself",
    outcome: "it is decided after the gate, so it follows from the routing rather than preceding it",
  },
  reviewer_override: {
    routing: "every reviewed claim went to a person, so it does not vary",
    outcome: "it is the reviewer's decision, which is what the target measures",
  },
  sla_breach: {},
  rework: {},
};

export interface DriverAnalysis {
  target: DriverTarget;
  /** The moment open clocks and run positions were evaluated at. */
  asOf: ISODate;
  /** Claims the target could be assessed for (`n`) and how many of them met it (`hits`). */
  population: Share;
  /** Cases given that were left out: no claim file on hand, or the target does not apply to them. */
  notAssessed: number;
  /** Attributes that produced rows. */
  compared: AttributeKey[];
  /** Attributes with a single value among the assessed claims: there is no "rest" to compare with. */
  constant: AttributeKey[];
  /** Attributes left out because the comparison would be circular, with the reason. */
  excluded: { attribute: AttributeKey; reason: string }[];
  /** Indicative rows first, then by difference (largest first), then by group size. */
  rows: DriverRow[];
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** An attribute value as a group key; anything that is not a string or a boolean is "unknown". */
function valueOf(attributes: CaseAttributes, key: AttributeKey): string {
  const v: unknown = (attributes as unknown as Record<string, unknown> | undefined)?.[key];
  if (typeof v === "boolean") return String(v);
  return typeof v === "string" && v.trim() !== "" ? v : "unknown";
}

const rate = (s: Share): number => (s.n > 0 ? s.hits / s.n : 0);

/** Difference of the two rates in percentage points, to one decimal place. */
function differencePts(inGroup: Share, rest: Share): number {
  const pts = Math.round((rate(inGroup) - rate(rest)) * 1000) / 10;
  return pts === 0 ? 0 : pts;
}

/**
 * The full comparison for one target: who could be assessed, how many met the target, which attributes were
 * compared, and the ranked rows. `cases` supply the attributes, `claims` the claim files the target is read from,
 * `calibrations` the reviewer decisions (reviewer_override only).
 */
export function analyseDrivers(
  cases: readonly TraceCase[],
  claims: readonly ClaimRecord[],
  calibrations: readonly CalibrationEntry[],
  charter: ProcessCharter,
  target: DriverTarget,
  asOf: Date,
): DriverAnalysis {
  if (!TARGET_SET.has(target)) throw new ValidationError(`target must be one of: ${DRIVER_TARGETS.join(", ")}`, [{ path: "target", message: "unknown target" }]);
  if (!(asOf instanceof Date) || Number.isNaN(asOf.getTime())) throw new TypeError("deviationDrivers: asOf must be a valid Date");

  const claimById = new Map<string, ClaimRecord>();
  for (const claim of claims) if (!claimById.has(claim.id)) claimById.set(claim.id, claim);

  // Reviewed claims: a claim counts as overridden when any final decision recorded for it disagreed.
  const overridden = new Map<string, boolean>();
  for (const entry of calibrations) overridden.set(entry.claimId, (overridden.get(entry.claimId) ?? false) || entry.agreed === false);

  const deviationsOf = (claim: ClaimRecord): ConformanceDeviation[] => claimDeviations(claim, charter, asOf);

  /** true / false = assessed; undefined = the target does not apply to this claim. */
  const meets = (c: TraceCase, claim: ClaimRecord): boolean | undefined => {
    switch (target) {
      case "any_deviation":
        return deviationsOf(claim).length > 0;
      case "sla_breach":
        return deviationsOf(claim).some((d) => d.type === "sla_breach");
      case "rework":
        return deviationsOf(claim).some((d) => d.type === "rework");
      case "sent_to_human": {
        const routing = c.attributes?.routing;
        return routing === "human_review" ? true : routing === "straight_through" ? false : undefined;
      }
      case "reviewer_override":
        return overridden.get(claim.id);
    }
  };

  const assessed: { attributes: CaseAttributes; hit: boolean }[] = [];
  const seen = new Set<string>();
  let given = 0;
  for (const c of cases) {
    if (seen.has(c.caseId)) continue;
    seen.add(c.caseId);
    given += 1;
    const claim = claimById.get(c.caseId);
    const hit = claim ? meets(c, claim) : undefined;
    if (hit !== undefined) assessed.push({ attributes: c.attributes, hit });
  }

  const population: Share = { hits: assessed.filter((a) => a.hit).length, n: assessed.length };
  const reasons = EXCLUDED[target];
  const excluded = ATTRIBUTE_KEYS.filter((k) => reasons[k] !== undefined).map((k) => ({ attribute: k, reason: reasons[k] as string }));
  const compared: AttributeKey[] = [];
  const constant: AttributeKey[] = [];
  const rows: DriverRow[] = [];

  for (const attribute of ATTRIBUTE_KEYS) {
    if (reasons[attribute] !== undefined) continue;
    // A Map, so a value called "__proto__" or "constructor" is just another group.
    const groups = new Map<string, Share>();
    for (const a of assessed) {
      const value = valueOf(a.attributes, attribute);
      const g = groups.get(value) ?? { hits: 0, n: 0 };
      g.n += 1;
      if (a.hit) g.hits += 1;
      groups.set(value, g);
    }
    if (groups.size < 2) {
      if (groups.size === 1) constant.push(attribute);
      continue;
    }
    compared.push(attribute);
    for (const [value, inGroup] of groups) {
      const rest: Share = { hits: population.hits - inGroup.hits, n: population.n - inGroup.n };
      rows.push({
        attribute,
        value,
        inGroup,
        rest,
        differencePts: differencePts(inGroup, rest),
        support: inGroup.n < MIN_SUPPORT || rest.n < MIN_SUPPORT ? "anecdotal" : "indicative",
      });
    }
  }

  const attributeOrder = new Map(ATTRIBUTE_KEYS.map((k, i) => [k, i]));
  rows.sort(
    (a, b) =>
      (a.support === b.support ? 0 : a.support === "indicative" ? -1 : 1) ||
      b.differencePts - a.differencePts ||
      b.inGroup.n - a.inGroup.n ||
      (attributeOrder.get(a.attribute) ?? 0) - (attributeOrder.get(b.attribute) ?? 0) ||
      byText(a.value, b.value),
  );

  return { target, asOf: asOf.toISOString(), population, notAssessed: given - assessed.length, compared, constant, excluded, rows };
}

/**
 * For each attribute value: the target's rate in the group versus the rate in the rest, the difference in points,
 * and a support label. Rows whose attribute has one value only are not produced (nothing to compare with).
 */
export function deviationDrivers(
  cases: readonly TraceCase[],
  claims: readonly ClaimRecord[],
  calibrations: readonly CalibrationEntry[],
  charter: ProcessCharter,
  target: DriverTarget,
  asOf: Date,
): DriverRow[] {
  return analyseDrivers(cases, claims, calibrations, charter, target, asOf).rows;
}

/** True when the target neither never happened nor always happened among the assessed claims: only then can groups differ. */
export function hasContrast(analysis: Pick<DriverAnalysis, "population">): boolean {
  return analysis.population.hits > 0 && analysis.population.hits < analysis.population.n;
}

/** Targets whose answer depends on the evaluation time: an open regulatory clock is overdue or not depending on when you ask. */
const TIME_DEPENDENT: ReadonlySet<DriverTarget> = new Set<DriverTarget>(["any_deviation", "sla_breach"]);

export function driverTargetUsesAsOf(target: DriverTarget): boolean {
  return TIME_DEPENDENT.has(target);
}

/**
 * The moment to evaluate open clocks at: the latest of the caller's clock, the end of the synthetic cohort's
 * simulated clock (`insightsAsOf`), and the last event the ledger holds. Demo and cohort history is dated after the
 * wall clock; evaluating a store as of a moment before its own last event would call clocks "not yet due" that the
 * recorded history has already run past. Unreadable timestamps are ignored. Pure: the caller supplies `now`.
 */
export function driversAsOf(now: Date, cohort: CohortStatus, events: readonly Pick<AuditEvent, "ts">[] = []): Date {
  let latest = insightsAsOf(now, cohort).getTime();
  for (const event of events) {
    const ms = typeof event?.ts === "string" ? Date.parse(event.ts) : Number.NaN;
    if (!Number.isNaN(ms) && ms > latest) latest = ms;
  }
  return new Date(latest);
}

/**
 * The support label speaks only to the size of the two groups. When the target itself is rare (or nearly universal)
 * every difference rests on a handful of claims however large the groups are, and a row can read "indicative" on
 * the strength of one claim. This is the sentence that says so: defined when the target separates the assessed
 * claims at all and fewer than MIN_SUPPORT of them fall on its smaller side.
 */
export function thinTargetNote(analysis: Pick<DriverAnalysis, "population">): string | undefined {
  const { hits, n } = analysis.population;
  if (!hasContrast(analysis)) return undefined;
  const misses = n - hits;
  const few = Math.min(hits, misses);
  if (few >= MIN_SUPPORT) return undefined;
  const which = hits <= misses ? "met" : "did not meet";
  return `Only ${few} of the ${n} assessed claims ${which} this target, so every difference rests on ${few === 1 ? "that one claim" : `those ${few} claims`}, whatever a row's support label says.`;
}

/**
 * What the rows of an analysis can and cannot support, as sentences. One list for the API payload, the demo section
 * and the card. `synthetic` is true when the store holds Proving Cohort claims; `formatTime` renders the evaluation
 * time for a reader (the ISO instant is used when absent). Given the analysis's `population`, the list starts with
 * the thin-target sentence when it applies.
 */
export function driverCaveats(
  analysis: Pick<DriverAnalysis, "target" | "asOf"> & Partial<Pick<DriverAnalysis, "population">>,
  opts: { synthetic?: boolean; formatTime?: (iso: ISODate) => string } = {},
): string[] {
  const thin = analysis.population ? thinTargetNote({ population: analysis.population }) : undefined;
  const out = [
    ...(thin ? [thin] : []),
    
    "Each row compares one attribute at a time. Attributes travel together, so a difference on one can be produced by another, and a combination of attributes can behave differently from each attribute on its own.",
    `No significance test is applied. "Indicative" means only that both sides have at least ${MIN_SUPPORT} claims; "anecdotal" means one side has fewer.`,
    "A row is a place to look, not an explanation of why the target happened.",
  ];
  if (driverTargetUsesAsOf(analysis.target)) {
    const when = opts.formatTime ? opts.formatTime(analysis.asOf) : analysis.asOf;
    out.push(`Open regulatory clocks are evaluated as of ${when}: a clock that is still open counts as breached only once that moment is past its due date.`);
  }
  if (opts.synthetic) {
    out.push("The store holds Proving Cohort claims: late reviews, payout reversals and reviewer decisions are scripted, so a difference here can be an artefact of the schedule that planted them.");
  }
  return out;
}
