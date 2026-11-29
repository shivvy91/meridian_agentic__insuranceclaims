/**
 * Submission (intake) agent — owns the `intake` step of the Process Charter.
 *
 * Turns a first notice of loss into a structured IntakeResult:
 *   1. resolve the policy (form number → number quoted in the narrative → policyholder email/name);
 *   2. extract the claim with Claude (structured outputs) — or the deterministic engine in ./extract when offline;
 *   3. merge with precedence: structured FNOL form fields > LLM extraction > deterministic extraction;
 *   4. list concrete gaps the claimant must fill (these feed the §6D acknowledgment instructions);
 *   5. re-point the MDL-902 clocks at the policy's state once the jurisdiction is known.
 * Low completeness is allowed: the claim flows on and the human gate requests information.
 */
import { proofOfLossComplete } from "@/agents/verification/rules";
import type { PolicyRepository, StepHandler } from "@/core/agent";
import { type ScreenReason, screenModelText } from "@/core/guardrails";
import { MDL_902, rebaseJurisdiction } from "@/core/regulatory";
import type { DamagedItem, ExecutionMode, FnolSubmission, IntakeResult, LineOfBusiness, Policy } from "@/core/types";
import {
  allocateCents,
  claimantMatchesHolder,
  dayToIso,
  extractFnol,
  type FnolExtraction,
  hasAttachment,
  hasOwnershipProof,
  inferLineOfBusiness,
  isItemCategory,
  isLossType,
  isPhysicalDamage,
  isPlausibleEmail,
  isPlausiblePhone,
  type ItemCategory,
  LOSS_TYPE_LABELS,
  type LossType,
  parseMoneyMentions,
  toDay,
} from "./extract";
import { formatUsd } from "./format";
import { buildIntakePrompt, INTAKE_SYSTEM_PROMPT, type IntakeExtraction, IntakeExtractionSchema } from "./prompt";

export { INTAKE_SYSTEM_PROMPT, IntakeExtractionSchema, type IntakeExtraction } from "./prompt";

const MAX_ITEMS = 25;
const MAX_EXTRA_GAPS = 3;
/** Sanity ceiling for a single FNOL figure ($100M) — anything larger is a parsing/LLM error, not a claim. */
const MAX_CLAIM_CENTS = 10_000_000_000;

const round2 = (n: number) => Math.round(n * 100) / 100;
const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

function firstNonEmpty(...values: (string | undefined)[]): string | undefined {
  for (const v of values) {
    const t = v?.trim();
    if (t) return t;
  }
  return undefined;
}

function sanitizeCents(n: number | undefined): number {
  return n !== undefined && Number.isFinite(n) && n > 0 ? Math.min(MAX_CLAIM_CENTS, Math.round(n)) : 0;
}

/* ───────────────────────────── Policy resolution ───────────────────────────── */

export type PolicyResolutionMethod = "number" | "narrative_number" | "holder_email" | "holder_name" | "none";

export interface PolicyResolution {
  policy?: Policy;
  method: PolicyResolutionMethod;
  /** The number the claimant gave on the form, if any (kept even when it does not resolve). */
  providedNumber?: string;
}

export interface PolicyHints {
  formNumber?: string;
  narrativeNumber?: string;
  email?: string;
  name?: string;
}

/** Policy number first (form, then one quoted in the narrative), else the policyholder lookup by email/name. */
export async function resolvePolicy(repo: PolicyRepository, hints: PolicyHints): Promise<PolicyResolution> {
  const providedNumber = firstNonEmpty(hints.formNumber);
  const tried = new Set<string>();
  for (const [candidate, method] of [
    [providedNumber, "number"],
    [firstNonEmpty(hints.narrativeNumber), "narrative_number"],
  ] as const) {
    if (!candidate || tried.has(candidate.toUpperCase())) continue;
    tried.add(candidate.toUpperCase());
    const policy = await repo.get(candidate);
    if (policy) return { policy, method, providedNumber };
  }
  const email = firstNonEmpty(hints.email);
  const name = firstNonEmpty(hints.name);
  if (email || name) {
    const policy = await repo.findByHolder({ email, name });
    if (policy) {
      const byEmail = !!email && policy.holderEmail.trim().toLowerCase() === email.toLowerCase();
      return { policy, method: byEmail ? "holder_email" : "holder_name", providedNumber };
    }
  }
  return { method: "none", providedNumber };
}

