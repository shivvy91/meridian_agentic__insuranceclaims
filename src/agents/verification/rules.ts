/**
 * Verification rules engine — deterministic coverage, payout, documentation and fraud-indicator rules.
 *
 * These functions are the source of truth for every number and coverage fact on a VerificationResult.
 * The LLM (when enabled) adds judgment on top — rationale, extra indicators, confidence — but can never
 * change in-force status, the matched coverage, the payable amount, or turn a non-covered claim into an approval.
 */
import { formatUsd } from "@/agents/intake/format";
import {
  classifyLossType,
  daysBetween,
  extractLossAmount,
  extractLossDate,
  extractPoliceReport,
  foldText,
  hasAttachment,
  hasOwnershipProof,
  isLossType,
  isPhysicalDamage,
  claimantMatchesHolder,
  LOSS_TYPE_LABELS,
  statesNoForcedEntry,
  statesNoReceipts,
  toDay,
} from "@/agents/intake/extract";
import type { Database } from "@/core/db";
import { describeInjectionMatches, detectPromptInjection } from "@/core/guardrails";
import type {
  Cents,
  ClaimRecord,
  Coverage,
  DamagedItem,
  DocumentCheck,
  FnolSubmission,
  FraudSignal,
  IntakeResult,
  LineOfBusiness,
  Policy,
  PolicyExclusion,
  SpecialLimit,
  VerificationResult,
} from "@/core/types";

export type Recommendation = VerificationResult["recommendation"];
export type TriggeredExclusion = VerificationResult["exclusionsTriggered"][number];

/* ───────────────────────────── Thresholds ───────────────────────────── */

/** A loss this soon after inception is a classic early-loss indicator. */
export const EARLY_LOSS_WINDOW_DAYS = 30;
/** Within this many days the early-loss indicator is high severity. */
export const EARLY_LOSS_HIGH_SEVERITY_DAYS = 15;
export const FREQUENCY_LOOKBACK_DAYS = 730; // 24 months
export const FREQUENCY_MIN_PRIOR_CLAIMS = 2;
/** Claimed values at or above this need ownership/valuation support. */
export const HIGH_VALUE_CENTS: Cents = 500_000;
/** Allowed relative gap between the declared estimate and the narrative figure (wider when the narrative hedges). */
export const AMOUNT_TOLERANCE = 0.1;
export const AMOUNT_TOLERANCE_APPROXIMATE = 0.25;
export const AMOUNT_MISMATCH_HIGH = 0.5;
/** Aggregate indicator score at which the claim is referred for investigation regardless of severities. */
export const INVESTIGATE_FRAUD_SCORE = 0.5;
export const SEVERITY_WEIGHTS: Record<FraudSignal["severity"], number> = { low: 0.05, medium: 0.15, high: 0.35 };

/** Indicator codes owned by the rules engine — the model may not assert these (they are deterministic facts). */
export const RULE_SIGNAL_CODES: ReadonlySet<string> = new Set([
  "EARLY_LOSS_AFTER_INCEPTION",
  "NO_POLICE_REPORT_THEFT",
  "HIGH_FREQUENCY",
  "NO_FORCED_ENTRY",
  "HIGH_VALUE_NO_RECEIPTS",
  "LOSS_AFTER_NOTIFICATION",
  "AMOUNT_MISMATCH",
  "DUPLICATE_OPEN_CLAIM",
  "DUPLICATE_PAID_CLAIM",
  "REFILED_AFTER_DENIAL",
  "POSSIBLE_SPLIT_CLAIM",
  "PROMPT_INJECTION_ATTEMPT",
]);

/** Indicators that an earlier claim on file may be the same loss — never decided without a person (see the assayer routing). */
export const RELATED_CLAIM_SIGNAL_CODES: ReadonlySet<string> = new Set(["DUPLICATE_PAID_CLAIM", "DUPLICATE_OPEN_CLAIM", "REFILED_AFTER_DENIAL", "POSSIBLE_SPLIT_CLAIM"]);

const round2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/* ───────────────────────────── Policy period ───────────────────────────── */

export type InForceBasis =
  | "within_period"
  | "window_within_period"
  | "before_inception"
  | "after_expiration"
  | "status_terminated"
  | "no_loss_date"
  | "no_policy";

export interface InForceCheck {
  inForce: boolean;
  /** False when the facts on file cannot settle the question (no loss date; terminated with no termination date). */
  determinate: boolean;
  basis: InForceBasis;
  detail: string;
}

/** The days a vaguely dated loss could have fallen on ("sometime last week"), with the phrase it came from. */
export interface LossDateWindow {
  from: string;
  to: string;
  evidence?: string;
}

/**
 * Policy period check. Standard ISO forms run from 12:01 a.m. on the effective date to 12:01 a.m. on the
 * expiration date, so a loss dated on the expiration day itself falls outside the period.
 *
 * With no exact date of loss but a bounded time frame (`window`, e.g. "sometime last week"), the policy is in force
 * at the loss when EVERY candidate day falls inside the period and the policy is in force — the exact date is still
 * a file requirement (intake lists it as missing information), it just cannot change the coverage answer. A window
 * that reaches outside the period leaves the question open (investigate); it never produces a denial on its own.
 */
export function inForceAt(policy: Policy, lossDate: string | undefined, window?: LossDateWindow): InForceCheck {
  const loss = toDay(lossDate);
  const effective = toDay(policy.effectiveDate);
  const expiration = toDay(policy.expirationDate);
  const period = `${effective ?? policy.effectiveDate} to ${expiration ?? policy.expirationDate}`;
  if (!loss) {
    const from = toDay(window?.from);
    const to = toDay(window?.to);
    if (from && to && from <= to) {
      const phrase = window?.evidence ? `"${window.evidence}" — ` : "";
      const inside = (!effective || from >= effective) && (!expiration || to < expiration);
      if (inside && policy.status === "in_force") {
        return {
          inForce: true,
          determinate: true,
          basis: "window_within_period",
          detail: `Exact date of loss not established, but every possible date (${phrase}${from} to ${to}) falls within the policy period (${period})`,
        };
      }
      return {
        inForce: false,
        determinate: false,
        basis: "no_loss_date",
        detail: `Exact date of loss not established and the reported time frame (${phrase}${from} to ${to}) is not wholly within an in-force policy period (${period}, status ${policy.status}) — cannot confirm coverage`,
      };
    }
    return { inForce: false, determinate: false, basis: "no_loss_date", detail: "Date of loss not established — cannot confirm the policy was in force at the time of loss" };
  }
  if (effective && loss < effective) {
    return { inForce: false, determinate: true, basis: "before_inception", detail: `Date of loss ${loss} precedes the policy period (${period})` };
  }
  if (expiration && loss >= expiration) {
    const status = policy.status === "in_force" ? "" : `; policy status ${policy.status}`;
    return { inForce: false, determinate: true, basis: "after_expiration", detail: `Date of loss ${loss} is after the policy period ended on ${expiration} (${period})${status}` };
  }
  if (policy.status !== "in_force") {
    return {
      inForce: false,
      determinate: false,
      basis: "status_terminated",
      detail: `Policy status is ${policy.status} but the date of loss ${loss} falls within the stated period (${period}); the termination date is not on file`,
    };
  }
  return { inForce: true, determinate: true, basis: "within_period", detail: `In force on the date of loss ${loss} (policy period ${period})` };
}

