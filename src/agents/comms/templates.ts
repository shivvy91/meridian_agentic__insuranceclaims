/**
 * Claimant letters for every CommunicationKind — pure and deterministic (same input → same letter).
 *
 * The regulatory skeleton always comes from code (NAIC MDL-902 model text):
 *   acknowledgment       §6A acknowledge notification of claim; §6D forms, instructions, reasonable assistance
 *   info_request         §6D instructions/assistance; §7B reasons more time is needed
 *   status_update        §7B written reasons, and the next letter within 45 days
 *   decision_acceptance  §7A written acceptance (amount and how it was computed)
 *   decision_denial      §7A written denial referencing the specific provision/condition/exclusion relied on
 *   payment_confirmation (no MDL-902 requirement; completes the claim file)
 * Day counts come from the claim's regulatory profile, per clock (calendar days in the model; some states count
 * business days for some or all windows).
 * Only the opening paragraph may be personalized (by the LLM, in llm mode) — see ./prompt.
 *
 * Every letter reads the proof of loss the same way (proofOfLossBasis): a signed form, or the documents the
 * verification agent's own rule (proofOfLossComplete) accepts as proofs of loss, so an acknowledgment sent before
 * verification already says what verification will find and where the §7A clock will start. A third-party claimant is
 * never asked for a proof of loss or held to the insured's policy conditions; a homeowners or renters insured asked for a
 * sworn proof of loss is told the Duties After Loss condition's 60 days and the date they end.
 */
import { DUTIES_PROOF_OF_LOSS_DAYS } from "@/agents/compliance/evaluate";
import { hasAttachment } from "@/agents/intake/extract";
import { proofOfLossComplete } from "@/agents/verification/rules";
import type { InsurerProfile } from "@/core/config";
import { MDL_902, clockCounting, makeClock, profileForState, regulatoryDueAt, statusLetterEffect, type RegulatoryProfile } from "@/core/regulatory";
import type { ClaimRecord, CommunicationKind, ISODate, PaymentRecord, Policy } from "@/core/types";
import {
  addBusinessDays,
  formatLetterDate,
  formatUsd,
  lossLabel,
  lossPhrase,
  maskPolicyNumber,
  oneLine,
  regulatoryDays,
} from "./format";
import { renderHtml, renderText, type Block, type FactRow, type LetterDoc, type LetterSection, type ListItem } from "./render";

export { escapeHtml, safeHttpUrl, type LetterDoc } from "./render";
export { formatLetterDate, formatUsd, maskPolicyNumber } from "./format";

export interface Letter {
  subject: string;
  text: string;
  html: string;
  regulatoryRefs: string[];
}

export interface LetterContext {
  claim: ClaimRecord;
  insurer: InsurerProfile;
  /** Letter date (the send instant, from ctx.now()). */
  date: ISODate;
  /** Who the letter is addressed to. */
  recipientName: string;
  /** How the letter reaches the claimant — changes the "how to send us documents" instructions. */
  delivery: "email" | "claim_file_notation";
  /** Personalized opening paragraph; blank → the template opening. */
  opening?: string;
  policy?: Policy;
  /** info_request: the items the reviewer asked for. */
  infoRequested?: string[];
  /** status_update: why more time is needed. */
  reason?: string;
  /** status_update: override for when the next §7B letter is due (defaults to the next 45-day cycle). */
  nextStatusLetterBy?: ISODate;
}

export const LETTER_REFS: Record<CommunicationKind, readonly string[]> = {
  acknowledgment: [MDL_902.ack, MDL_902.forms],
  info_request: [MDL_902.forms, MDL_902.moreTime],
  status_update: [MDL_902.moreTime],
  decision_acceptance: [MDL_902.decision],
  decision_denial: [MDL_902.decision],
  payment_confirmation: [],
};

export const COMMUNICATION_KINDS: readonly CommunicationKind[] = [
  "acknowledgment",
  "info_request",
  "status_update",
  "decision_acceptance",
  "decision_denial",
  "payment_confirmation",
];

/* ───────────────────────────── Shared facts ───────────────────────────── */

const MAX_ITEM_CHARS = 300;
const MAX_REASON_CHARS = 1_500;

function profileOf(claim: ClaimRecord): RegulatoryProfile {
  return profileForState(claim.compliance.jurisdiction);
}

/** "21 days" / "21 business days" — the §7A decision window under the profile's decision counting. */
function decisionDaysText(profile: RegulatoryProfile): string {
  return regulatoryDays(profile.decisionDays, clockCounting(profile, "decision_21d"));
}

/** "45 days" / "45 business days" — the §7B status-letter interval under the profile's status counting. */
function statusDaysText(profile: RegulatoryProfile): string {
  return regulatoryDays(profile.statusIntervalDays, clockCounting(profile, "status_45d"));
}

function policyNumberOf(claim: ClaimRecord): string | undefined {
  return claim.intake?.policyNumber ?? claim.submission.policyNumber;
}

function lossDateOf(claim: ClaimRecord): ISODate | undefined {
  return claim.intake?.lossDate ?? claim.submission.lossDate;
}

/**
 * How the claim file shows a proof of loss, if it does:
 *  - signed_form: a signed proof-of-loss form came with the notice of loss;
 *  - documents: the repair estimate (or invoice) and photos that the verification agent's rule, proofOfLossComplete,
 *    accepts as proofs of loss for physical damage. Applying the same rule here means an acknowledgment, which goes out
 *    before verification, says what verification will find: it then starts the §7A clock at the notice of loss;
 *  - on_record: verification or the §7A clock records proofs of loss without either of the above.
 */
type ProofOfLossBasis = "signed_form" | "documents" | "on_record";

function proofOfLossBasis(claim: ClaimRecord): ProofOfLossBasis | undefined {
  if (hasAttachment(claim.submission, "proof_of_loss")) return "signed_form";
  if (claim.intake && proofOfLossComplete(claim.submission, claim.intake)) return "documents";
  if (claim.verification?.proofOfLossComplete === true || claim.compliance.proofOfLossReceivedAt !== undefined) return "on_record";
  return undefined;
}

function proofOfLossOnFile(claim: ClaimRecord): boolean {
  return proofOfLossBasis(claim) !== undefined;
}

/** "repair estimate and photos" / "invoice and photos": the documents proofOfLossComplete accepts. */
function damageDocumentsLabel(claim: ClaimRecord): string {
  return `${hasAttachment(claim.submission, "estimate") ? "repair estimate" : "invoice"} and photos`;
}

/** When the proof of loss on file was received: the §7A clock's record, else the notice of loss it came with. */
function proofOfLossReceivedOn(claim: ClaimRecord): ISODate {
  return claim.compliance.proofOfLossReceivedAt ?? claim.submission.receivedAt;
}

/** The claimant is not the named insured: the policy's proof-of-loss condition is the insured's duty, not theirs. */
function isThirdParty(claim: ClaimRecord): boolean {
  return claim.intake?.claimant.role === "third_party";
}