/* ───────────────────────────── Completeness ───────────────────────────── */

export interface IntakeAssessmentInput {
  submission: FnolSubmission;
  resolution: PolicyResolution;
  lossDate?: string;
  lossDateEvidence?: string;
  lossType: string;
  estimatedLossCents: number;
  policeReportNumber?: string;
  hasContact: boolean;
}

export interface IntakeAssessment {
  /** Claimant-facing requests, one per unmet requirement (used verbatim in the §6D acknowledgment letter). */
  missingInformation: string[];
  satisfied: number;
  total: number;
}

function policyRequirement(resolution: PolicyResolution): { ok: boolean; request: string } {
  const { method, providedNumber } = resolution;
  if (method === "number" || method === "narrative_number") return { ok: true, request: "" };
  const mismatch = providedNumber ? `the number provided (${providedNumber}) does not match our records` : "none was provided";
  if (method === "holder_email" || method === "holder_name") {
    const via = method === "holder_email" ? "email address" : "name";
    return { ok: false, request: `Policy number — ${mismatch}; we located a policy using the policyholder's ${via}, please confirm the policy number` };
  }
  return {
    ok: false,
    request: providedNumber
      ? `Policy number — ${mismatch}; please send the policy number or the name and address shown on the policy`
      : "Policy number, or the name and address shown on the policy",
  };
}

/** The adjudication checklist for this loss type; every unmet item becomes a concrete request to the claimant. */
export function assessIntake(input: IntakeAssessmentInput): IntakeAssessment {
  const s = input.submission;
  const requirements: { ok: boolean; request: string }[] = [
    policyRequirement(input.resolution),
    {
      ok: !!input.lossDate,
      request: input.lossDateEvidence
        ? `Date of loss — the report says "${input.lossDateEvidence}"; please give the exact date and approximate time the loss occurred`
        : "Date of loss — the exact date and approximate time the loss occurred",
    },
    { ok: input.estimatedLossCents > 0, request: "Estimated amount of the loss (repair estimate, invoice, or replacement cost)" },
    { ok: input.hasContact, request: "A phone number or email address where we can reach you" },
  ];
  if (isPhysicalDamage(input.lossType)) {
    requirements.push({ ok: hasAttachment(s, "photo"), request: "Photos of the damage" });
    requirements.push({ ok: hasAttachment(s, "estimate", "invoice"), request: "A written repair estimate or invoice" });
  }
  if (input.lossType === "theft" || input.lossType === "vandalism") {
    requirements.push({
      ok: !!input.policeReportNumber || hasAttachment(s, "police_report"),
      request: "Police report number (theft and vandalism losses must be reported to the police)",
    });
  }
  if (input.lossType === "theft") {
    requirements.push({ ok: hasOwnershipProof(s), request: "Proof of ownership for the stolen items (receipts, photos, serial numbers, or appraisals)" });
  }
  requirements.push({ ok: proofOfLossComplete(s, { lossType: input.lossType }), request: "Signed proof of loss form" });

  return {
    missingInformation: requirements.filter((r) => !r.ok).map((r) => r.request),
    satisfied: requirements.filter((r) => r.ok).length,
    total: requirements.length,
  };
}