/* ───────────────────────────── Coverage & payout ───────────────────────────── */

function isContentsCoverage(c: Partial<Pick<Coverage, "code" | "name">>): boolean {
  return /PERS_PROP|CONTENTS/i.test(c.code ?? "") || /personal property|contents/i.test(c.name ?? "");
}

/** Item categories that are part of the structure or vehicle — never personal property (Coverage C). */
const NON_CONTENTS_CATEGORIES: ReadonlySet<string> = new Set(["dwelling", "vehicle"]);

/**
 * The coverage part that responds to the peril. When several respond (a homeowners policy covers water damage
 * under both Dwelling and Personal Property), contents losses — theft, or damage only to movable items — go to
 * the personal-property coverage and everything else to the structure/vehicle coverage.
 */
export function matchCoverage(policy: Policy, lossType: string, opts: { preferContents?: boolean } = {}): Coverage | undefined {
  const responding = policy.coverages.filter((c) => c.perils.includes(lossType));
  if (responding.length <= 1) return responding[0];
  const preferContents = opts.preferContents ?? lossType === "theft";
  return responding.find((c) => isContentsCoverage(c) === preferContents) ?? responding[0];
}

const CONTENTS_CATEGORIES: ReadonlySet<string> = new Set(["jewelry", "electronics", "personal_property"]);

/** Theft, or every itemized item is movable contents. */
export function prefersContentsCoverage(intake: Pick<IntakeResult, "lossType" | "damagedItems">): boolean {
  if (intake.lossType === "theft") return true;
  return intake.damagedItems.length > 0 && intake.damagedItems.every((i) => CONTENTS_CATEGORIES.has(i.category));
}

function safeCents(n: number): Cents {
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/**
 * Payable amount = min(max(0, loss − deductible), limit). The deductible comes off the loss first and the limit
 * of liability caps what remains: ISO HO-3 Section I Deductible — "subject to the applicable limit of liability,
 * we will pay only that part of the total of all loss payable that exceeds the deductible amount"; the Personal Auto
 * Policy Part D pays the loss minus the deductible, and the limit of liability is the most it pays — the same order.
 * (The old min(loss, limit) − deductible order under-paid every loss above the limit by the deductible.)
 * Inputs are sanitized to non-negative integer cents.
 */
export function computePayout(lossCents: Cents, coverage: Pick<Coverage, "limitCents" | "deductibleCents">): Cents {
  return Math.min(Math.max(0, safeCents(lossCents) - safeCents(coverage.deductibleCents)), safeCents(coverage.limitCents));
}

export type SpecialLimitApplied = NonNullable<VerificationResult["specialLimitsApplied"]>[number];

export interface PayoutBreakdown {
  lossCents: Cents;
  limitCents: Cents;
  deductibleCents: Cents;
  /** max(0, loss − deductible) */
  netOfDeductibleCents: Cents;
  /**
   * The applicable limit of liability: the coverage limit, or — when a special sub-limit binds — the unrestricted
   * part of the loss plus the sub-limit(s): (loss − subjectLoss) + specialLimit.
   */
  limitOfLiabilityCents: Cents;
  payoutCents: Cents;
  /** The coverage limit is what capped the payout. */
  limitApplied: boolean;
  /** Special sub-limits that capped the payout (empty when none bound). */
  specialLimitsApplied: SpecialLimitApplied[];
}

/** Whole-word, plural-tolerant keyword match on folded text (so "ring" never matches "earring" or "Ringo"). */
export function keywordMentioned(text: string, keyword: string): boolean {
  const k = foldText(keyword.trim());
  if (!k) return false;
  return new RegExp(`\\b${escapeRegExp(k).replace(/\s+/g, "\\s+")}(?:s|es)?\\b`).test(foldText(text));
}

/** The intake placeholder used when no item could be named ("Theft loss — items not yet itemized"). */
const UNITEMIZED_RE = /\bitems not yet itemized\b/i;

/**
 * Damaged items that actually name property (the intake placeholder and the bare insured asset do not), i.e.
 * whether the loss is itemized.
 */
export function namedItems(items: readonly DamagedItem[], policy?: Pick<Policy, "insuredAsset">): DamagedItem[] {
  return items.filter((i) => !UNITEMIZED_RE.test(i.description) && !(policy?.insuredAsset && i.description === policy.insuredAsset));
}

export interface SpecialLimitInput {
  lossType: string;
  lossCents: Cents;
  damagedItems: readonly DamagedItem[];
  narrative: string;
  policy?: Pick<Policy, "insuredAsset">;
}

/**
 * The part of the loss subject to each of the coverage's special limits ("subjectLoss"), for sub-limits whose perils
 * include the loss type:
 *  - itemized loss → the matching damaged items' share of the loss (keyword in the item's description or category);
 *    each item counts toward the first sub-limit it matches only. On a personal-property coverage, structure/vehicle
 *    items (the forced door of a burglary) are not Coverage C property and take no share. Intake splits an
 *    unallocated total evenly across items, so for mixed losses the split is an estimate a reviewer can correct;
 *  - not itemized (only the intake placeholder) → the whole loss when the narrative mentions the category's keywords.
 */
export function specialLimitExposure(
  coverage: Pick<Coverage, "specialLimits"> & Partial<Pick<Coverage, "code" | "name">>,
  input: SpecialLimitInput,
): { limit: SpecialLimit; subjectLossCents: Cents }[] {
  const applicable = (coverage.specialLimits ?? []).filter((s) => s.perils.includes(input.lossType) && s.limitCents >= 0);
  if (applicable.length === 0) return [];
  const loss = safeCents(input.lossCents);
  const named = namedItems(input.damagedItems, input.policy);
  const items = isContentsCoverage(coverage) ? named.filter((i) => !NON_CONTENTS_CATEGORIES.has(i.category)) : named;
  const matches = (s: SpecialLimit, text: string) => s.keywords.some((k) => keywordMentioned(text, k));
  if (items.length > 0) {
    const considered = items.reduce((sum, i) => sum + safeCents(i.estimatedCents), 0);
    const subject = new Map<SpecialLimit, Cents>();
    for (const item of items) {
      const s = applicable.find((x) => matches(x, `${item.description} ${item.category}`));
      if (s) subject.set(s, (subject.get(s) ?? 0) + safeCents(item.estimatedCents));
    }
    // Shares of the loss carried under this coverage (item amounts may include structure items it does not cover).
    const share = (cents: Cents) => (considered > 0 ? Math.round((loss * cents) / considered) : 0);
    return [...subject].map(([limit, cents]) => ({ limit, subjectLossCents: Math.min(share(cents), loss) }));
  }
  const s = applicable.find((x) => matches(x, input.narrative));
  return s ? [{ limit: s, subjectLossCents: loss }] : [];
}

/**
 * Payout = min(max(0, loss − deductible), limit of liability), where the limit of liability is the coverage limit
 * and, for property in a special-limit category, (loss − subjectLoss) + specialLimit — ISO HO-3 Coverage C: the
 * special limit "is the total limit for each loss for all property in that category", and the deductible applies
 * subject to the applicable limit. A sub-limit is recorded as applied only when it actually lowered the payout.
 */
export function payoutBreakdown(
  lossCents: Cents,
  coverage: Pick<Coverage, "limitCents" | "deductibleCents"> & Partial<Pick<Coverage, "specialLimits" | "code" | "name">>,
  exposure: SpecialLimitInput | undefined = undefined,
): PayoutBreakdown {
  const loss = safeCents(lossCents);
  const limit = safeCents(coverage.limitCents);
  const deductible = safeCents(coverage.deductibleCents);
  const net = Math.max(0, loss - deductible);
  const exposures = exposure ? specialLimitExposure(coverage, { ...exposure, lossCents: loss }).filter((e) => e.subjectLossCents > e.limit.limitCents) : [];
  const subject = exposures.reduce((sum, e) => sum + e.subjectLossCents, 0);
  const subLimited = loss - subject + exposures.reduce((sum, e) => sum + e.limit.limitCents, 0);
  const binds = exposures.length > 0 && subLimited < Math.min(net, limit);
  const limitOfLiability = binds ? subLimited : limit;
  const payout = Math.min(net, limitOfLiability);
  return {
    lossCents: loss,
    limitCents: limit,
    deductibleCents: deductible,
    netOfDeductibleCents: net,
    limitOfLiabilityCents: limitOfLiability,
    payoutCents: payout,
    limitApplied: !binds && net > limit,
    specialLimitsApplied: binds
      ? exposures.map((e) => ({ category: e.limit.category, description: e.limit.description, limitCents: e.limit.limitCents, subjectLossCents: e.subjectLossCents }))
      : [],
  };
}

/* ───────────────────────────── Exclusions ───────────────────────────── */

const FORM_NAMES: Record<LineOfBusiness, string> = {
  auto: "Personal Auto Policy",
  homeowners: "Homeowners Policy (HO-3)",
  renters: "Renters Policy (HO-4)",
  commercial_property: "Commercial Property Coverage Form",
};

/** Citation for a denial because the loss is outside the policy period (MDL-902 §7A needs a specific provision). */
export function policyPeriodProvision(lineOfBusiness: LineOfBusiness): string {
  return lineOfBusiness === "auto"
    ? "Personal Auto Policy — Policy Period and Territory (loss outside the policy period)"
    : `${FORM_NAMES[lineOfBusiness]} — Policy Period (loss outside the policy period)`;
}

/** Citation for a denial because no purchased coverage responds to the peril. */
export function insuringAgreementProvision(lineOfBusiness: LineOfBusiness, lossType: string): string {
  const peril = isLossType(lossType) ? LOSS_TYPE_LABELS[lossType].toLowerCase() : lossType;
  return `${FORM_NAMES[lineOfBusiness]} — Insuring Agreement (no purchased coverage responds to the ${peril} peril)`;
}

const NEGATION_TAIL_RE = /\b(?:no|not|never|without|wasn'?t|isn'?t|weren'?t|wasnt|isnt)\b(?:\s+[\w'-]+){0,2}\s*$/;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whole-word (plural-tolerant) trigger match that ignores negated mentions ("there was no flood").
 * Whole words on purpose: a burst pipe that "flooded the kitchen" is not the surface-water flood exclusion —
 * colloquial verb forms are left to the LLM/human to raise rather than auto-denying on a keyword.
 */
