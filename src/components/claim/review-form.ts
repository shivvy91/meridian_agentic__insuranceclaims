/**
 * Pure model for the human-review form (client-safe: no server imports). Validation mirrors the
 * server's rules in src/core/hitl.ts so reviewers get inline feedback before the round trip; the
 * server remains the authority and its message is shown verbatim if it disagrees.
 */
import type { HumanDecision, HumanReviewInput } from "@/core/types";

export const REASON_CODES = [
  { code: "BETTERMENT_REMOVED", label: "Betterment removed from estimate" },
  { code: "DUTIES_AFTER_LOSS", label: "Duties after loss not met" },
  { code: "NO_COVERAGE_IN_FORCE", label: "No coverage in force at date of loss" },
  { code: "INCOMPLETE_FNOL", label: "Incomplete first notice of loss" },
  { code: "COVERAGE_CONFIRMED", label: "Coverage confirmed as recommended" },
  { code: "OTHER", label: "Other (explain in notes)" },
] as const;

export type ReasonCode = (typeof REASON_CODES)[number]["code"];

export const DECISION_OPTIONS: readonly { value: HumanDecision; label: string; help: string }[] = [
  { value: "approve", label: "Approve", help: "Pay the agent-recommended amount." },
  { value: "adjust", label: "Adjust amount", help: "Approve a different payable amount." },
  { value: "deny", label: "Deny", help: "Written denial citing the specific policy provision (MDL-902 §7A)." },
  { value: "request_info", label: "Request information", help: "Send an itemized request (MDL-902 §6D); the claim stays open." },
];

/** Reason code to pre-select for a decision, until the reviewer picks one explicitly. */
export function suggestedReasonCode(decision: HumanDecision | "", recommendation?: "approve" | "deny" | "investigate"): ReasonCode | "" {
  switch (decision) {
    case "approve":
      return "COVERAGE_CONFIRMED";
    case "request_info":
      return "INCOMPLETE_FNOL";
    case "deny":
      return recommendation === "deny" ? "NO_COVERAGE_IN_FORCE" : "";
    default:
      return "";
  }
}

const DOLLARS_RE = /^\d{1,9}(\.\d{0,2})?$/;

/**
 * "$16,200.50" / "16200.5" / "16200" → integer cents, parsed from the string (no float arithmetic).
 * Returns null for anything that is not a non-negative amount with at most two decimals.
 */