/** Topics the deterministic checklist already covers — LLM "additional gaps" on these are dropped as duplicates. */
const CHECKLIST_TOPIC_RE =
  /\bpolicy number\b|\b(?:date|time|day) of (?:the )?loss\b|\bloss date\b|\bwhen (?:the|it|this)\b|\b(?:loss )?amount\b|\bestimates?\b|\bphotos?\b|\bpictures?\b|\bpolice\b|\breceipts?\b|\bproof of (?:ownership|purchase|loss)\b|\b(?:your|claimant'?s?) (?:phone|email|contact)\b|\bphone number\b|\bemail address\b/i;

export function filterAdditionalGaps(gaps: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const g of gaps) {
    const t = g.trim().replace(/\s+/g, " ").slice(0, 200);
    if (!t || CHECKLIST_TOPIC_RE.test(t) || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
    if (out.length >= MAX_EXTRA_GAPS) break;
  }
  return out;
}

/* ───────────────────────────── Merge helpers ───────────────────────────── */

const PREMISES_RE = /\b(?:house|home|apartment|apt|condo|basement|kitchen|bedroom|garage|yard|attic|residence)\b/i;
const NEAR_PREMISES_RE = /\b(?:outside|near|in front of|behind|across from)\s+(?:my|our|the)\s+(?:house|home|apartment|condo|building|residence)\b/i;

/** For property policies, a loss described at "the house"/"my apartment" is located at the insured premises. */
export function inferLossLocation(narrative: string, policy: Policy | undefined): string | undefined {
  if (!policy?.insuredAsset || policy.lineOfBusiness === "auto" || !PREMISES_RE.test(narrative)) return undefined;
  return NEAR_PREMISES_RE.test(narrative) ? `Near the insured premises (${policy.insuredAsset})` : `Insured premises (${policy.insuredAsset})`;
}

function normalizeLossDate(value: string | undefined): string | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  const day = toDay(v);
  return day ? dayToIso(day) : undefined;
}

function fallbackItem(lossType: LossType, lob: LineOfBusiness | undefined, policy: Policy | undefined): Omit<DamagedItem, "estimatedCents"> {
  const category: ItemCategory =
    lossType === "theft" || lob === "renters" ? "personal_property" : lob === "auto" ? "vehicle" : lob ? "dwelling" : "other";
  const description =
    lossType !== "theft" && policy?.insuredAsset ? policy.insuredAsset : `${LOSS_TYPE_LABELS[lossType]} loss — items not yet itemized`;
  return { description, category };
}

/**
 * Items from the LLM (else the deterministic extraction, else one placeholder), with the total loss allocated
 * across them in integer cents. Per-item figures are kept only when they already reconcile to the total;
 * otherwise the total is allocated proportionally to them (or evenly) so item amounts always sum to the claim.
 */
function mergeItems(
  llmItems: IntakeExtraction["damagedItems"],
  fallback: FnolExtraction["items"],
  totalCents: number,
  lossType: LossType,
  lob: LineOfBusiness | undefined,
  policy: Policy | undefined,
): DamagedItem[] {
  const seen = new Set<string>();
  const fromLlm: DamagedItem[] = [];
  for (const i of llmItems) {
    const description = i.description.trim().replace(/\s+/g, " ").slice(0, 120);
    const key = description.toLowerCase();
    if (!description || seen.has(key)) continue;
    seen.add(key);
    fromLlm.push({ description, category: isItemCategory(i.category) ? i.category : "other", estimatedCents: sanitizeCents(i.estimatedCents) });
  }
  const base = fromLlm.length ? fromLlm : fallback.map((i) => ({ ...i, estimatedCents: 0 }));
  const items = (base.length ? base : [{ ...fallbackItem(lossType, lob, policy), estimatedCents: 0 }]).slice(0, MAX_ITEMS);
  const stated = items.map((i) => i.estimatedCents);
  const statedSum = stated.reduce((a, b) => a + b, 0);
  const amounts = statedSum === totalCents ? stated : allocateCents(totalCents, stated);
  return items.map((i, k) => ({ description: i.description, category: i.category, estimatedCents: amounts[k] }));
}

function claimantRole(policy: Policy | undefined, name: string, email: string | undefined, phone: string | undefined, nameProvided: boolean): IntakeResult["claimant"]["role"] {
  if (!policy || !nameProvided) return "insured";
  return claimantMatchesHolder({ name, email, phone }, policy).matches ? "insured" : "third_party";
}