export function triggerMentioned(text: string, trigger: string): boolean {
  const t = trigger.trim().toLowerCase();
  if (!t) return false;
  const lower = text.toLowerCase();
  const re = new RegExp(`\\b${escapeRegExp(t).replace(/\s+/g, "\\s+")}s?\\b`, "g");
  for (const m of lower.matchAll(re)) {
    const idx = m.index ?? 0;
    const clauseStart = Math.max(lower.lastIndexOf(".", idx), lower.lastIndexOf(",", idx), lower.lastIndexOf(";", idx));
    const before = lower.slice(Math.max(clauseStart + 1, idx - 30), idx);
    if (!NEGATION_TAIL_RE.test(before)) return true;
  }
  return false;
}

/**
 * Peril domain an exclusion speaks to, inferred from its own wording (water exclusions → water_damage).
 * Exclusions without a peril domain (wear and tear, racing) apply to every loss type.
 */
export function exclusionDomain(exclusion: PolicyExclusion): string | undefined {
  const domain = classifyLossType(`${exclusion.provision}. ${exclusion.description}`);
  return domain === "other" ? undefined : domain;
}

/**
 * Loss types also screened against another peril domain's exclusions. Storm losses are screened against the water
 * exclusions: flood, surface water and storm surge are excluded even when wind drove the water (the HO-3 water
 * exclusion applies regardless of any other cause or event contributing concurrently or in any sequence). The
 * wind damage itself may still be covered — a denial recommendation always goes to a person, who can apportion.
 */
const ALSO_SCREENED_DOMAINS: Readonly<Record<string, readonly string[]>> = { wind_hail: ["water_damage"] };

function exclusionAppliesToLoss(domain: string | undefined, lossType: string | undefined): boolean {
  if (!domain || !lossType || domain === lossType) return true;
  return (ALSO_SCREENED_DOMAINS[lossType] ?? []).includes(domain);
}

/**
 * Exclusions worded "damage due and confined to …" (PAP Part D wear and tear / mechanical breakdown) remove only the
 * damage confined to that cause. When the cause leads to a loss by an identified peril — a mechanical failure that
 * ends in a collision — the resulting loss is still covered, so the trigger words describe the cause, not the loss.
 */
export function isConfinedExclusion(exclusion: Pick<PolicyExclusion, "description">): boolean {
  return /\bdue and confined to\b/i.test(exclusion.description);
}

export interface ExclusionScreen {
  triggered: TriggeredExclusion[];
  /** Exclusions considered and found not to apply, with why (for the claim-file rationale). */
  notes: string[];
}

/** Policy exclusions triggered by the narrative (or by the loss type itself), scoped to the exclusion's peril domain. */
export function screenExclusions(policy: Policy, text: string, lossType?: string): ExclusionScreen {
  const triggered: TriggeredExclusion[] = [];
  const notes: string[] = [];
  for (const exclusion of policy.exclusions) {
    if (!exclusionAppliesToLoss(exclusionDomain(exclusion), lossType)) continue;
    const hit = exclusion.triggers.find((t) => (lossType !== undefined && t.trim().toLowerCase() === lossType) || triggerMentioned(text, t));
    if (!hit) continue;
    if (isConfinedExclusion(exclusion) && lossType && lossType !== "other" && hit.trim().toLowerCase() !== lossType) {
      const peril = isLossType(lossType) ? LOSS_TYPE_LABELS[lossType].toLowerCase() : lossType;
      notes.push(
        `${exclusion.provision} considered: the narrative mentions "${hit}" as the cause, but the exclusion removes only damage due and confined to it — the resulting ${peril} loss is not excluded (confirm the estimate claims no repair of the ${hit} itself)`,
      );
      continue;
    }
    triggered.push({ provision: exclusion.provision, reason: `Loss description references "${hit}": ${exclusion.description}` });
  }
  return { triggered, notes };
}

export function findExclusions(policy: Policy, text: string, lossType?: string): TriggeredExclusion[] {
  return screenExclusions(policy, text, lossType).triggered;
}

/* ───────────────────────────── Documents & proofs of loss ───────────────────────────── */