export function parseDollarsToCents(input: string): number | null {
  const cleaned = input.trim().replace(/^\$/, "").replace(/,/g, "").trim();
  if (!DOLLARS_RE.test(cleaned)) return null;
  const [whole, fraction = ""] = cleaned.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

/** Integer cents → "16200.00" for an editable amount field. */
export function centsToDollarInput(cents: number | undefined): string {
  if (cents === undefined || !Number.isFinite(cents)) return "";
  const whole = Math.trunc(cents / 100);
  const fraction = Math.abs(cents % 100)
    .toString()
    .padStart(2, "0");
  return `${whole}.${fraction}`;
}

export interface ReviewFormState {
  reviewer: string;
  decision: HumanDecision | "";
  amount: string;
  provision: string;
  /** Prefilled checklist items (from intake.missingInformation) and whether each is selected. */
  checklist: { text: string; checked: boolean }[];
  /** Free-text extra items, one per line. */
  customItems: string;
  notes: string;
  reasonCode: ReasonCode | "";
}

export type ReviewField = "reviewer" | "decision" | "amount" | "provision" | "infoRequested" | "notes";

export interface ReviewFormContext {
  /** Matched coverage limit; adjusted amounts above it are rejected (the server enforces the same). */
  coverageLimitCents?: number;
  /** The claimant is a third party: approve and adjust are refused (the server enforces the same). */
  thirdPartyClaimant?: boolean;
}

/**
 * Why approve and adjust are refused on a third-party claim. Verbatim copy of THIRD_PARTY_PAYMENT_REFUSAL in
 * src/core/hitl.ts (this module stays free of server imports); a test pins them equal.
 */
export const THIRD_PARTY_PAYMENT_REFUSAL =
  "The claimant is a third party, not the insured. A third-party claim is decided under the insured's liability coverage once liability is established; this proof of concept models first-party coverage only, so it cannot be approved or paid here. Deny it citing the basis relied on, or request information.";

/** Why a decision is not available for this claim (shown before submit), or undefined when it is. */
export function decisionUnavailableReason(decision: HumanDecision, ctx: ReviewFormContext = {}): string | undefined {
  return ctx.thirdPartyClaimant && (decision === "approve" || decision === "adjust") ? THIRD_PARTY_PAYMENT_REFUSAL : undefined;
}

export interface ReviewValidation {
  errors: Partial<Record<ReviewField, string>>;
  input?: HumanReviewInput;
}

export function infoItems(state: Pick<ReviewFormState, "checklist" | "customItems">): string[] {
  const picked = state.checklist.filter((i) => i.checked).map((i) => i.text.trim());
  const custom = state.customItems.split("\n").map((l) => l.trim());
  return [...picked, ...custom].filter((item, i, all) => item.length > 0 && all.indexOf(item) === i);
}

const MAX_NOTES = 4_000;
const MAX_PROVISION = 1_000;
const MAX_ITEM = 500;

/** Validates the form and, when valid, returns exactly the HumanReviewInput the API expects. */
export function validateReviewForm(state: ReviewFormState, ctx: ReviewFormContext = {}): ReviewValidation {
  const errors: Partial<Record<ReviewField, string>> = {};
  const reviewer = state.reviewer.trim();
  if (!reviewer) errors.reviewer = "Enter your reviewer handle (recorded in the audit ledger).";
  else if (reviewer.length > 120) errors.reviewer = "Reviewer handle must be 120 characters or fewer.";
  if (state.notes.length > MAX_NOTES) errors.notes = `Notes must be ${MAX_NOTES.toLocaleString("en-US")} characters or fewer.`;
  if (!state.decision) {
    errors.decision = "Choose a decision.";
    return { errors };
  }
  const unavailable = decisionUnavailableReason(state.decision, ctx);
  if (unavailable) {
    errors.decision = unavailable;
    return { errors };
  }

  const base: HumanReviewInput = { reviewer, decision: state.decision };
  const notes = state.notes.trim();
  if (notes) base.notes = notes;
  if (state.reasonCode) base.reasonCode = state.reasonCode;

  let input: HumanReviewInput | undefined;
  switch (state.decision) {
    case "approve":
      input = base;
      break;
    case "adjust": {
      const cents = parseDollarsToCents(state.amount);
      if (cents === null) errors.amount = "Enter the approved amount in dollars, e.g. 16200.00.";
      else if (ctx.coverageLimitCents !== undefined && cents > ctx.coverageLimitCents) {
        errors.amount = `Amount exceeds the matched coverage limit of $${(ctx.coverageLimitCents / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}.`;
      } else input = { ...base, approvedPayoutCents: cents };
      break;
    }
    case "deny": {
      const provision = state.provision.trim();
      if (!provision) errors.provision = "A denial must cite the specific policy provision, condition or exclusion relied on (MDL-902 §7A).";
      else if (provision.length > MAX_PROVISION) errors.provision = `Provision must be ${MAX_PROVISION} characters or fewer.`;
      else input = { ...base, denialProvision: provision };
      break;
    }
    case "request_info": {
      const items = infoItems(state);
      if (items.length === 0) errors.infoRequested = "Select or add at least one item the claimant must provide.";
      else if (items.length > 50) errors.infoRequested = "Request at most 50 items at once.";
      else if (items.some((item) => item.length > MAX_ITEM)) errors.infoRequested = `Each item must be ${MAX_ITEM} characters or fewer.`;
      else input = { ...base, infoRequested: items };
      break;
    }
  }
  return Object.keys(errors).length > 0 ? { errors } : { errors, input };
}