function deterministicSummary(f: {
  lossType: LossType;
  lossDate?: string;
  lossLocation?: string;
  items: DamagedItem[];
  estimatedLossCents: number;
  amountApproximate: boolean;
  injuriesReported: boolean;
  policeReportNumber?: string;
}): string {
  const when = f.lossDate ? `on ${toDay(f.lossDate)}` : "on an unconfirmed date";
  const where = f.lossLocation ? ` at ${f.lossLocation}` : "";
  const parts = [`${LOSS_TYPE_LABELS[f.lossType]} loss reported ${when}${where}.`];
  if (f.items.length) parts.push(`${f.lossType === "theft" ? "Stolen" : "Damaged"}: ${f.items.map((i) => i.description).join(", ")}.`);
  parts.push(f.estimatedLossCents > 0 ? `Claimed ${f.amountApproximate ? "approximately " : ""}${formatUsd(f.estimatedLossCents)}.` : "No loss amount stated.");
  if (f.injuriesReported) parts.push("Injuries reported.");
  else if (f.lossType === "collision") parts.push("No injuries reported.");
  if (f.policeReportNumber) parts.push(`Police report ${f.policeReportNumber}.`);
  else if (f.lossType === "theft" || f.lossType === "vandalism") parts.push("No police report on file.");
  return parts.join(" ");
}

function heuristicConfidence(f: {
  method: PolicyResolutionMethod;
  lossType: LossType;
  hasLossDate: boolean;
  amountSource: "form" | "narrative" | "none";
  amountApproximate: boolean;
  missingCount: number;
}): number {
  let c = 0.95;
  if (f.method === "none") c -= 0.15;
  else if (f.method === "holder_email" || f.method === "holder_name") c -= 0.05;
  if (f.lossType === "other") c -= 0.15;
  if (!f.hasLossDate) c -= 0.1;
  if (f.amountSource === "none") c -= 0.05;
  else if (f.amountSource === "narrative" && f.amountApproximate) c -= 0.05;
  c -= 0.02 * f.missingCount;
  return round2(Math.min(0.98, Math.max(0.3, c)));
}

/* ───────────────────────────── Model amount (grounding) ───────────────────────────── */

/**
 * A model-extracted loss amount is used only when the FNOL text supports it: it matches (within 1%) a figure in the
 * narrative or the estimate/invoice attachment descriptions, or the sum of the loss figures stated there. A model
 * cannot introduce a number the claimant never wrote ("code owns the numbers"); an unsupported amount is dropped,
 * so the deterministic extraction (or the missing-amount request to the claimant) applies instead.
 */
export function amountGroundedInSubmission(cents: number, submission: Pick<FnolSubmission, "narrative" | "attachments">): boolean {
  if (!(cents > 0)) return false;
  const texts = [submission.narrative, ...(submission.attachments ?? []).filter((a) => a.kind === "estimate" || a.kind === "invoice").map((a) => a.description ?? "")];
  const mentions = texts.flatMap((t) => parseMoneyMentions(t)).filter((m) => m.context !== "excluded");
  const close = (x: number) => Math.abs(x - cents) <= Math.max(100, cents * 0.01);
  return mentions.some((m) => close(m.cents)) || (mentions.length > 1 && close(mentions.reduce((sum, m) => sum + m.cents, 0)));
}

/* ───────────────────────────── Model summary (outbound) ───────────────────────────── */

export const MAX_SUMMARY_CHARS = 600;

export interface SummaryScreen {
  /** The model summary, normalized, when it passed the outbound screen. */
  accepted?: string;
  /** Why it was rejected (empty when accepted or when there was nothing to screen). */
  rejected: ScreenReason[];
}

/**
 * The intake summary is printed in the claimant's acknowledgment letter ("What you told us"), so model-written
 * prose crosses the outbound trust boundary: it must pass screenModelText with NO allowed link domains (a summary of
 * the claimant's own report never needs a link, an email address, payment or credential language, or markup).
 * Anything else falls back to the deterministic summary.
 */