/**
 * Properly executed proofs of loss (starts the MDL-902 §7A 21-day clock): a signed proof-of-loss form, or — for
 * physical damage — a repair estimate together with photos of the damage.
 */
export function proofOfLossComplete(submission: Pick<FnolSubmission, "attachments">, intake: Pick<IntakeResult, "lossType">): boolean {
  if (hasAttachment(submission, "proof_of_loss")) return true;
  return isPhysicalDamage(intake.lossType) && hasAttachment(submission, "estimate", "invoice") && hasAttachment(submission, "photo");
}

function proofOfLossDetail(submission: Pick<FnolSubmission, "attachments">, intake: Pick<IntakeResult, "lossType">): string {
  if (hasAttachment(submission, "proof_of_loss")) return "Signed proof of loss on file";
  if (proofOfLossComplete(submission, intake)) return "Repair estimate and damage photos on file — accepted as proofs of loss for physical damage";
  return "Proofs of loss not yet received";
}

/** Relative gap between two amounts, 0 when either is missing. */
export function amountDiscrepancy(a: Cents, b: Cents): number {
  if (a <= 0 || b <= 0) return 0;
  return Math.abs(a - b) / Math.max(a, b);
}

/** A loss figure stated somewhere in the FNOL other than the form's declared estimate. */
export interface StatedAmount {
  cents: Cents;
  approximate: boolean;
  /** "document" = written on an estimate/invoice attachment; "narrative" = in the claimant's description. */
  source: "document" | "narrative";
}

/** The figure written on the estimate/invoice attachments (their descriptions), if any. */
export function documentedAmount(submission: Pick<FnolSubmission, "attachments">): StatedAmount | undefined {
  const text = (submission.attachments ?? [])
    .filter((a) => a.kind === "estimate" || a.kind === "invoice")
    .map((a) => a.description ?? "")
    .filter((d) => d.trim() !== "")
    .join(". ");
  const found = text ? extractLossAmount(text) : undefined;
  return found ? { ...found, source: "document" } : undefined;
}

export function narrativeAmount(submission: Pick<FnolSubmission, "narrative">): StatedAmount | undefined {
  const found = extractLossAmount(submission.narrative);
  return found ? { ...found, source: "narrative" } : undefined;
}

export interface AmountConflict {
  /** The amount the claim is carried at (the form's declared estimate, else the narrative figure). */
  claimedCents: Cents;
  claimedSource: "form" | "narrative";
  other: StatedAmount;
  gap: number;
}

/**
 * The largest disagreement beyond tolerance between the claimed amount and another figure in the FNOL: the form's
 * declared estimate vs the documented (attachment) figure and vs the narrative figure; with no declared estimate,
 * the narrative figure vs the documented one. Tolerance is 10%, or 25% when the other figure is hedged ("about").
 */
export function amountConflict(submission: Pick<FnolSubmission, "estimatedLossCents" | "narrative" | "attachments">): AmountConflict | undefined {
  const declared = safeCents(submission.estimatedLossCents ?? 0);
  const narrative = narrativeAmount(submission);
  const documented = documentedAmount(submission);
  const pairs: [Cents, "form" | "narrative", StatedAmount | undefined][] =
    declared > 0 ? [[declared, "form", documented], [declared, "form", narrative]] : narrative ? [[narrative.cents, "narrative", documented]] : [];
  let worst: AmountConflict | undefined;
  for (const [claimedCents, claimedSource, other] of pairs) {
    if (!other) continue;
    const gap = amountDiscrepancy(claimedCents, other.cents);
    if (gap <= (other.approximate ? AMOUNT_TOLERANCE_APPROXIMATE : AMOUNT_TOLERANCE)) continue;
    if (!worst || gap > worst.gap) worst = { claimedCents, claimedSource, other, gap };
  }
  return worst;
}

/**
 * The best-supported loss figure when the FNOL's amounts conflict: the amount written on an estimate/invoice
 * attachment, else a precise (not hedged) narrative figure stated as an estimate/quote/invoice/cost. Undefined when
 * nothing is clearly documented.
 */
export function supportedAmount(submission: Pick<FnolSubmission, "narrative" | "attachments">): StatedAmount | undefined {
  const documented = documentedAmount(submission);
  if (documented && !documented.approximate) return documented;
  const stated = parseMoneyFromNarrative(submission.narrative);
  return stated ?? documented;
}

function parseMoneyFromNarrative(narrative: string): StatedAmount | undefined {
  const found = extractLossAmount(narrative);
  if (!found || found.approximate) return undefined;
  // Only a figure the claimant attributes to a document or a price counts as "supported".
  return /\b(?:estimates?|estimated|quoted?|quotes|invoice|bill|receipt|appraisals?|appraised|costs?|priced?)\b/i.test(narrative) ? { ...found, source: "narrative" } : undefined;
}

/**
 * Loss basis for the payable amount. Normally the claimed loss. When the FNOL's amounts conflict (AMOUNT_MISMATCH)
 * and a figure is clearly documented, the payable amount is computed on the LOWER of the claimed and the documented
 * figure: the documented figure is never exceeded, and neither is what the claimant claimed. The claim is still
 * referred for investigation — this only keeps the "payable if substantiated" figure from resting on the higher,
 * unsupported number.
 */
export function payableLossBasis(intake: Pick<IntakeResult, "estimatedLossCents">, submission: FnolSubmission): { cents: Cents; supported?: StatedAmount; conflict?: AmountConflict } {
  const claimed = safeCents(intake.estimatedLossCents);
  const conflict = amountConflict(submission);
  if (!conflict) return { cents: claimed };
  const supported = supportedAmount(submission);
  if (!supported || supported.cents <= 0) return { cents: claimed, conflict };
  return { cents: Math.min(claimed, supported.cents), supported, conflict };
}

function hasPoliceReport(submission: FnolSubmission, intake: Pick<IntakeResult, "policeReportNumber">): boolean {
  return !!intake.policeReportNumber || hasAttachment(submission, "police_report");
}