const PROOF_OF_LOSS_RE = /\bproof of loss\b/i;
const NOTATION_PROVIDER = "claim-file-notation";
const DAY_MS = 86_400_000;

/** The homeowners (HO-3) and renters (HO-4) forms: their Duties After Loss condition fixes the sworn proof of loss's period. */
function isPropertyForm(c: LetterContext): boolean {
  const lob = c.claim.intake?.lineOfBusiness ?? c.policy?.lineOfBusiness;
  return lob === "homeowners" || lob === "renters";
}

/**
 * The earliest acknowledgment or information request on file, sent on or before `by` and delivered (a claim-file notation
 * has not reached the claimant), that asked for a proof of loss. Read as the compliance check reads a written request: an
 * acknowledgment asks for intake's missing information; an information request for the items of the latest request_info
 * at or before it, else the same intake list.
 */
function firstProofOfLossRequest(claim: ClaimRecord, by: ISODate): ISODate | undefined {
  const t = (iso: ISODate) => new Date(iso).getTime();
  const gaps = (claim.intake?.missingInformation ?? []).filter((i) => i.trim());
  const asks = (claim.review?.history ?? []).filter((h) => h.decision === "request_info").sort((a, b) => a.decidedAt.localeCompare(b.decidedAt));
  return claim.communications
    .filter((m) => (m.kind === "acknowledgment" || m.kind === "info_request") && m.provider !== NOTATION_PROVIDER && t(m.sentAt) <= t(by))
    .sort((a, b) => a.sentAt.localeCompare(b.sentAt))
    .find((m) => {
      const listed = m.kind === "info_request" ? (asks.filter((h) => t(h.decidedAt) <= t(m.sentAt)).at(-1)?.infoRequested ?? []).filter((i) => i.trim()) : [];
      return (listed.length > 0 ? listed : gaps).some((i) => PROOF_OF_LOSS_RE.test(i));
    })?.sentAt;
}

/**
 * The HO-3/HO-4 Duties After Loss condition gives the insured DUTIES_PROOF_OF_LOSS_DAYS after our request to send a
 * signed, sworn proof of loss. Said when this letter asks for one (`asked`) or an earlier delivered letter did, to a
 * homeowners or renters insured with no signed form on file (one on file performed that duty). The days run from the
 * first request, as the compliance check counts them, so every letter gives the same date. The Personal Auto Policy's
 * condition fixes no period, and a third-party claimant owes no duty under the insured's policy: nothing is said to them.
 */
function proofOfLossDeadline(c: LetterContext, asked: boolean): string | undefined {
  const { claim } = c;
  if (isThirdParty(claim) || !isPropertyForm(c) || hasAttachment(claim.submission, "proof_of_loss")) return undefined;
  const first = firstProofOfLossRequest(claim, c.date);
  if (!asked && !first) return undefined;
  const days = DUTIES_PROOF_OF_LOSS_DAYS;
  const condition = `Your policy's Duties After Loss condition gives you ${days} days after our request to send us your signed, sworn proof of loss`;
  const endsOn = (from: ISODate) => new Date(new Date(from).getTime() + days * DAY_MS).toISOString();
  if (first && formatLetterDate(first) !== formatLetterDate(c.date)) {
    const by = endsOn(first);
    return formatLetterDate(by) !== formatLetterDate(c.date) && new Date(by).getTime() < new Date(c.date).getTime()
      ? `${condition}. We first asked for it on ${formatLetterDate(first)}; please send it as soon as you can.`
      : `${condition}. We first asked for it on ${formatLetterDate(first)}, so please send it by ${formatLetterDate(by)}.`;
  }
  // A claim-file notation is mailed later: its days run from then, so it states no date it cannot know.
  if (!first && c.delivery !== "email") return `${condition}, counted from the date we mail you this letter.`;
  return `${condition}: please send it by ${formatLetterDate(endsOn(first ?? c.date))}.`;
}