export function screenIntakeSummary(raw: string | undefined): SummaryScreen {
  const text = (raw ?? "").trim().replace(/\s+/g, " ").slice(0, MAX_SUMMARY_CHARS);
  if (!text) return { rejected: [] };
  const screen = screenModelText(text, { allowedDomains: [], maxChars: MAX_SUMMARY_CHARS });
  return screen.ok ? { accepted: text, rejected: [] } : { rejected: screen.reasons };
}

/* ───────────────────────────── Merge ───────────────────────────── */

export interface IntakeMergeInput {
  submission: FnolSubmission;
  /** LLM output, or the simulated extraction in the same shape. */
  data: IntakeExtraction;
  /** Deterministic extraction — backfills fields the LLM left empty. */
  fallback: FnolExtraction;
  resolution: PolicyResolution;
  mode: ExecutionMode;
  extractedAt: string;
}

/** Merge precedence: structured FNOL fields > LLM extraction > deterministic extraction. All numbers are clamped here. */
export function buildIntakeResult(input: IntakeMergeInput): IntakeResult {
  const { submission: s, data: d, fallback: x, resolution } = input;
  const policy = resolution.policy;
  const lossType: LossType = isLossType(d.lossType) ? d.lossType : x.lossType;
  const lineOfBusiness = policy?.lineOfBusiness ?? inferLineOfBusiness(s.narrative);

  const nameProvided = firstNonEmpty(s.claimantName, d.claimantName, x.claimantName);
  const name = nameProvided ?? policy?.holderName ?? "Unknown claimant";
  const email = [s.claimantEmail, d.claimantEmail, x.claimantEmail].map((v) => v?.trim()).find((v): v is string => !!v && isPlausibleEmail(v));
  const phone = [s.claimantPhone, d.claimantPhone, x.claimantPhone].map((v) => v?.trim()).find((v): v is string => !!v && isPlausiblePhone(v));
  const role = claimantRole(policy, name, email, phone, !!nameProvided);

  const formLossDate = s.lossDate && toDay(s.lossDate) ? s.lossDate : undefined;
  const lossDate = formLossDate ?? normalizeLossDate(d.lossDate) ?? x.lossDate;
  const lossDateEvidence = lossDate ? undefined : firstNonEmpty(d.lossDateEvidence, x.lossDateEvidence);

  const formAmount = sanitizeCents(s.estimatedLossCents);
  const modelAmount = sanitizeCents(d.estimatedLossCents);
  const llmAmount = input.mode === "llm" && !amountGroundedInSubmission(modelAmount, s) ? 0 : modelAmount;
  const fallbackAmount = sanitizeCents(x.amount?.cents);
  const estimatedLossCents = formAmount || llmAmount || fallbackAmount;
  const amountSource = formAmount ? "form" : estimatedLossCents > 0 ? "narrative" : "none";
  const amountApproximate = amountSource === "narrative" && (llmAmount ? d.estimateIsApproximate : !!x.amount?.approximate);

  const policeReportNumber = firstNonEmpty(d.policeReportNumber, x.police.number)?.toUpperCase();
  const lossLocation = firstNonEmpty(s.lossLocation, d.lossLocation, inferLossLocation(s.narrative, policy));
  const damagedItems = mergeItems(d.damagedItems, x.items, estimatedLossCents, lossType, lineOfBusiness, policy);
  const injuriesReported = d.injuriesReported;

  const hasContact = !!email || !!phone || (role === "insured" && !!(policy?.holderEmail || policy?.holderPhone));
  const assessment = assessIntake({
    submission: s,
    resolution,
    lossDate,
    lossDateEvidence,
    lossType,
    estimatedLossCents,
    policeReportNumber,
    hasContact,
  });
  const extraGaps = filterAdditionalGaps(d.additionalGaps);
  const missingInformation = [...assessment.missingInformation, ...extraGaps];
  const completenessScore = round2(assessment.satisfied / (assessment.total + extraGaps.length));

  const heuristic = heuristicConfidence({
    method: resolution.method,
    lossType,
    hasLossDate: !!lossDate,
    amountSource,
    amountApproximate,
    missingCount: missingInformation.length,
  });
  // The model's self-assessment is averaged with the rules' view so an over-confident extraction can't skip review.
  const confidence = input.mode === "llm" ? round2((clamp01(d.confidence) + heuristic) / 2) : heuristic;

  const llmSummary = input.mode === "llm" ? screenIntakeSummary(d.summary).accepted : undefined;
  const summary =
    llmSummary ||
    deterministicSummary({ lossType, lossDate, lossLocation, items: damagedItems, estimatedLossCents, amountApproximate, injuriesReported, policeReportNumber });

  return {
    claimant: { name, email, phone, role },
    policyNumber: policy?.policyNumber ?? resolution.providedNumber,
    lineOfBusiness,
    lossDate,
    lossType,
    lossLocation,
    summary,
    damagedItems,
    estimatedLossCents,
    injuriesReported,
    policeReportNumber,
    missingInformation,
    completenessScore,
    confidence,
    extractedAt: input.extractedAt,
    mode: input.mode,
  };
}