export function documentChecks(submission: FnolSubmission, intake: IntakeResult, policy?: Policy): DocumentCheck[] {
  const checks: DocumentCheck[] = [];
  const add = (check: string, passed: boolean, detail: string) => checks.push({ check, passed, detail });

  add(
    "Policy located",
    !!policy,
    policy
      ? `Policy ${policy.policyNumber} (${policy.lineOfBusiness}, ${policy.state}) on file`
      : intake.policyNumber
        ? `Policy ${intake.policyNumber} not found in the policy book`
        : "No policy number provided and no policyholder match",
  );
  if (policy) {
    const holder = claimantMatchesHolder(intake.claimant, policy);
    add(
      "Claimant is the named insured",
      holder.matches,
      holder.basis === "name_and_phone"
        ? `Claimant matches the named insured (name spelled "${intake.claimant.name}", phone matches the policy)`
        : holder.matches
          ? "Claimant matches the named insured"
          : "Claimant differs from the named insured — confirm insurable interest",
    );
  }
  add("Date of loss established", !!intake.lossDate, intake.lossDate ? `Date of loss ${toDay(intake.lossDate)}` : "Date of loss not provided");
  add("Loss amount stated", intake.estimatedLossCents > 0, intake.estimatedLossCents > 0 ? `Claimed ${formatUsd(intake.estimatedLossCents)}` : "No loss amount stated");

  if (isPhysicalDamage(intake.lossType)) {
    const photos = (submission.attachments ?? []).filter((a) => a.kind === "photo").length;
    add("Damage photos", photos > 0, photos > 0 ? `${photos} photo(s) on file` : "No photos of the damage");
    const estimate = hasAttachment(submission, "estimate", "invoice");
    add("Repair estimate or invoice", estimate, estimate ? "Written estimate/invoice on file" : "No written estimate or invoice");
  }
  const policeOnFile = hasPoliceReport(submission, intake);
  const policeRequired = intake.lossType === "theft" || intake.lossType === "vandalism" || (intake.lossType === "collision" && intake.injuriesReported);
  if (policeRequired || policeOnFile) {
    add("Police report", policeOnFile, policeOnFile ? `Police report${intake.policeReportNumber ? ` ${intake.policeReportNumber}` : ""} on file` : "No police report on file");
  }
  if (intake.lossType === "theft") {
    const proof = hasOwnershipProof(submission);
    add("Proof of ownership", proof, proof ? "Receipts/ownership documentation on file" : "No receipts, appraisals or other proof of ownership");
  }
  // The claimed figure (declared on the form, else the narrative's) against every other figure stated in the FNOL.
  const declared = safeCents(submission.estimatedLossCents ?? 0);
  const narrative = narrativeAmount(submission);
  const documented = documentedAmount(submission);
  const claimed = declared > 0 ? { label: "Declared", cents: declared } : narrative ? { label: "Narrative", cents: narrative.cents } : undefined;
  const others = [documented, declared > 0 ? narrative : undefined].filter((x): x is StatedAmount => x !== undefined);
  if (claimed && others.length > 0) {
    const conflict = amountConflict(submission);
    const label = (a: StatedAmount) => `${a.source === "document" ? "estimate/invoice" : "narrative"} ${formatUsd(a.cents)}`;
    add(
      "Estimate consistent with narrative",
      !conflict,
      conflict
        ? `${conflict.claimedSource === "form" ? "Declared" : "Narrative"} ${formatUsd(conflict.claimedCents)} vs ${label(conflict.other)}`
        : `${claimed.label} ${formatUsd(claimed.cents)} matches the ${others.map(label).join(" and ")}`,
    );
  }
  add("Proofs of loss (MDL-902 §7A)", proofOfLossComplete(submission, intake), proofOfLossDetail(submission, intake));
  return checks;
}

/* ───────────────────────────── Fraud / risk indicators ───────────────────────────── */

export interface FraudSignalInput {
  policy?: Policy;
  submission: FnolSubmission;
  intake: IntakeResult;
  /** Back-compat shorthand for one open duplicate (DUPLICATE_OPEN_CLAIM) when `relatedClaims` is not supplied. */
  duplicateOfClaimId?: string;
  /** Earlier claims on the same policy and date of loss (see findRelatedClaims). */
  relatedClaims?: readonly RelatedClaim[];
}

export function earlyLossSignal(policy: Policy, lossDay: string | undefined): FraudSignal | undefined {
  const inception = toDay(policy.effectiveDate);
  if (!lossDay || !inception) return undefined;
  const days = daysBetween(inception, lossDay);
  if (days < 0 || days > EARLY_LOSS_WINDOW_DAYS) return undefined;
  return {
    code: "EARLY_LOSS_AFTER_INCEPTION",
    severity: days <= EARLY_LOSS_HIGH_SEVERITY_DAYS ? "high" : "medium",
    detail: `Loss on ${lossDay} occurred ${days} day(s) after the policy incepted on ${inception}`,
  };
}

export function noPoliceReportTheftSignal(submission: FnolSubmission, intake: IntakeResult): FraudSignal | undefined {
  if (intake.lossType !== "theft" || hasPoliceReport(submission, intake)) return undefined;
  const statedNotCalled = extractPoliceReport(submission.narrative).status === "not_filed";
  return {
    code: "NO_POLICE_REPORT_THEFT",
    severity: "medium",
    detail: statedNotCalled ? "Theft reported without a police report; claimant states police have not been contacted" : "Theft reported without a police report",
  };
}

export function claimFrequencySignal(policy: Policy, lossType: string, referenceDay: string | undefined): FraudSignal | undefined {
  if (!referenceDay) return undefined;
  const prior = policy.priorClaims.filter((c) => {
    const day = toDay(c.lossDate);
    if (!day || c.lossType !== lossType) return false;
    const age = daysBetween(day, referenceDay);
    return age >= 0 && age <= FREQUENCY_LOOKBACK_DAYS;
  });
  if (prior.length < FREQUENCY_MIN_PRIOR_CLAIMS) return undefined;
  const label = isLossType(lossType) ? LOSS_TYPE_LABELS[lossType].toLowerCase() : lossType;
  // Policy.priorClaims is the insured's loss history across policy terms and prior carriers, not just this policy.
  return {
    code: "HIGH_FREQUENCY",
    severity: "high",
    detail: `${prior.length} prior ${label} claims by this insured in the last 24 months (${prior.map((c) => c.claimNumber).join(", ")})`,
  };
}

export function noForcedEntrySignal(narrative: string, lossType: string): FraudSignal | undefined {
  if (lossType !== "theft" || !statesNoForcedEntry(narrative)) return undefined;
  return { code: "NO_FORCED_ENTRY", severity: "medium", detail: "Theft narrative states there was no sign of forced entry" };
}

export function highValueNoReceiptsSignal(submission: FnolSubmission, intake: IntakeResult): FraudSignal | undefined {
  if (intake.estimatedLossCents < HIGH_VALUE_CENTS || hasOwnershipProof(submission)) return undefined;
  if (intake.lossType !== "theft" && !statesNoReceipts(submission.narrative)) return undefined;
  return {
    code: "HIGH_VALUE_NO_RECEIPTS",
    severity: "medium",
    detail: `${formatUsd(intake.estimatedLossCents)} claimed with no receipts or other ownership documentation on file`,
  };
}

export function lossAfterNotificationSignal(lossDay: string | undefined, receivedAt: string): FraudSignal | undefined {
  const received = toDay(receivedAt);
  if (!lossDay || !received || lossDay <= received) return undefined;
  return { code: "LOSS_AFTER_NOTIFICATION", severity: "high", detail: `Reported date of loss ${lossDay} is after the claim was received on ${received}` };
}

/**
 * The FNOL states conflicting loss amounts (see amountConflict). Medium below a 50% gap, high at or above. Any
 * AMOUNT_MISMATCH refers the claim for investigation: which figure is real must be settled before payment.
 */
export function amountMismatchSignal(submission: FnolSubmission): FraudSignal | undefined {
  const conflict = amountConflict(submission);
  if (!conflict) return undefined;
  const claimed = conflict.claimedSource === "form" ? `Declared estimate ${formatUsd(conflict.claimedCents)}` : `Narrative figure ${formatUsd(conflict.claimedCents)}`;
  const other = conflict.other.source === "document" ? `the estimate/invoice figure ${formatUsd(conflict.other.cents)}` : `the narrative figure ${formatUsd(conflict.other.cents)}`;
  return {
    code: "AMOUNT_MISMATCH",
    severity: conflict.gap >= AMOUNT_MISMATCH_HIGH ? "high" : "medium",
    detail: `${claimed} differs from ${other} by ${Math.round(conflict.gap * 100)}%`,
  };
}