function capitalize(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

function referenceRows(c: LetterContext, extra: FactRow[] = []): FactRow[] {
  const lossDate = formatLetterDate(lossDateOf(c.claim));
  return [
    { label: "Claim number", value: c.claim.id },
    { label: "Policy number", value: maskPolicyNumber(policyNumberOf(c.claim)) },
    { label: "Date of loss", value: lossDate || "Not yet confirmed" },
    { label: "Notice of claim received", value: formatLetterDate(c.claim.submission.receivedAt) },
    ...extra,
  ];
}

function greeting(name: string): string {
  const n = oneLine(name, 120);
  return n && !/^unknown\b/i.test(n) ? `Dear ${n},` : "Dear Policyholder,";
}

function sendInstructions(c: LetterContext): string {
  const { insurer, claim } = c;
  return c.delivery === "email"
    ? `Reply to this email and attach your documents (clear photos or scans are fine), or mail copies to ${insurer.mailingAddress}. Please include your claim number, ${claim.id}.`
    : `Mail copies to ${insurer.mailingAddress}, or call us at ${insurer.claimsPhone} and we will help you send them. Please include your claim number, ${claim.id}.`;
}

function contactFacts(insurer: InsurerProfile): Block {
  return {
    type: "facts",
    label: "Claims desk contact",
    rows: [
      { label: "Phone", value: insurer.claimsPhone },
      { label: "Email", value: insurer.claimsEmail },
      { label: "Hours", value: insurer.claimsHours },
      { label: "Mail", value: insurer.mailingAddress },
    ],
  };
}

function formsUrl(insurer: InsurerProfile): string {
  return `${insurer.website.replace(/\/+$/, "")}/claims/forms`;
}

/** What a request's reason may depend on besides the item itself. */
export interface RequestContext {
  /** The claim's normalized loss type: receipts prove ownership on a theft, and the amount on anything else. */
  lossType?: string;
  /** A proof of loss is already on file, so one listed again is a request for a new or corrected one. */
  proofOfLossOnFile?: boolean;
  /** The proof of loss on file is the repair estimate (or invoice) and photos, not a signed form: one listed is the first. */
  proofOfLossFromDocuments?: boolean;
  /** The claimant is a third party: the policy is our insured's, and no decision window runs from a proof of loss of theirs. */
  thirdParty?: boolean;
}

function requestContext(claim: ClaimRecord): RequestContext {
  const basis = proofOfLossBasis(claim);
  return { lossType: claim.intake?.lossType, proofOfLossOnFile: basis !== undefined, proofOfLossFromDocuments: basis === "documents", thirdParty: isThirdParty(claim) };
}

/** Plain-language reason each kind of request matters (claimants respond faster when they know why). */
export function whyNeeded(item: string, profile: RegulatoryProfile, context: RequestContext = {}): string {
  const t = item.toLowerCase();
  const decisionDays = decisionDaysText(profile);
  if (/proof of loss/.test(t)) {
    // With one on file the §7A clock already runs from its receipt (or was extended), so no fresh 21 days are promised;
    // nor to a third party, whose statement is not the insured's proof of loss under the policy.
    if (context.thirdParty) return "A signed statement of your claim is your formal account of what you are claiming.";
    if (context.proofOfLossFromDocuments) {
      return "Your signed proof of loss is your formal statement of the claim. We need it, as well as the documents you sent, to finish reviewing your claim.";
    }
    return context.proofOfLossOnFile
      ? "Your signed proof of loss is your formal statement of the claim. We need a new or corrected one to finish reviewing your claim."
      : `Your signed proof of loss is your formal statement of the claim. Once we have it, we will give you our decision in writing within ${decisionDays}.`;
  }
  if (/police/.test(t)) return "A police report lets us confirm the details of a theft or vandalism loss.";
  if (/how the (accident|damage|loss) happened/.test(t)) return "Our insured's liability coverage pays for damage our insured is legally responsible for, so we need to understand how it happened.";
  // Receipts and purchase records prove ownership only of stolen property; on any other loss they support the amount.
  if (/ownership|serial|appraisal/.test(t) || (context.lossType === "theft" && /receipt|purchase/.test(t))) return "This lets us confirm that you owned the items and what they were worth.";
  if (/\bdate\b|\btime\b|\bwhen\b/.test(t)) return `This lets us confirm ${context.thirdParty ? "our insured's" : "your"} policy was in force when the loss happened.`;
  if (/policy/.test(t)) return "This lets us confirm which policy covers the loss.";
  if (/estimate|invoice|amount|cost|receipt|purchase/.test(t)) return "This lets us confirm the cost to repair or replace what was damaged.";
  if (/photo|picture/.test(t)) return "Photos show us the extent of the damage.";
  if (/phone|email|contact/.test(t)) return "This lets us reach you quickly about your claim.";
  return "We need this to evaluate your claim.";
}

function requestItems(items: readonly string[], profile: RegulatoryProfile, context: RequestContext): ListItem[] {
  return items
    .map((i) => oneLine(i, MAX_ITEM_CHARS))
    .filter((i) => i.length > 0)
    .map((text) => ({ text, detail: `Why we need it: ${whyNeeded(text, profile, context)}` }));
}

/** The latest reviewer request for information, if the claim is still waiting on it. */
function outstandingRequest(claim: ClaimRecord): string[] {
  const last = [...(claim.review?.history ?? [])].reverse().find((h) => h.decision === "request_info");
  return claim.status === "info_requested" && last ? (last.infoRequested ?? []) : [];
}

/**
 * The proof-of-loss entry of the forms list. `requested`: this letter asks for a sworn proof of loss, so the form is
 * listed as wanted even when one is already on file. With one on file no fresh decision window is promised: the §7A
 * clock already runs from its receipt, or was extended. A repair estimate and photos accepted as the proof of loss need
 * no form unless we ask. `deadline`: the Duties After Loss sentence, when one applies (proofOfLossDeadline).
 */
function proofOfLossFormItem(c: LetterContext, requested: boolean, deadline: string | undefined): ListItem {
  const { claim } = c;
  const text = "Proof of Loss (sworn statement of your claim)";
  const withDeadline = (detail: string) => (deadline ? `${detail} ${deadline}` : detail);
  const basis = proofOfLossBasis(claim);
  if (basis === "documents") {
    const documents = damageDocumentsLabel(claim);
    return requested
      ? { text, detail: withDeadline(`We accepted the ${documents} you sent with your claim on ${formatLetterDate(claim.submission.receivedAt)} as your proof of loss; we have now asked for a signed, sworn proof of loss as well: complete, sign and return it.`) }
      : { text, detail: `The ${documents} you sent with your claim serve as your proof of loss, so you do not need to complete this form unless we ask you for it.` };
  }
  if (basis && !requested) {
    return { text, detail: basis === "signed_form" ? "We have your signed proof of loss on file. Thank you — no action needed." : "We have your proof of loss on file. Thank you — no action needed." };
  }
  if (basis) return { text, detail: withDeadline(`We received your proof of loss on ${formatLetterDate(proofOfLossReceivedOn(claim))}; we have asked for a new or corrected one: complete, sign and return it.`) };
  // A third party asked for a signed statement is promised no §7A window: none runs from a document of theirs.
  if (isThirdParty(claim)) return { text, detail: "Complete, sign and return it." };
  return { text, detail: withDeadline(`Complete, sign and return it. Once we have it, we will give you our decision in writing within ${decisionDaysText(profileOf(claim))}.`) };
}

/**
 * The forms an insured may need. `proofOfLossRequested`: this letter asks again for a sworn proof of loss (see
 * proofOfLossFormItem). `asked`: this letter's list of what we need names a proof of loss, which is the request the
 * Duties After Loss deadline runs from (proofOfLossDeadline); an acknowledgment asks without asking again.
 */
function formsBlock(c: LetterContext, proofOfLossRequested = false, asked = proofOfLossRequested): Block[] {
  const { claim, insurer } = c;
  const items: ListItem[] = [proofOfLossFormItem(c, proofOfLossRequested, proofOfLossDeadline(c, asked))];
  const lob = claim.intake?.lineOfBusiness;
  if (!isThirdParty(claim) && (claim.intake?.lossType === "theft" || lob === "renters" || lob === "homeowners")) {
    items.push({ text: "Personal property inventory", detail: "List each damaged or stolen item with its age, what you paid, and where you bought it. Attach receipts or photos if you have them." });
  }
  return [
    { type: "list", items },
    {
      type: "paragraph",
      // The forms are linked, not attached — say so plainly so nobody hunts for an enclosure.
      text: `The forms are online — download them at ${formsUrl(insurer)}${c.delivery === "email" ? ", or reply to this email and we will send you a copy right away" : `, or call us at ${insurer.claimsPhone} and we will mail you a copy right away`}.`,
    },
  ];
}

/**
 * What a third-party claimant's acknowledgment says in place of the insured's forms: the claim is against our insured, so
 * it is decided on how the loss happened and the damage documented. No proof of loss or policy duty is put to them.
 */
function thirdPartyNeedsBlock(c: LetterContext): Block[] {
  const { claim } = c;
  const s = claim.submission;
  const estimate = hasAttachment(s, "estimate", "invoice");
  const photos = hasAttachment(s, "photo");
  const damage =
    estimate && photos
      ? `We have your ${damageDocumentsLabel(claim)} on file. Thank you — no action needed.`
      : estimate
        ? "We have your repair estimate or invoice; please also send photos of the damage."
        : photos
          ? "We have your photos; please also send a repair estimate or invoice."
          : "Please send them if you have them.";
  return [
    {
      type: "paragraph",
      text: "You are making a claim against our insured. Our insured's liability coverage pays for damage our insured is legally responsible for, so we decide your claim on how it happened and on the damage you document. You do not need to fill out a claim form unless we ask you for one. We need:",
    },
    {
      type: "list",
      items: [
        {
          text: `How the ${claim.intake?.lossType === "collision" ? "accident" : "damage"} happened and who was involved`,
          detail: oneLine(s.narrative, 20)
            ? "We have the account you gave us when you reported the claim. If you have more, such as a police report number or the names of witnesses, please send it."
            : "Please tell us in writing what happened, where and when, and who was involved.",
        },
        { text: "Documentation of your damage: a repair estimate or invoice, and photos of the damage", detail: damage },
      ],
    },
  ];
}

/**
 * The acknowledgment's decision-timing sentence, matching the §7A clock the system runs for this claim. Verification opens
 * that clock at the notice of loss exactly when proofOfLossComplete holds (a signed form, or an estimate and photos for
 * physical damage), whoever the claimant is; otherwise none runs until a proof of loss arrives or a decision is sent.
 */
function acknowledgmentDecisionTiming(claim: ClaimRecord, decisionDays: string): string {
  const basis = proofOfLossBasis(claim);
  if (isThirdParty(claim)) {
    if (basis === "documents") return `Because your ${damageDocumentsLabel(claim)} came with your claim, we will tell you in writing within ${decisionDays} of receiving them whether we accept or deny your claim.`;
    if (basis === "signed_form") return `Because your signed statement came with your claim, we will tell you in writing within ${decisionDays} of receiving it whether we accept or deny your claim.`;
    return "We will tell you in writing whether we accept or deny your claim as soon as our investigation is complete.";
  }
  if (basis === "signed_form") return `We have your signed proof of loss, so we will tell you in writing within ${decisionDays} of receiving it whether we accept or deny your claim.`;
  if (basis === "documents") return `Your ${damageDocumentsLabel(claim)} serve as your proof of loss, so we will tell you in writing within ${decisionDays} of receiving them whether we accept or deny your claim.`;
  if (basis === "on_record") return `We have your proof of loss, so we will tell you in writing within ${decisionDays} of receiving it whether we accept or deny your claim.`;
  return `Once we receive your properly completed and signed proof of loss, we will tell you in writing within ${decisionDays} whether we accept or deny your claim.`;
}

/* ───────────────────────────── Openings ───────────────────────────── */

/** The deterministic opening paragraph (simulated mode, and the fallback when an LLM opening is rejected). */
export function templateOpening(kind: CommunicationKind, c: LetterContext): string {
  const { claim } = c;
  const loss = lossPhrase(claim.intake?.lossType, lossDateOf(claim));
  switch (kind) {
    case "acknowledgment":
      return `Thank you for reporting ${loss}. We're sorry this happened, and we're here to help. This letter confirms that we received notice of your claim on ${formatLetterDate(claim.submission.receivedAt)} and explains what happens next, what we need from you, and how to reach us.`;
    case "info_request":
      return "Thank you for your patience while we work on your claim. To keep it moving, we need a few more things from you. Each item below says what we need and why.";
    case "status_update":
      return "We're still working on your claim, and we want to keep you informed. We haven't been able to make a decision yet — this letter explains why and when you will hear from us next.";
    case "decision_acceptance":
      return `Good news: we have finished reviewing your claim for ${loss}, and we are approving it. This letter explains the amount and how you will be paid.`;
    case "decision_denial":
      return `We have finished reviewing your claim for ${loss}. We're sorry to tell you that we are not able to pay this claim. We want you to understand why, so this letter explains the policy provision and the facts we relied on, and what you can do if you disagree.`;
    case "payment_confirmation":
      return payoutWording(claim.payment).opening;
  }
}

function openingFor(kind: CommunicationKind, c: LetterContext): string {
  const custom = oneLine(c.opening, 900);
  return custom || templateOpening(kind, c);
}

/* ───────────────────────────── Letters ───────────────────────────── */

/** Smooths a location label spliced mid-sentence ("…reported at Near the insured premises (…)" → "…near the insured premises (…)"). */
export function smoothLocationPhrase(text: string): string {
  return text.replace(/\bat Near the\b/g, "near the").replace(/\bat Insured premises\b/g, "at the insured premises");
}

function acknowledgmentDoc(c: LetterContext): LetterDoc {
  const { claim, insurer } = c;
  const intake = claim.intake;
  const profile = profileOf(claim);
  const decisionDays = decisionDaysText(profile);
  const statusDays = statusDaysText(profile);

  const glance: FactRow[] = [{ label: "Type of loss", value: capitalize(lossLabel(intake?.lossType)) }];
  if (intake?.lossLocation ?? claim.submission.lossLocation) glance.push({ label: "Where", value: oneLine(intake?.lossLocation ?? claim.submission.lossLocation, 200) });
  if (intake?.summary) glance.push({ label: "What you told us", value: smoothLocationPhrase(oneLine(intake.summary, 500)) });
  const estimate = intake?.estimatedLossCents ?? claim.submission.estimatedLossCents ?? 0;
  if (estimate > 0) glance.push({ label: "Amount you reported", value: formatUsd(estimate) });

  const handling: Block[] = [
    // True for every path, including claims approved without a person reviewing them.
    { type: "paragraph", text: `The ${insurer.name} Claims Desk is handling your claim. We will review your claim and let you know if we need anything else. You can reach the desk directly:` },
    contactFacts(insurer),
    { type: "paragraph", text: `Please include your claim number, ${claim.id}, whenever you contact us.` },
  ];
  const thirdParty = isThirdParty(claim);
  if (claim.submission.channel === "agent" && !thirdParty) {
    handling.push({ type: "paragraph", text: "Your agent reported this claim to us on your behalf. Notice to your agent counts as notice to us, so you do not need to report it again." });
  }

  // A proof of loss is the insured's duty under the policy: never asked of a third party, whatever intake listed.
  const gaps = (intake?.missingInformation ?? []).filter((i) => !(thirdParty && PROOF_OF_LOSS_RE.test(i)));
  const missing = requestItems(gaps, profile, requestContext(claim));
  const asksProofOfLoss = missing.some((i) => PROOF_OF_LOSS_RE.test(i.text));
  const needs: Block[] = missing.length
    ? [
        { type: "paragraph", text: "To evaluate your claim, we need the following from you:" },
        { type: "list", items: missing },
        { type: "paragraph", text: sendInstructions(c) },
        { type: "paragraph", text: `If you have trouble getting any of these, call us at ${insurer.claimsPhone} — we'll help you find another way to document your loss.` },
      ]
    : [
        { type: "paragraph", text: "We have what we need to begin. If anything else comes up, we will ask you promptly." },
        { type: "paragraph", text: `If you have more documents to share: ${sendInstructions(c)}` },
      ];

  const next: ListItem[] = [
    {
      text: thirdParty
        ? "We review the information you've given us and our insured's policy. If we need anything else, we will ask you promptly."
        : "We review your policy and the information you've given us. If we need anything else, we will ask you promptly.",
    },
    { text: acknowledgmentDecisionTiming(claim, decisionDays) },
    { text: `If we need more time, we will write to you with the reasons, and we will update you in writing at least every ${statusDays} until we make a decision.` },
    { text: "If your claim is approved, we will explain the amount and send your payment electronically." },
  ];

  return {
    subject: `We received your claim ${claim.id}`,
    title: "We received your claim",
    preheader: `Your claim number is ${claim.id}. Here's what happens next and what we need from you.`,
    date: formatLetterDate(c.date),
    reference: referenceRows(c),
    greeting: greeting(c.recipientName),
    opening: openingFor("acknowledgment", c),
    sections: [
      { heading: "Your claim at a glance", blocks: [{ type: "facts", label: "Claim summary", rows: glance }, { type: "paragraph", text: "If anything here is not right, please let us know — accurate details help us handle your claim faster." }] },
      { heading: "Who is handling your claim", blocks: handling },
      thirdParty
        ? { heading: "What a claim against our insured needs", blocks: thirdPartyNeedsBlock(c) }
        : { heading: "Forms for your claim", blocks: formsBlock(c, false, asksProofOfLoss) },
      { heading: "What we need from you", blocks: needs },
      { heading: "What happens next", blocks: [{ type: "list", ordered: true, items: next }] },
      {
        heading: "A note about accuracy",
        blocks: [{ type: "notice", text: "Please make sure everything you send us is accurate and complete. Knowingly giving false or misleading information to support an insurance claim may be a crime." }],
      },
    ],
    closingNote: "We're here to help, and we'll keep you informed at every step.",
    regulatoryRefs: [...LETTER_REFS.acknowledgment],
  };
}

function infoRequestDoc(c: LetterContext): LetterDoc {
  const { claim, insurer } = c;
  const profile = profileOf(claim);
  const decisionDays = decisionDaysText(profile);
  const statusDays = statusDaysText(profile);
  const requested = c.infoRequested && c.infoRequested.some((i) => i.trim()) ? c.infoRequested : (claim.intake?.missingInformation ?? []);
  const items = requestItems(requested, profile, requestContext(claim));
  const proofOfLossRequested = items.some((i) => PROOF_OF_LOSS_RE.test(i.text));
  // The §7A promise ("within 21 days after we receive your proof of loss") fits only an insured who has not sent one
  // (the same reading as the acknowledgment's, proofOfLossBasis): with one on file the clock already runs from its
  // receipt (and this letter extends it), and a third-party claimant owes no proof of loss under the insured's policy.
  // The Forms entry adds the Duties After Loss deadline for a homeowners or renters insured asked for one.
  const awaitsProofOfLoss = !proofOfLossOnFile(claim) && !isThirdParty(claim);

  const sections: LetterSection[] = [
    {
      heading: "What we need and why",
      blocks: items.length
        ? [{ type: "list", ordered: true, items }]
        : [{ type: "paragraph", text: `Please call us at ${insurer.claimsPhone} so we can go over the remaining details of your claim with you.` }],
    },
    { heading: "How to send it", blocks: [{ type: "paragraph", text: sendInstructions(c) }] },
  ];
  if (awaitsProofOfLoss || proofOfLossRequested) sections.push({ heading: "Forms", blocks: formsBlock(c, proofOfLossRequested) });
  sections.push({
    heading: "What happens next",
    blocks: [
      { type: "paragraph", text: "As soon as we receive these items, we will continue our review." },
      {
        type: "paragraph",
        text: `${
          awaitsProofOfLoss
            ? `We will tell you in writing whether we accept or deny your claim within ${decisionDays} after we receive your properly completed proof of loss.`
            : "We will tell you in writing whether we accept or deny your claim as soon as our review is complete."
        } Until we decide, we will write to you at least every ${statusDays} to explain why we need more time.`,
      },
      { type: "paragraph", text: `If you can't get something on this list, call us at ${insurer.claimsPhone} — we'll help you find another way to document your loss.` },
    ],
  });

  return {
    subject: `Action needed: information for claim ${claim.id}`,
    title: "We need a few more details",
    preheader: `To keep claim ${claim.id} moving, we need ${items.length || "a few"} item${items.length === 1 ? "" : "s"} from you.`,
    date: formatLetterDate(c.date),
    reference: referenceRows(c),
    greeting: greeting(c.recipientName),
    opening: openingFor("info_request", c),
    sections,
    closingNote: "Thank you for your help.",
    regulatoryRefs: [...LETTER_REFS.info_request],
  };
}

/**
 * When the next §7B letter is due after this one: the next 45-day cycle from notification — or the current
 * cycle when this letter is an early more-time notice that does not count as the 45-day letter.
 */
export function nextStatusLetterDue(claim: ClaimRecord, letterDate: ISODate): ISODate {
  const profile = profileOf(claim);
  const after = (iso: ISODate | undefined) => iso !== undefined && new Date(iso).getTime() > new Date(letterDate).getTime();
  const plan = statusLetterEffect(claim.compliance.clocks, letterDate);
  if (plan.cycle && !plan.satisfiesStatusCycle && after(plan.cycle.dueAt)) return plan.cycle.dueAt;
  const current = claim.compliance.clocks.filter((k) => k.key === "status_45d").sort((a, b) => (b.cycle ?? 1) - (a.cycle ?? 1))[0];
  const fromClock = current ? makeClock("status_45d", current.startedAt, profile, (current.cycle ?? 1) + 1).dueAt : undefined;
  if (after(fromClock)) return fromClock as ISODate;
  return regulatoryDueAt(letterDate, profile.statusIntervalDays, clockCounting(profile, "status_45d")).toISOString();
}

function statusUpdateDoc(c: LetterContext): LetterDoc {
  const { claim, insurer } = c;
  const profile = profileOf(claim);
  const statusDays = statusDaysText(profile);
  const decisionDays = decisionDaysText(profile);
  const nextBy = formatLetterDate(c.nextStatusLetterBy ?? nextStatusLetterDue(claim, c.date));
  const reason = oneLine(c.reason, MAX_REASON_CHARS) || "Our investigation of your claim is still in progress.";
  const outstanding = requestItems(outstandingRequest(claim), profile, requestContext(claim));

  const sections: LetterSection[] = [{ heading: "Why we need more time", blocks: [{ type: "paragraph", text: reason }] }];
  if (outstanding.length) {
    sections.push({
      heading: "What we still need from you",
      blocks: [{ type: "list", ordered: true, items: outstanding }, { type: "paragraph", text: sendInstructions(c) }],
    });
  }
  sections.push({
    heading: "What happens next",
    blocks: [
      { type: "paragraph", text: `We will send you another written update no later than ${nextBy}, and at least every ${statusDays} after that until we make a decision.` },
      {
        type: "paragraph",
        // The same reading as the acknowledgment and the information request: no proof of loss is awaited from a third
        // party, or from an insured whose signed form or estimate and photos are on file.
        text:
          isThirdParty(claim) || proofOfLossOnFile(claim)
            ? `We will tell you in writing whether we accept or deny your claim as soon as our review is complete.`
            : `Once we receive your properly completed proof of loss, we will tell you in writing within ${decisionDays} whether we accept or deny your claim.`,
      },
    ],
  });
  sections.push({ heading: "Questions", blocks: [{ type: "paragraph", text: `If you have questions or new information, we'd like to hear from you:` }, contactFacts(insurer)] });

  return {
    subject: `Update on your claim ${claim.id}`,
    title: "An update on your claim",
    preheader: `We're still working on claim ${claim.id}. Here's why, and when you'll hear from us next.`,
    date: formatLetterDate(c.date),
    reference: referenceRows(c),
    greeting: greeting(c.recipientName),
    opening: openingFor("status_update", c),
    sections,
    closingNote: "Thank you for your patience.",
    regulatoryRefs: [...LETTER_REFS.status_update],
  };
}

export interface AcceptanceBreakdown {
  rows: FactRow[];
  /** The policy arithmetic before any reviewer adjustment (undefined when no coverage was matched). */
  calculatedCents?: number;
  adjustmentCents: number;
  payoutCents: number;
  lossCents: number;
  /** Sub-limits that capped part of the loss (only those that actually bound). */
  specialLimits: NonNullable<NonNullable<ClaimRecord["verification"]>["specialLimitsApplied"]>;
  /** The coverage limit capped the amount after the deductible (and any special limits). */
  limitApplied: boolean;
}

/**
 * The settlement arithmetic shown to the claimant, in the order the policy applies it:
 * loss → minus the deductible → capped by any special limits → capped at the coverage limit
 * (= min(max(0, loss − deductible), loss − Σ(subject − special limit), limit)), plus any reviewer adjustment.
 */
export function acceptanceBreakdown(claim: ClaimRecord): AcceptanceBreakdown {
  const payoutCents = claim.decision?.payoutCents ?? 0;
  const lossCents = Math.max(0, claim.intake?.estimatedLossCents ?? claim.submission.estimatedLossCents ?? 0);
  const coverage = claim.verification?.coverageMatched;
  if (!coverage) {
    return { rows: [{ label: "Approved payment", value: formatUsd(payoutCents), strong: true }], adjustmentCents: 0, payoutCents, lossCents, specialLimits: [], limitApplied: false };
  }
  const afterDeductible = Math.max(0, lossCents - coverage.deductibleCents);
  const specialLimits = (claim.verification?.specialLimitsApplied ?? []).filter((l) => l.subjectLossCents > l.limitCents);
  const specialCap = lossCents - specialLimits.reduce((sum, l) => sum + (l.subjectLossCents - l.limitCents), 0);
  const afterSpecial = Math.min(afterDeductible, Math.max(0, specialCap));
  const calculatedCents = Math.min(afterSpecial, coverage.limitCents);
  const limitApplied = calculatedCents < afterSpecial;
  const adjustmentCents = payoutCents - calculatedCents;

  const rows: FactRow[] = [
    { label: "Amount of loss claimed", value: formatUsd(lossCents) },
    { label: "Coverage", value: `${coverage.name} (${coverage.code})` },
    { label: "Less your deductible", value: `−${formatUsd(coverage.deductibleCents)}` },
    { label: "Amount after your deductible", value: formatUsd(afterDeductible) },
  ];
  for (const l of specialLimits) {
    rows.push({ label: oneLine(l.description, 200), value: `Limited to ${formatUsd(l.limitCents)} (applies to ${formatUsd(l.subjectLossCents)} of the loss)` });
  }
  if (afterSpecial < afterDeductible) rows.push({ label: "Amount after special limits", value: formatUsd(afterSpecial) });
  rows.push({ label: "Coverage limit", value: formatUsd(coverage.limitCents) });
  if (limitApplied) rows.push({ label: "Capped at your coverage limit", value: formatUsd(calculatedCents) });
  if (adjustmentCents !== 0) {
    rows.push({ label: "Calculated amount", value: formatUsd(calculatedCents) });
    rows.push({ label: "Adjustment after review", value: `${adjustmentCents < 0 ? "−" : "+"}${formatUsd(Math.abs(adjustmentCents))}` });
  }
  rows.push({ label: "Approved payment", value: formatUsd(payoutCents), strong: true });
  return { rows, calculatedCents, adjustmentCents, payoutCents, lossCents, specialLimits, limitApplied };
}

/** Plain-language basis for a reviewer's downward adjustment, by reason code (no internal jargon). */
export const REDUCTION_EXPLANATIONS: Readonly<Record<string, string>> = {
  BETTERMENT_REMOVED:
    "The estimate included upgrades beyond like kind and quality (betterment). Your policy's loss settlement terms pay to repair or replace with material of like kind and quality, so the cost of the upgrades is not covered.",
  DUTIES_AFTER_LOSS: "Part of the amount claimed could not be verified because records or documents we asked for were not provided, as the policy's Duties After Loss condition requires.",
  NO_COVERAGE_IN_FORCE: "Part of the amount claimed is for damage or property that the coverage in force on the date of loss does not cover.",
  INCOMPLETE_FNOL: "Part of the amount claimed could not be confirmed from the information provided with your claim.",
};

/** The reviewer's basis for a reduction: plain-language explanation and the provision they cited, if any. */
export function reductionBasis(claim: ClaimRecord): { explanation?: string; provision?: string } {
  const final = claim.review?.final;
  const code = final?.reasonCode?.trim().toUpperCase();
  const provision = oneLine(final?.denialProvision ?? claim.decision?.provision, 1_000);
  return { ...(code && REDUCTION_EXPLANATIONS[code] ? { explanation: REDUCTION_EXPLANATIONS[code] } : {}), ...(provision ? { provision } : {}) };
}

function acceptanceDoc(c: LetterContext): LetterDoc {
  const { claim, insurer } = c;
  const breakdown = acceptanceBreakdown(claim);
  const amount = formatUsd(breakdown.payoutCents);
  const payment: Block[] = [{ type: "facts", label: "Payment breakdown", rows: breakdown.rows }];
  const coverage = claim.verification?.coverageMatched;
  if (coverage) {
    const special = breakdown.specialLimits.length
      ? `, applying the special limit${breakdown.specialLimits.length === 1 ? "" : "s"} your policy sets for some kinds of property (shown above),`
      : "";
    payment.push({
      type: "paragraph",
      text: `We calculate the payment by subtracting your ${formatUsd(coverage.deductibleCents)} deductible from the amount of your loss${special} and paying up to your ${coverage.name} limit of ${formatUsd(coverage.limitCents)}.`,
    });
  }

  const sections: LetterSection[] = [{ heading: "Your payment", blocks: payment }];
  if (breakdown.adjustmentCents < 0) {
    // A downward adjustment is a partial denial: explain the basis and quote any provision the reviewer cited.
    const basis = reductionBasis(claim);
    const why: Block[] = [
      { type: "paragraph", text: `After reviewing your documents, we reduced the calculated amount by ${formatUsd(-breakdown.adjustmentCents)}.${basis.explanation ? ` ${basis.explanation}` : ""}` },
    ];
    if (basis.provision) {
      why.push({ type: "paragraph", text: "This reduction is based on the following provision of your policy:" });
      why.push({ type: "quote", text: basis.provision, caption: `Policy ${maskPolicyNumber(policyNumberOf(claim))}` });
    }
    why.push({
      type: "paragraph",
      text: "If you disagree with this reduction or have information we haven't seen, send it to us — we will review it and tell you in writing whether it changes the amount. You can also call or write to us for a detailed explanation of the adjustment.",
    });
    sections.push({ heading: "Why the amount was reduced", blocks: why });
  }

  const deductibleOnly = coverage !== undefined && breakdown.lossCents > 0 && breakdown.lossCents <= coverage.deductibleCents;
  const timing: Block[] =
    breakdown.payoutCents > 0
      ? [
          { type: "paragraph", text: `We will send your payment of ${amount} electronically to the account on file. You will receive a separate confirmation with your payment reference as soon as it is issued.` },
          { type: "paragraph", text: "Electronic payments usually arrive within 1–3 business days after they are sent." },
        ]
      : [
          {
            type: "paragraph",
            text: deductibleOnly && coverage
              ? `Because the amount of your loss does not exceed your ${formatUsd(coverage.deductibleCents)} deductible, no payment is due on this claim.`
              : "Based on our review, no payment is due on this claim.",
          },
        ];
  sections.push({ heading: "How and when you will be paid", blocks: timing });
  sections.push({
    heading: "If something was missed",
    blocks: [
      { type: "paragraph", text: "If you find more damage from this loss, or you believe something was missed, send us the details and we will review them." },
      contactFacts(insurer),
    ],
  });

  return {
    subject: `Your claim ${claim.id} is approved: ${amount}`,
    title: "Your claim is approved",
    preheader: `We approved claim ${claim.id} for ${amount}.`,
    date: formatLetterDate(c.date),
    reference: referenceRows(c, [
      { label: "Decision", value: "Approved" },
      { label: "Approved amount", value: amount, strong: true },
    ]),
    greeting: greeting(c.recipientName),
    opening: openingFor("decision_acceptance", c),
    sections,
    closingNote: "Thank you for your patience while we reviewed your claim.",
    regulatoryRefs: [...LETTER_REFS.decision_acceptance],
  };
}

/** The facts behind a denial, chosen to match the provision relied on (no internal scoring language). */
export function denialFacts(claim: ClaimRecord, policy: Policy | undefined, provision: string): string[] {
  const v = claim.verification;
  const facts: string[] = [];
  const p = provision.toLowerCase();
  const masked = maskPolicyNumber(policyNumberOf(claim));
  const lossDate = lossDateOf(claim);

  const periodRelated = /policy period|in force|lapse|expir|cancel/.test(p) || (v !== undefined && v.policyFound && !v.policyInForceAtLoss);
  if (periodRelated && policy) {
    const loss = lossDate ? new Date(lossDate).getTime() : NaN;
    const start = new Date(policy.effectiveDate).getTime();
    const end = new Date(policy.expirationDate).getTime();
    const when = Number.isNaN(loss) ? "" : loss > end ? ", after the policy period ended" : loss < start ? ", before the policy period began" : "";
    const status = policy.status === "in_force" ? "" : ` Our records show the policy status as ${policy.status.replace("_", " ")}.`;
    facts.push(
      `Policy ${masked} covered the period ${formatLetterDate(policy.effectiveDate)} to ${formatLetterDate(policy.expirationDate)}. The date of loss you reported is ${formatLetterDate(lossDate) || "not confirmed"}${when}.${status}`,
    );
  }
  for (const e of v?.exclusionsTriggered ?? []) {
    if (e.provision === provision || p.includes(e.provision.toLowerCase()) || e.provision.toLowerCase().includes(p)) facts.push(oneLine(e.reason, 400));
  }
  if (v && !v.covered && !v.coverageMatched && v.policyInForceAtLoss) {
    facts.push(`None of the coverages on policy ${masked} applies to ${lossLabel(claim.intake?.lossType)} losses.`);
  }
  // The §7A proofs-of-loss status is internal clock bookkeeping, not a fact the denial rests on.
  const failedChecks = (v?.documentChecks ?? [])
    .filter((d) => !d.passed && !/proofs? of loss/i.test(`${d.check} ${d.detail}`))
    .map((d) => `${oneLine(d.detail, 300).replace(/\.$/, "")}.`);
  if (/duties|condition|cooperat|record|document|notify|police/.test(p) || facts.length === 0) facts.push(...failedChecks);
  return [...new Set(facts)].filter(Boolean);
}

function denialDoc(c: LetterContext): LetterDoc {
  const { claim, insurer, policy } = c;
  const provision = oneLine(claim.decision?.provision, 1_000);
  const exclusion = policy?.exclusions.find((e) => e.provision === provision);
  const facts = denialFacts(claim, policy, provision);
  const asOf = formatLetterDate(c.date);

  const provisionBlocks: Block[] = [
    { type: "paragraph", text: "Our decision is based on the following provision of your policy:" },
    { type: "quote", text: provision, caption: `Policy ${maskPolicyNumber(policyNumberOf(claim))}` },
  ];
  if (exclusion) provisionBlocks.push({ type: "paragraph", text: `In plain terms, this provision excludes: ${oneLine(exclusion.description, 500)}` });

  return {
    subject: `Decision on your claim ${claim.id}`,
    title: "Our decision on your claim",
    preheader: `We have completed our review of claim ${claim.id}.`,
    date: formatLetterDate(c.date),
    reference: referenceRows(c, [{ label: "Decision", value: "Denied" }]),
    greeting: greeting(c.recipientName),
    opening: openingFor("decision_denial", c),
    sections: [
      { heading: "The policy provision we relied on", blocks: provisionBlocks },
      {
        heading: "The facts we relied on",
        blocks: facts.length
          ? [{ type: "list", items: facts.map((text) => ({ text })) }]
          : [{ type: "paragraph", text: `The information in your claim file as of ${asOf}.` }],
      },
      {
        heading: "If you disagree or have more information",
        blocks: [
          {
            type: "paragraph",
            text: "If you have information we haven't seen — such as documents, photos, a police report, receipts, or a statement from someone who saw what happened — please send it to us. We will review it and tell you in writing whether it changes our decision.",
          },
          { type: "paragraph", text: sendInstructions(c) },
          { type: "paragraph", text: `You can also ask us to explain this decision in more detail. Call ${insurer.claimsPhone} (${insurer.claimsHours}) or email ${insurer.claimsEmail}.` },
        ],
      },
      {
        heading: "Your rights",
        blocks: [{ type: "paragraph", text: "If you have concerns about how your claim was handled, you may contact your state's insurance department." }],
      },
    ],
    closingNote: "We understand this is not the outcome you hoped for, and we are here to answer your questions.",
    regulatoryRefs: [...LETTER_REFS.decision_denial],
  };
}

/** Claimant-facing wording per payout status — one source for the subject, title, status row and opening. */
const PAYOUT_WORDING: Record<PaymentRecord["status"], { status: string; title: string; subject: string; opening: string; inTransit: boolean }> = {
  processing: {
    status: "On its way to your bank",
    title: "Your payment is on its way",
    subject: "Payment on its way",
    opening: "Your claim payment is on its way. Here are the details for your records.",
    inTransit: true,
  },
  posted: { status: "Sent to your bank", title: "Your payment has been sent", subject: "Payment sent", opening: "We've sent your claim payment. Here are the details for your records.", inTransit: false },
  failed: { status: "Not completed — we will contact you", title: "About your claim payment", subject: "Payment update", opening: "We have an update about your claim payment.", inTransit: false },
  returned: { status: "Returned by your bank — we will contact you", title: "About your claim payment", subject: "Payment update", opening: "We have an update about your claim payment.", inTransit: false },
  canceled: { status: "Canceled — we will contact you", title: "About your claim payment", subject: "Payment update", opening: "We have an update about your claim payment.", inTransit: false },
};

/** Subject and title for a payout that replaces one the bank returned (the rest of the wording is unchanged). */
const RESENT_WORDING: Partial<Record<PaymentRecord["status"], { title: string; subject: string }>> = {
  processing: { title: "Your replacement payment is on its way", subject: "Replacement payment on its way" },
  posted: { title: "Your payment has been re-sent", subject: "Payment re-sent" },
};

/**
 * Earlier payouts the bank returned. Only a posted payout gets a confirmation letter, and a posted payout can only end as
 * `returned`, so these are the ones the claimant may already hold a "Payment sent" letter for. Failed and canceled
 * attempts never reached the claimant and are not mentioned.
 */
function returnedAttempts(payment: PaymentRecord | undefined): NonNullable<PaymentRecord["previousAttempts"]> {
  return (payment?.previousAttempts ?? []).filter((a) => a.status === "returned");
}

function payoutWording(payment: PaymentRecord | undefined) {
  const status = payment?.status ?? "processing";
  const base = PAYOUT_WORDING[status] ?? PAYOUT_WORDING.processing;
  const resent = returnedAttempts(payment).length > 0 ? RESENT_WORDING[status] : undefined;
  return resent ? { ...base, ...resent } : base;
}

/** Says which earlier payout(s) the bank returned, so a second payment letter does not read as a second payment. */
function returnedPaymentNotice(payment: PaymentRecord | undefined): Block[] {
  const returned = returnedAttempts(payment);
  const last = returned.at(-1);
  if (!last) return [];
  const on = formatLetterDate(last.updatedAt);
  const text =
    returned.length === 1
      ? `Your earlier payment (reference ${last.outboundPaymentId}) was returned by your bank on ${on}. This payment replaces it; you have not been paid twice.`
      : `Your earlier payments (references ${returned.map((a) => a.outboundPaymentId).join(", ")}) were returned by your bank, most recently on ${on}. This payment replaces them; you have not been paid twice.`;
  return [{ type: "paragraph", text }];
}

function paymentConfirmationDoc(c: LetterContext): LetterDoc {
  const { claim, insurer } = c;
  const payment = claim.payment;
  const wording = payoutWording(payment);
  const amountCents = payment?.amountCents ?? claim.decision?.payoutCents ?? 0;
  const amount = formatUsd(amountCents);
  const sentAt = payment?.createdAt ?? c.date;
  const arriveBy = formatLetterDate(addBusinessDays(sentAt, 3));
  const delivering = !payment || payment.status === "processing" || payment.status === "posted";
  const rows: FactRow[] = [{ label: payment?.status === "posted" ? "Amount paid" : "Amount", value: amount, strong: true }];
  if (payment) {
    rows.push({ label: "Payment reference", value: payment.outboundPaymentId });
    rows.push({ label: "Date sent", value: formatLetterDate(payment.createdAt) });
    rows.push({ label: "Status", value: wording.status });
    // The live payout adapter does not set a statement descriptor, so only show one the sandbox actually set.
    if (payment.mode !== "live" && payment.statementDescriptor) rows.push({ label: "On your bank statement", value: payment.statementDescriptor });
  }
  if (wording.inTransit) rows.push({ label: "Expected to arrive", value: `By ${arriveBy}` });

  const help: Block[] = delivering
    ? [{ type: "paragraph", text: `Electronic payments usually arrive within 1–3 business days after they are sent. If yours hasn't arrived by ${arriveBy}, call us at ${insurer.claimsPhone} and have your payment reference handy.` }]
    : [{ type: "paragraph", text: `Your payment did not go through. We will contact you to arrange another payment; you can also call us at ${insurer.claimsPhone} and have your payment reference handy.` }];

  return {
    subject: `${wording.subject} for claim ${claim.id}: ${amount}`,
    title: wording.title,
    preheader: wording.inTransit ? `Your payment of ${amount} for claim ${claim.id} is on its way, expected by ${arriveBy}.` : `${wording.subject}: ${amount} for claim ${claim.id}.`,
    date: formatLetterDate(c.date),
    reference: referenceRows(c),
    greeting: greeting(c.recipientName),
    opening: openingFor("payment_confirmation", c),
    sections: [
      { heading: "Payment details", blocks: [...(delivering ? returnedPaymentNotice(payment) : []), { type: "facts", label: "Payment details", rows }] },
      { heading: delivering ? "If your payment hasn't arrived" : "What happens next", blocks: help },
    ],
    closingNote: "Thank you for your patience throughout your claim.",
    regulatoryRefs: [...LETTER_REFS.payment_confirmation],
  };
}

const BUILDERS: Record<CommunicationKind, (c: LetterContext) => LetterDoc> = {
  acknowledgment: acknowledgmentDoc,
  info_request: infoRequestDoc,
  status_update: statusUpdateDoc,
  decision_acceptance: acceptanceDoc,
  decision_denial: denialDoc,
  payment_confirmation: paymentConfirmationDoc,
};

export function buildLetterDoc(kind: CommunicationKind, c: LetterContext): LetterDoc {
  const doc = BUILDERS[kind](c);
  return isThirdParty(c.claim) ? { ...doc, thirdPartyClaimant: true } : doc;
}

/** Builds the full letter (subject, plain text, self-contained HTML, regulatory references). */
export function buildLetter(kind: CommunicationKind, c: LetterContext): Letter {
  const doc = buildLetterDoc(kind, c);
  return { subject: doc.subject, text: renderText(doc, c.insurer), html: renderHtml(doc, c.insurer), regulatoryRefs: [...doc.regulatoryRefs] };
}