/** The deterministic engine's answer in the LLM's output shape (the `simulate` path). */
export function simulateIntakeExtraction(submission: FnolSubmission, extraction: FnolExtraction, resolution: PolicyResolution, extractedAt: string): IntakeExtraction {
  const raw: IntakeExtraction = {
    claimantName: submission.claimantName ?? extraction.claimantName ?? "",
    claimantEmail: submission.claimantEmail ?? extraction.claimantEmail ?? "",
    claimantPhone: submission.claimantPhone ?? extraction.claimantPhone ?? "",
    policyNumber: submission.policyNumber ?? extraction.policyNumber ?? "",
    lossDate: toDay(submission.lossDate) ?? toDay(extraction.lossDate) ?? "",
    lossDateEvidence: extraction.lossDateEvidence ?? "",
    lossType: extraction.lossType,
    lossLocation: submission.lossLocation ?? inferLossLocation(submission.narrative, resolution.policy) ?? "",
    summary: "",
    damagedItems: extraction.items.map((i) => ({ description: i.description, category: i.category, estimatedCents: 0 })),
    estimatedLossCents: submission.estimatedLossCents ?? extraction.amount?.cents ?? 0,
    estimateIsApproximate: submission.estimatedLossCents === undefined && !!extraction.amount?.approximate,
    injuriesReported: extraction.injuriesReported,
    policeReportNumber: extraction.police.number ?? "",
    policeReportStatus: extraction.police.status,
    additionalGaps: [],
    confidence: 0,
  };
  const merged = buildIntakeResult({ submission, data: raw, fallback: extraction, resolution, mode: "simulated", extractedAt });
  return { ...raw, summary: merged.summary, confidence: merged.confidence };
}

const METHOD_LABELS: Record<PolicyResolutionMethod, string> = {
  number: "by policy number",
  narrative_number: "by the policy number quoted in the narrative",
  holder_email: "by policyholder email",
  holder_name: "by policyholder name",
  none: "unresolved",
};

/* ───────────────────────────── Step ───────────────────────────── */