/** Back-compat: an open earlier claim for the same loss, by id only. */
export function duplicateClaimSignal(duplicateOfClaimId: string | undefined): FraudSignal | undefined {
  if (!duplicateOfClaimId) return undefined;
  return { code: "DUPLICATE_OPEN_CLAIM", severity: "high", detail: `An open claim (${duplicateOfClaimId}) exists for the same policy, date of loss and loss type` };
}

/** How an earlier claim on the same policy and loss day relates to this one. */
export type RelatedClaimKind = "paid" | "open" | "denied" | "same_day_other_peril";

export interface RelatedClaim {
  claimId: string;
  kind: RelatedClaimKind;
  status: ClaimRecord["status"];
  lossType: string;
  /** What was decided or paid on it, when anything was. */
  paidCents?: Cents;
  createdAt: string;
}

const RELATED_KIND_ORDER: readonly RelatedClaimKind[] = ["paid", "open", "denied", "same_day_other_peril"];

function ids(claims: readonly RelatedClaim[]): string {
  return claims.map((c) => c.claimId).join(", ");
}

/**
 * Indicators from earlier claims on the same policy and date of loss (any status):
 *  - DUPLICATE_PAID_CLAIM (high): the same loss type was already approved or paid — paying again double-pays one loss;
 *  - DUPLICATE_OPEN_CLAIM (high): the same loss type is still open — merge before paying either;
 *  - REFILED_AFTER_DENIAL (medium): the same loss type was denied — a refile needs the new facts identified;
 *  - POSSIBLE_SPLIT_CLAIM (medium): a different loss type on the same day — possibly one occurrence split into
 *    several smaller claims (e.g. to stay under the straight-through limit).
 */
export function relatedClaimSignals(related: readonly RelatedClaim[]): FraudSignal[] {
  const by = (kind: RelatedClaimKind) => related.filter((c) => c.kind === kind);
  const out: FraudSignal[] = [];
  const paid = by("paid");
  if (paid.length) {
    const amount = paid.reduce((sum, c) => sum + (c.paidCents ?? 0), 0);
    out.push({
      code: "DUPLICATE_PAID_CLAIM",
      severity: "high",
      detail: `An earlier claim for the same policy, date of loss and loss type was already approved or paid (${ids(paid)}${amount > 0 ? `; ${formatUsd(amount)}` : ""}) — confirm this is not the same loss before paying again`,
    });
  }
  const open = by("open");
  if (open.length) out.push({ code: "DUPLICATE_OPEN_CLAIM", severity: "high", detail: `An open claim (${ids(open)}) exists for the same policy, date of loss and loss type` });
  const denied = by("denied");
  if (denied.length) {
    out.push({ code: "REFILED_AFTER_DENIAL", severity: "medium", detail: `The same loss (policy, date of loss and loss type) was previously denied (${ids(denied)}) — identify what is new before deciding the refiled claim` });
  }
  const split = by("same_day_other_peril");
  if (split.length) {
    const types = [...new Set(split.map((c) => (isLossType(c.lossType) ? LOSS_TYPE_LABELS[c.lossType].toLowerCase() : c.lossType)))].join(", ");
    out.push({
      code: "POSSIBLE_SPLIT_CLAIM",
      severity: "medium",
      detail: `Another claim on this policy has the same date of loss with a different loss type (${ids(split)}: ${types}) — confirm these are separate occurrences, not one loss split across claims`,
    });
  }
  return out;
}

/** Every claimant-supplied text field of the FNOL, in one string (newline-separated) for injection screening. */
export function submissionText(submission: FnolSubmission): string {
  const parts = [
    submission.narrative,
    submission.claimantName,
    submission.lossLocation,
    submission.policyNumber,
    ...(submission.attachments ?? []).flatMap((a) => [a.name, a.description]),
  ];
  return parts.filter((p): p is string => typeof p === "string" && p.trim() !== "").join("\n");
}

/**
 * Submission text that tries to instruct the claims system (see src/core/guardrails.ts). High severity on purpose:
 * it forces investigate → human review, so a claimant cannot talk the pipeline into straight-through payment even
 * if a model were persuaded. The detail names the pattern categories only — never the hostile text itself, which
 * would otherwise be re-fed to downstream prompts.
 */
export function promptInjectionSignal(submission: FnolSubmission): FraudSignal | undefined {
  const detection = detectPromptInjection(submissionText(submission));
  if (!detection.flagged) return undefined;
  return {
    code: "PROMPT_INJECTION_ATTEMPT",
    severity: "high",
    detail: `Submission text contains instructions aimed at the claims system (${describeInjectionMatches(detection.matches)}; score ${detection.score.toFixed(2)}) — treated as untrusted data and referred for human review`,
  };
}

/** All rule-based indicators, in a stable order. Indicators justify investigation; they are not findings of fraud. */
export function fraudSignals(input: FraudSignalInput): FraudSignal[] {
  const { policy, submission, intake } = input;
  const lossDay = toDay(intake.lossDate);
  const candidates = [
    policy ? earlyLossSignal(policy, lossDay) : undefined,
    noPoliceReportTheftSignal(submission, intake),
    policy ? claimFrequencySignal(policy, intake.lossType, lossDay ?? toDay(submission.receivedAt)) : undefined,
    noForcedEntrySignal(submission.narrative, intake.lossType),
    highValueNoReceiptsSignal(submission, intake),
    lossAfterNotificationSignal(lossDay, submission.receivedAt),
    amountMismatchSignal(submission),
    ...(input.relatedClaims ? relatedClaimSignals(input.relatedClaims) : [duplicateClaimSignal(input.duplicateOfClaimId)]),
    promptInjectionSignal(submission),
  ];
  return candidates.filter((s): s is FraudSignal => s !== undefined);
}

/** Severity-weighted sum of indicators, capped at 1. */
export function fraudScore(signals: readonly FraudSignal[]): number {
  return round2(Math.min(1, signals.reduce((sum, s) => sum + (SEVERITY_WEIGHTS[s.severity] ?? 0), 0)));
}

/* ───────────────────────────── Duplicate detection ───────────────────────────── */

/**
 * Where an earlier claim stands. Approved/paid — or closed on an approval — counts as "paid"; denied — or closed on
 * a denial — as "denied"; everything else (received … awaiting review, info requested, failed) as "open". A closed
 * claim with no decision on file is treated as paid: the conservative reading for a possible double payment.
 */
function relatedKind(c: ClaimRecord): Exclude<RelatedClaimKind, "same_day_other_peril"> {
  if (c.decision?.outcome === "denied" || c.status === "denied") return "denied";
  if (c.decision?.outcome === "approved" || c.status === "approved" || c.status === "paid" || c.status === "closed" || c.payment) return "paid";
  return "open";
}

/**
 * Every EARLIER claim on the same policy with the same date of loss, whatever its status — a paid or closed claim
 * is exactly the one a second payment would duplicate. Same loss type → paid / open / denied; a different loss type
 * on the same day → same_day_other_peril (possible split). Only earlier claims count, so re-verifying the original
 * never flags it as a duplicate of the copy. Sorted by kind (paid first), then age.
 */
