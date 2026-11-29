/**
 * Communications agent — LLM contract. In llm mode the model writes ONLY the short personalized opening
 * paragraph of a letter; every regulatory element (dates, amounts, provisions, forms, deadlines) is built
 * by code in ./templates. The opening is screened before use and the template opening is the fallback.
 *
 * Both directions cross a trust boundary:
 *  - in:  the claimant's first name, the loss summary and the status reason (which can carry reviewer-entered
 *         items) are fenced with wrapUntrusted; the system prompt ends with UNTRUSTED_CONTENT_POLICY;
 *  - out: screenOpening applies the letter-specific rules below AND the shared outbound screen
 *         (screenModelText: off-domain links, payment-redirect language, credential requests, hidden
 *         characters, echoed injections). Openings may carry no links at all.
 */
import { z } from "zod";
import { screenModelText, UNTRUSTED_CONTENT_POLICY, wrapUntrusted, type ScreenReason } from "@/core/guardrails";
import type { ClaimRecord, CommunicationKind } from "@/core/types";
import { oneLine } from "./format";

export const COMMS_SYSTEM_PROMPT = `You are the Communications Agent of a property & casualty insurer's claims desk. You write the opening paragraph of letters to claimants — people who have just had a car accident, a burst pipe, a theft — so the tone matters.

YOUR TASK
Write ONE opening paragraph (2 or 3 sentences, at most 70 words) for the letter type you are given. The rest of the letter — dates, amounts, policy provisions, forms, deadlines, next steps and contact details — is generated separately and will follow your paragraph.

STYLE
- Plain, warm, human language at about an 8th-grade reading level. Address the reader as "you".
- Be specific to the facts provided (what happened, what this letter is about), without repeating the letter's details.
- Acknowledgment: thank them for reporting the loss and acknowledge it is stressful.
- Information request or status update: explain briefly that you are still working on the claim and need their help or more time; no blame.
- Acceptance: share the good news simply.
- Denial: be respectful and empathetic, state plainly that the claim cannot be paid, and say the letter explains why. Do not apologize for the policy terms or soften the decision into ambiguity.
- Payment confirmation: confirm the payment has been sent.

STRICT RULES
- Do not state any dollar amount, date, deadline, number of days, claim number, policy number or policy provision.
- Do not promise outcomes, payments or timelines, and do not give legal advice or legal conclusions.
- Do not speculate about fault, fraud or the claimant's honesty.
- No greeting ("Dear …") and no sign-off; no links, no markdown, no lists.
- Never mention that you are an AI or that the letter was generated.

OUTPUT
Return JSON: { "opening": "<the paragraph>" }.

${UNTRUSTED_CONTENT_POLICY}
Never ask the reader to send money, pay a fee or deductible, change bank or payment details, or share passwords, codes or account numbers — the insurer never asks for these in a letter.`;

export const LetterOpeningSchema = z.object({
  opening: z.string(),
});

export type LetterOpening = z.infer<typeof LetterOpeningSchema>;

/**
 * Compact JSON facts for the opening — no identifiers, amounts or dates (the model must not restate them).
 * Claimant- and reviewer-derived text is fenced as untrusted.
 */
export function buildOpeningPrompt(kind: CommunicationKind, claim: ClaimRecord, recipientName: string, opts: { reason?: string; itemsRequested?: number } = {}): string {
  const firstName = oneLine(recipientName, 80).split(" ")[0] ?? "";
  return JSON.stringify({
    letterType: kind,
    claimantFirstName: /^unknown$/i.test(firstName) ? "" : wrapUntrusted("claimant.first_name", firstName, { maxChars: 80 }),
    lossType: claim.intake?.lossType ?? "other",
    whatHappened: wrapUntrusted("claim.summary", oneLine(claim.intake?.summary ?? claim.submission.narrative, 400).replace(/\$\s?[\d,.]+/g, "[amount]")),
    decision: claim.decision?.outcome ?? "",
    statusReason: wrapUntrusted("status.reason", oneLine(opts.reason, 300)),
    itemsRequested: opts.itemsRequested ?? 0,
  });
}

/** Letter-specific rules (on top of the shared outbound screen): the code template owns every fact. */
const FORBIDDEN: readonly (readonly [OpeningRule, RegExp])[] = [
  ["amount", /\$\s?\d/],
  ["deadline", /\b\d{1,2}\s*(?:business\s+)?days?\b/i],
  ["date", /\b(?:19|20)\d{2}\b/],
  ["claim_number", /\bCLM-\d/i],
  ["link", /https?:\/\/|www\./i],
  ["ai_disclosure", /\bas an ai\b|\blanguage model\b/i],
  ["greeting", /^\s*dear\b/i],
  ["markup", /[<>]/],
];
const MIN_OPENING_CHARS = 20;
export const MAX_OPENING_CHARS = 600;

export type OpeningRule = "too_short" | "too_long" | "amount" | "deadline" | "date" | "claim_number" | "link" | "ai_disclosure" | "greeting" | "markup";

export interface OpeningScreen {
  /** The cleaned paragraph when it passes every rule. */
  opening?: string;
  /** Every rule it broke (letter rules first, then the shared outbound screen's reasons). */
  reasons: (OpeningRule | ScreenReason)[];
}

/**
 * Screens an LLM-written opening against the letter rules (no amounts, deadlines, dates, identifiers, links,
 * markup, greeting or AI disclosure; 20–600 characters) and the shared outbound screen (screenModelText).
 * `allowedDomains` only matters to the shared screen — the letter rules forbid links outright.
 */
export function screenOpeningDetailed(raw: string, opts: { allowedDomains?: readonly string[] } = {}): OpeningScreen {
  const text = oneLine(raw, 2_000);
  const reasons: (OpeningRule | ScreenReason)[] = [];
  if (text.length < MIN_OPENING_CHARS) reasons.push("too_short");
  if (text.length > MAX_OPENING_CHARS) reasons.push("too_long");
  for (const [rule, re] of FORBIDDEN) if (re.test(text)) reasons.push(rule);
  const shared = screenModelText(text, { allowedDomains: opts.allowedDomains ?? [], maxChars: MAX_OPENING_CHARS });
  for (const r of shared.reasons) if (!reasons.includes(r)) reasons.push(r);
  return reasons.length === 0 ? { opening: text, reasons } : { reasons };
}

/**
 * Screens an LLM-written opening. Returns the cleaned paragraph, or undefined when it breaks a rule — the
 * template opening is used instead (and the caller audits `openingAccepted: false`).
 */
export function screenOpening(raw: string, opts: { allowedDomains?: readonly string[] } = {}): string | undefined {
  return screenOpeningDetailed(raw, opts).opening;
}