export const intakeStep: StepHandler = {
  step: "intake",
  agent: "intake-agent",
  async run(ctx) {
    const submission = ctx.claim.submission;
    const extractedAt = ctx.now().toISOString();
    let extraction = extractFnol(submission);
    let resolution = await resolvePolicy(ctx.policies, {
      formNumber: submission.policyNumber,
      narrativeNumber: extraction.policyNumber,
      email: submission.claimantEmail ?? extraction.claimantEmail,
      name: submission.claimantName ?? extraction.claimantName,
    });
    // Ambiguous parts ("roof", "door") are categorized by line of business.
    if (resolution.policy) extraction = extractFnol(submission, resolution.policy.lineOfBusiness);
    const firstPass = { extraction, resolution };

    const result = await ctx.llm.generate({
      agent: "intake-agent",
      task: "fnol.extract",
      system: INTAKE_SYSTEM_PROMPT,
      prompt: buildIntakePrompt(submission, resolution.policy),
      schema: IntakeExtractionSchema,
      simulate: () => simulateIntakeExtraction(submission, firstPass.extraction, firstPass.resolution, extractedAt),
      effort: "medium",
    });
    await ctx.audit({
      action: "llm.generate",
      category: "llm",
      mode: result.mode,
      detail: { task: "fnol.extract", model: result.model, fallbackReason: result.fallbackReason, usage: result.usage, latencyMs: result.latencyMs },
    });

    // The model may have found identifiers the regexes missed (e.g. an email spelled out in the narrative).
    if (!resolution.policy && result.mode === "llm") {
      const retry = await resolvePolicy(ctx.policies, {
        formNumber: submission.policyNumber,
        narrativeNumber: firstNonEmpty(result.data.policyNumber, extraction.policyNumber),
        email: firstNonEmpty(submission.claimantEmail, result.data.claimantEmail),
        name: firstNonEmpty(submission.claimantName, result.data.claimantName),
      });
      if (retry.policy) {
        resolution = retry;
        extraction = extractFnol(submission, retry.policy.lineOfBusiness);
      }
    }

    const intake = buildIntakeResult({ submission, data: result.data, fallback: extraction, resolution, mode: result.mode, extractedAt });
    ctx.claim.intake = intake;
    const summaryScreen = result.mode === "llm" ? screenIntakeSummary(result.data.summary) : undefined;
    if (summaryScreen && summaryScreen.rejected.length > 0) {
      // The model's summary failed the outbound screen and was replaced by the deterministic one (never shown to anyone).
      await ctx.audit({
        action: "intake.summary.rejected",
        category: "security",
        mode: "system",
        detail: { task: "fnol.extract", reasons: summaryScreen.rejected, fallback: "deterministic_summary" },
      });
    }

    const policy = resolution.policy;
    await ctx.audit({
      action: policy ? "policy.resolved" : "policy.unresolved",
      category: "workflow",
      mode: "system",
      detail: { method: resolution.method, policyNumber: policy?.policyNumber, state: policy?.state, lineOfBusiness: policy?.lineOfBusiness },
    });
    if (policy) {
      const previous = ctx.claim.compliance.jurisdiction;
      ctx.claim.compliance = rebaseJurisdiction(ctx.claim.compliance, policy.state);
      if (ctx.claim.compliance.jurisdiction !== previous) {
        await ctx.audit({
          action: "compliance.jurisdiction.resolved",
          category: "compliance",
          mode: "system",
          detail: { previous, jurisdiction: ctx.claim.compliance.jurisdiction, profileId: ctx.claim.compliance.profileId },
          regulatoryRefs: [MDL_902.days],
        });
      }
    }
    await ctx.audit({
      action: "intake.extracted",
      category: "workflow",
      mode: result.mode,
      detail: {
        lossType: intake.lossType,
        lineOfBusiness: intake.lineOfBusiness,
        estimatedLossCents: intake.estimatedLossCents,
        itemCount: intake.damagedItems.length,
        missingCount: intake.missingInformation.length,
        completenessScore: intake.completenessScore,
        confidence: intake.confidence,
        injuriesReported: intake.injuriesReported,
        policeReportOnFile: !!intake.policeReportNumber,
      },
    });

    const policyText = policy ? `policy ${policy.policyNumber} (${METHOD_LABELS[resolution.method]})` : "no policy matched";
    const amount = intake.estimatedLossCents > 0 ? formatUsd(intake.estimatedLossCents) : "no amount";
    const gaps = intake.missingInformation.length;
    return {
      status: "completed",
      summary: `${LOSS_TYPE_LABELS[intake.lossType as LossType] ?? intake.lossType} FNOL extracted — ${policyText}; ${amount}; completeness ${Math.round(intake.completenessScore * 100)}%; ${gaps} gap${gaps === 1 ? "" : "s"} flagged`,
      mode: result.mode,
    };
  },
};