export async function findRelatedClaims(db: Database, claim: ClaimRecord): Promise<RelatedClaim[]> {
  const intake = claim.intake;
  const policyNumber = intake?.policyNumber?.trim().toUpperCase();
  const lossDay = toDay(intake?.lossDate);
  if (!intake || !policyNumber || !lossDay) return [];
  const isEarlier = (c: ClaimRecord) => c.createdAt < claim.createdAt || (c.createdAt === claim.createdAt && c.id < claim.id);
  const related: RelatedClaim[] = [];
  for (const c of await db.collection<ClaimRecord>("claims").list()) {
    if (c.id === claim.id || !isEarlier(c) || !c.intake) continue;
    if (c.intake.policyNumber?.trim().toUpperCase() !== policyNumber || toDay(c.intake.lossDate) !== lossDay) continue;
    const kind: RelatedClaimKind = c.intake.lossType === intake.lossType ? relatedKind(c) : "same_day_other_peril";
    const paidCents = c.payment?.amountCents ?? (c.decision?.outcome === "approved" ? c.decision.payoutCents : undefined);
    related.push({ claimId: c.id, kind, status: c.status, lossType: c.intake.lossType, createdAt: c.createdAt, ...(paidCents !== undefined ? { paidCents } : {}) });
  }
  return related.sort((a, b) => RELATED_KIND_ORDER.indexOf(a.kind) - RELATED_KIND_ORDER.indexOf(b.kind) || a.createdAt.localeCompare(b.createdAt) || a.claimId.localeCompare(b.claimId));
}

/** The earlier claim this one most likely duplicates (same policy, loss day and loss type; paid first, then open, then denied). */
export function duplicateOf(related: readonly RelatedClaim[]): string | undefined {
  return related.find((c) => c.kind !== "same_day_other_peril")?.claimId;
}

/** The earlier claim (any status) this one duplicates, or undefined. See findRelatedClaims. */
export async function detectDuplicate(db: Database, claim: ClaimRecord): Promise<string | undefined> {
  return duplicateOf(await findRelatedClaims(db, claim));
}

/* ───────────────────────────── Recommendation ───────────────────────────── */

export interface RuleInput {
  policy?: Policy;
  submission: FnolSubmission;
  intake: IntakeResult;
  /** Back-compat: the id of an open duplicate when `relatedClaims` is not supplied. */
  duplicateOfClaimId?: string;
  /** Earlier claims on the same policy and date of loss (findRelatedClaims). */
  relatedClaims?: readonly RelatedClaim[];
}

export interface RuleFindings {
  policyFound: boolean;
  inForce: InForceCheck;
  coverage?: Coverage;
  /** Present whenever a coverage part responds, even if the claim is not payable (shows the math). */
  payout?: PayoutBreakdown;
  /**
   * The loss amount the payout is computed on: the claimed loss, or — when the FNOL's figures conflict and one is
   * clearly documented — the lower of the claimed and documented figures (see payableLossBasis).
   */
  lossBasis: { cents: Cents; claimedCents: Cents; supported?: StatedAmount };
  covered: boolean;
  /** Policy exclusions that apply, plus the policy-period / insuring-agreement provision when denying on those grounds. */
  exclusionsTriggered: TriggeredExclusion[];
  /** Exclusions considered and found not to apply (e.g. a "due and confined to" exclusion on a resulting collision). */
  exclusionNotes: string[];
  documentChecks: DocumentCheck[];
  proofOfLossComplete: boolean;
  fraudSignals: FraudSignal[];
  fraudScore: number;
  duplicateOfClaimId?: string;
  relatedClaims: RelatedClaim[];
  recommendation: Recommendation;
  /** Why the rules reached the recommendation; the first entry is the primary reason. */
  reasons: string[];
  confidence: number;
  /**
   * Set when a coverage part responds and the loss is covered, but no first-party amount is payable to this claimant
   * (a third party: thirdPartyPaymentWithheld). recommendedPayoutCents is then 0; `payout` still shows the insured's
   * arithmetic for reference.
   */
  paymentWithheld?: string;
  recommendedPayoutCents: Cents;
  recommendedReserveCents: Cents;
}

export function hasHighSeveritySignal(signals: readonly FraudSignal[]): boolean {
  return signals.some((s) => s.severity === "high");
}

/** Indicators that, by themselves, require investigation: any high-severity signal or an aggregate score ≥ 0.5. */
export function requiresInvestigation(signals: readonly FraudSignal[], score: number): boolean {
  return hasHighSeveritySignal(signals) || score >= INVESTIGATE_FRAUD_SCORE;
}

/**
 * Duties After Loss on a theft (HO-3/HO-4 Section I Conditions; PAP Part F "notify the police promptly if your
 * covered auto or any of its equipment is stolen"): the police must be notified and ownership/value documented.
 * Unmet duties are not a reason to deny on intake — the claim is pended (investigate) until they are met.
 */
export function theftDutiesOutstanding(submission: FnolSubmission, intake: Pick<IntakeResult, "lossType" | "policeReportNumber">): string[] {
  if (intake.lossType !== "theft") return [];
  const out: string[] = [];
  if (!hasPoliceReport(submission, intake)) out.push("no police report on file");
  if (!hasOwnershipProof(submission)) out.push("no proof of ownership (receipts, appraisals, photos or serial numbers)");
  return out;
}

/**
 * First-party coverage (Collision, Comprehensive, Coverage A/C) pays the insured. A claimant who is not the named
 * insured — a third party claiming against our insured, or a name that does not match the policy — is a liability
 * claim or an insurable-interest question, not a first-party payment: investigate (never approve, never deny on
 * intake). Returns the reason, or undefined when the claimant is the insured.
 */
export function claimantIsNotTheInsured(intake: Pick<IntakeResult, "claimant">, docs: readonly DocumentCheck[]): string | undefined {
  if (intake.claimant.role === "third_party") return THIRD_PARTY_CLAIM_REASON;
  const failed = docs.find((d) => !d.passed && /named insured/i.test(d.check));
  return failed ? `Named-insured check failed (${failed.detail}) — confirm insurable interest before any payment` : undefined;
}

export const THIRD_PARTY_CLAIM_REASON =
  "Claimant is a third party, not the named insured — a third-party claim is decided under liability coverage once liability is established, not paid under the insured's first-party coverage";

/**
 * Why no first-party amount is payable to this claimant although a coverage part responds: the claimant is a third
 * party. The insured's Collision / Comprehensive / Coverage A-C pays the insured; a third party's claim is a liability
 * claim, and this proof of concept models first-party coverage only (the synthetic policies carry no liability
 * coverage), so it sets no amount for it. Undefined for an insured claimant (a name mismatch that is not a third-party
 * role stays an insurable-interest question: the amount stands, the gate refers it to a person).
 */
export function thirdPartyPaymentWithheld(intake: Pick<IntakeResult, "claimant">, coverage?: Pick<Coverage, "name">): string | undefined {
  if (intake.claimant.role !== "third_party") return undefined;
  const reference = coverage ? ` (the ${coverage.name} arithmetic is the insured's, shown for reference only)` : "";
  return `No first-party amount is payable to a third-party claimant${reference}: a third-party claim is decided under the insured's liability coverage once liability is established, and this proof of concept models first-party coverage only, so it sets no amount`;
}

/** The days a loss with no exact date could have fallen on, from the narrative's time frame ("sometime last week"). */
export function lossDateWindow(submission: Pick<FnolSubmission, "narrative" | "receivedAt">, intake: Pick<IntakeResult, "lossDate">): LossDateWindow | undefined {
  if (intake.lossDate) return undefined;
  const extracted = extractLossDate(submission.narrative, submission.receivedAt);
  return extracted.window ? { ...extracted.window, evidence: extracted.evidence } : undefined;
}

/** Evaluates every rule and derives the rules-only recommendation. Pure. */
export function evaluateClaim(input: RuleInput): RuleFindings {
  const { policy, submission, intake } = input;
  const relatedClaims = [...(input.relatedClaims ?? [])];
  const duplicateOfClaimId = input.relatedClaims ? duplicateOf(relatedClaims) : input.duplicateOfClaimId;
  const inForce: InForceCheck = policy
    ? inForceAt(policy, intake.lossDate, lossDateWindow(submission, intake))
    : { inForce: false, determinate: false, basis: "no_policy", detail: "No policy matched — policy period cannot be checked" };
  const coverage = policy ? matchCoverage(policy, intake.lossType, { preferContents: prefersContentsCoverage(intake) }) : undefined;
  const exclusionScreen = policy ? screenExclusions(policy, submission.narrative, intake.lossType) : { triggered: [], notes: [] };
  const policyExclusions = exclusionScreen.triggered;
  const basisOfLoss = payableLossBasis(intake, submission);
  const payout = coverage
    ? payoutBreakdown(basisOfLoss.cents, coverage, { lossType: intake.lossType, lossCents: basisOfLoss.cents, damagedItems: intake.damagedItems, narrative: submission.narrative, policy })
    : undefined;
  const covered = !!policy && inForce.inForce && !!coverage && policyExclusions.length === 0;
  const signals = fraudSignals({ ...input, relatedClaims: input.relatedClaims });
  const score = fraudScore(signals);
  const docs = documentChecks(submission, intake, policy);
  const pol = proofOfLossComplete(submission, intake);
  const peril = isLossType(intake.lossType) ? LOSS_TYPE_LABELS[intake.lossType].toLowerCase() : intake.lossType;
  const mismatch = signals.find((s) => s.code === "AMOUNT_MISMATCH");
  const theftDuties = theftDutiesOutstanding(submission, intake);
  const notInsured = claimantIsNotTheInsured(intake, docs);

  const basis: TriggeredExclusion[] = [];
  const reasons: string[] = [];
  let recommendation: Recommendation;
  let confidence: number;

  if (!policy) {
    recommendation = "investigate";
    reasons.push("No policy could be matched to the claim — identify the policy before adjudicating");
    confidence = 0.7;
  } else if (!inForce.determinate) {
    recommendation = "investigate";
    reasons.push(inForce.detail);
    confidence = 0.7;
  } else if (!inForce.inForce) {
    recommendation = "deny";
    basis.push({ provision: policyPeriodProvision(policy.lineOfBusiness), reason: inForce.detail });
    reasons.push(inForce.detail);
    confidence = 0.95;
  } else if (!coverage) {
    recommendation = "deny";
    const reason = `No coverage part on policy ${policy.policyNumber} responds to the ${peril} peril (coverages: ${policy.coverages.map((c) => c.code).join(", ") || "none"})`;
    basis.push({ provision: insuringAgreementProvision(policy.lineOfBusiness, intake.lossType), reason });
    reasons.push(reason);
    confidence = 0.9;
  } else if (policyExclusions.length > 0) {
    recommendation = "deny";
    reasons.push(`Exclusion applies: ${policyExclusions.map((e) => e.provision).join("; ")}`);
    // Keyword-triggered exclusions deserve a reviewer's eye even when the rule is clear.
    confidence = 0.75;
  } else if (requiresInvestigation(signals, score)) {
    recommendation = "investigate";
    const high = signals.filter((s) => s.severity === "high").map((s) => s.code);
    if (high.length) reasons.push(`High-severity indicator(s): ${high.join(", ")}`);
    if (score >= INVESTIGATE_FRAUD_SCORE) reasons.push(`Indicator score ${score.toFixed(2)} ≥ ${INVESTIGATE_FRAUD_SCORE.toFixed(2)}`);
    confidence = round2(clamp(0.6 + 0.05 * signals.length, 0.6, 0.9));
  } else if (notInsured) {
    recommendation = "investigate";
    reasons.push(notInsured);
    confidence = 0.75;
  } else if (mismatch) {
    recommendation = "investigate";
    reasons.push(`Conflicting loss amounts (AMOUNT_MISMATCH) — establish the supported figure before payment: ${mismatch.detail}`);
    confidence = 0.75;
  } else if (theftDuties.length > 0) {
    recommendation = "investigate";
    reasons.push(`Duties After Loss (theft) not yet met: ${theftDuties.join("; ")} — pend for them before payment`);
    confidence = 0.75;
  } else if (intake.estimatedLossCents <= 0) {
    recommendation = "investigate";
    reasons.push("No loss amount stated — obtain an estimate or inventory before setting payment");
    confidence = 0.7;
  } else {
    recommendation = "approve";
    reasons.push(`Covered ${peril} loss under ${coverage.name} (${coverage.code}); payable ${formatUsd(payout?.payoutCents ?? 0)}`);
    const failedDocs = docs.filter((d) => !d.passed).length;
    confidence = round2(clamp(0.95 - 0.05 * failedDocs - 0.5 * score - (intake.confidence < 0.7 ? 0.1 : 0), 0.5, 0.97));
  }

  // A third-party claimant is never paid under the insured's first-party coverage (code owns the number: $0, not the
  // model). Every covered third-party claim is referred (the notInsured branch, or an earlier investigate branch), so
  // the reason is added to whichever reasons the referral carries.
  const paymentWithheld = covered ? thirdPartyPaymentWithheld(intake, coverage) : undefined;
  if (paymentWithheld) reasons.push(paymentWithheld);
  const recommendedPayoutCents = covered && !paymentWithheld ? (payout?.payoutCents ?? 0) : 0;
  return {
    policyFound: !!policy,
    inForce,
    coverage,
    payout,
    lossBasis: { cents: basisOfLoss.cents, claimedCents: safeCents(intake.estimatedLossCents), ...(basisOfLoss.supported && basisOfLoss.cents !== safeCents(intake.estimatedLossCents) ? { supported: basisOfLoss.supported } : {}) },
    covered,
    exclusionsTriggered: [...basis, ...policyExclusions],
    exclusionNotes: exclusionScreen.notes,
    documentChecks: docs,
    proofOfLossComplete: pol,
    fraudSignals: signals,
    fraudScore: score,
    duplicateOfClaimId,
    relatedClaims,
    recommendation,
    reasons,
    confidence,
    ...(paymentWithheld ? { paymentWithheld } : {}),
    recommendedPayoutCents,
    // Case reserve = probable ultimate payment on the facts as known; nothing is reserved for a claim the rules deny,
    // nor a first-party reserve for a third party's claim (no liability exposure is modelled).
    recommendedReserveCents: recommendedPayoutCents,
  };
}
