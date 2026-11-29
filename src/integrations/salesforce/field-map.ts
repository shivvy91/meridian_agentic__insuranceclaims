/**
 * Intended Salesforce Financial Services Cloud (insurance data model) field mapping.
 *
 * One object per sObject: `field API name → value builder`. A builder returning `undefined` means "not known
 * (yet)" and the field is omitted from the write; `null` would clear it.
 *
 * ── VERIFY AGAINST YOUR ORG BEFORE GOING LIVE ────────────────────────────────────────────────────────────────
 * The field API names below are BEST-EFFORT and have NOT been verified against a live FSC org. The insurance
 * objects (InsurancePolicy, API 47.0+; Claim / ClaimParticipant / ClaimItem / ClaimCoverage / ClaimPaymentSummary,
 * API 51.0+) vary by release, permission-set licence, and org customization. The live adapter therefore
 * describes each sObject and DROPS any field the org does not expose as createable/updateable; dropped
 * fields are reported (`CrmWriteResult.droppedFields` → `claim.crm.warnings`) instead of failing the write.
 * Per-field tags:
 *   [std]    standard Salesforce platform field — stable name
 *   [fsc]    FSC insurance field — name best-effort; confirm in Setup › Object Manager
 *   [custom] Meridian custom field — must be created in the org (no packaged metadata ships with the POC)
 *
 * Every object also carries the configurable external-id field (`config.salesforce.externalIdField`, default
 * `Meridian_External_Id__c`, [custom] Text(255) · External ID · Unique) used for idempotent upserts. It travels
 * in the upsert URL, so it is deliberately absent from these maps; `FSC_EXTERNAL_IDS` builds its values.
 *
 * Picklist values (Claim Status, Claim/Loss Type, Policy Type/Status, Participant Role, Case Status/Origin)
 * are ILLUSTRATIVE: a restricted picklist rejects values it does not define, so align them with the org.
 */
import type { SObjectFields } from "@/core/integrations";
import type {
  Cents,
  ClaimRecord,
  DamagedItem,
  FnolSubmission,
  IntakeResult,
  LineOfBusiness,
  PaymentRecord,
  Policy,
  VerificationResult,
} from "@/core/types";

export const FSC_OBJECTS = [
  "Account",
  "InsurancePolicy",
  "Claim",
  "ClaimParticipant",
  "ClaimItem",
  "ClaimCoverage",
  "ClaimPaymentSummary",
  "Case",
] as const;
export type FscObject = (typeof FSC_OBJECTS)[number];

export function isFscObject(name: string): name is FscObject {
  return (FSC_OBJECTS as readonly string[]).includes(name);
}

export type FieldValue = string | number | boolean | null | undefined;
export type FieldBuilders<I> = Readonly<Record<string, (input: I) => FieldValue>>;

/* ───────────────────────────── Value conversions ───────────────────────────── */

/** Salesforce currency fields hold decimal amounts; the domain keeps integer cents and converts only here. */
export function centsToAmount(cents: Cents): number {
  return Math.round(cents) / 100;
}

/** ISO date or date-time → Salesforce DateTime (UTC ISO-8601). A bare date is read as UTC midnight. */
export function toSfDateTime(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z` : value;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

/** ISO date or date-time → Salesforce Date (YYYY-MM-DD, UTC). */
export function toSfDate(value: string | undefined): string | undefined {
  return toSfDateTime(value)?.slice(0, 10);
}

function truncate(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/* ───────────────────────────── Illustrative picklists ───────────────────────────── */

/** Claim.Status values Meridian writes (illustrative — match them to the org's Claim Status picklist). */
export const FSC_CLAIM_STATUS = {
  open: "Open",
  underReview: "Under Review",
  approved: "Approved",
  denied: "Denied",
  paid: "Paid",
  closed: "Closed",
} as const;
export type FscClaimStatus = (typeof FSC_CLAIM_STATUS)[keyof typeof FSC_CLAIM_STATUS];

/**
 * Meridian claim state → FSC Claim.Status: paid → "Paid", approved → "Approved", denied → "Denied",
 * awaiting a human (review or requested information) → "Under Review"; otherwise "Open" while in flight.
 */
export function fscClaimStatus(claim: ClaimRecord): FscClaimStatus {
  if (claim.status === "paid" || claim.payment?.status === "posted") return FSC_CLAIM_STATUS.paid;
  if (claim.decision?.outcome === "denied") return FSC_CLAIM_STATUS.denied;
  if (claim.decision?.outcome === "approved") return FSC_CLAIM_STATUS.approved;
  if (claim.status === "awaiting_human" || claim.status === "info_requested") return FSC_CLAIM_STATUS.underReview;
  if (claim.status === "closed") return FSC_CLAIM_STATUS.closed;
  return FSC_CLAIM_STATUS.open;
}

const LINE_OF_BUSINESS_LABEL: Record<LineOfBusiness, string> = {
  auto: "Auto",
  homeowners: "Homeowners",
  renters: "Renters",
  commercial_property: "Commercial Property",
};

export function lineOfBusinessLabel(lob: LineOfBusiness | undefined): string | undefined {
  return lob ? LINE_OF_BUSINESS_LABEL[lob] : undefined;
}

const LOSS_TYPE_LABEL: Record<string, string> = {
  collision: "Collision",
  water_damage: "Water Damage",
  theft: "Theft",
  fire: "Fire",
  wind_hail: "Wind and Hail",
  vandalism: "Vandalism",
  glass: "Glass",
  other: "Other",
};

/** Normalized loss type → picklist label; unknown types are title-cased ("hail_storm" → "Hail Storm"). */
export function lossTypeLabel(lossType: string): string {
  return LOSS_TYPE_LABEL[lossType] ?? lossType.split(/[_\s]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
}

const POLICY_STATUS_LABEL: Record<Policy["status"], string> = { in_force: "In Force", lapsed: "Lapsed", cancelled: "Cancelled" };

/** Standard Case.Origin values are Phone / Email / Web; agent-filed FNOLs arrive by phone in practice. */
const CASE_ORIGIN: Record<FnolSubmission["channel"], string> = { web: "Web", api: "Web", email: "Email", phone: "Phone", agent: "Phone" };

function caseStatus(claim: ClaimRecord): "New" | "Working" | "Closed" {
  if (claim.status === "closed" || claim.status === "paid" || claim.status === "denied") return "Closed";
  if (claim.status === "awaiting_human" || claim.status === "info_requested" || claim.status === "approved") return "Working";
  return "New";
}

/**
 * Amount actually disbursed on a payout. A processing payout counts (funds are committed on the rail, as with
 * an issued check); failed / returned / canceled payouts disbursed nothing.
 */
export function disbursedCents(payment: PaymentRecord): Cents {
  return payment.status === "posted" || payment.status === "processing" ? payment.amountCents : 0;
}

/* ───────────────────────────── Mapping inputs ───────────────────────────── */

export interface AccountInput {
  name: string;
  email?: string;
  phone?: string;
  /** Two-letter state of the insured risk. */
  state?: string;
}

export interface InsurancePolicyInput {
  policy: Policy;
  /** Account of the named insured, once known. */
  accountId?: string;
}

export interface ClaimInput {
  claim: ClaimRecord;
  accountId?: string;
  policyId?: string;
}

export interface ClaimParticipantInput {
  claimId: string;
  claimant: IntakeResult["claimant"];
  /** Account representing the claimant (the policyholder's when the claimant is the insured). */
  accountId?: string;
}

export interface ClaimItemInput {
  claimId: string;
  participantId?: string;
  item: DamagedItem;
  /** 1-based line number on the claim. */
  lineNumber: number;
}

export type MatchedCoverage = NonNullable<VerificationResult["coverageMatched"]>;

export interface ClaimCoverageInput {
  claimId: string;
  coverage: MatchedCoverage;
  reserveCents: Cents;
}

export interface ClaimPaymentSummaryInput {
  claim: ClaimRecord;
  claimId: string;
  payment: PaymentRecord;
  payeeAccountId?: string;
}

export interface CaseInput {
  claim: ClaimRecord;
  accountId?: string;
  claimId?: string;
}

/* ───────────────────────────── Field maps (one per sObject) ───────────────────────────── */

export const ACCOUNT_FIELDS = {
  Name: (a) => a.name, // [std]
  Phone: (a) => a.phone, // [std]
  PersonEmail: (a) => a.email, // [std] Person Accounts only — dropped (with a warning) in business-account orgs
  BillingState: (a) => a.state, // [std]
} satisfies FieldBuilders<AccountInput>;

export const INSURANCE_POLICY_FIELDS = {
  Name: ({ policy }) => policy.policyNumber, // [std] FSC convention: Name = policy number
  NameInsuredId: ({ accountId }) => accountId, // [fsc] lookup → Account (named insured)
  PolicyType: ({ policy }) => LINE_OF_BUSINESS_LABEL[policy.lineOfBusiness], // [fsc] picklist (illustrative)
  Status: ({ policy }) => POLICY_STATUS_LABEL[policy.status], // [fsc] picklist (illustrative)
  EffectiveDate: ({ policy }) => toSfDateTime(policy.effectiveDate), // [fsc] DateTime
  ExpirationDate: ({ policy }) => toSfDateTime(policy.expirationDate), // [fsc] DateTime
  Meridian_Risk_State__c: ({ policy }) => policy.state, // [custom] selects the MDL-902 regulatory profile
} satisfies FieldBuilders<InsurancePolicyInput>;

export const CLAIM_FIELDS = {
  Name: ({ claim }) => claim.id, // [std] claim number shown to claimants and adjusters
  AccountId: ({ accountId }) => accountId, // [fsc] lookup → Account
  PolicyNumberId: ({ policyId }) => policyId, // [fsc] lookup → InsurancePolicy
  ClaimType: ({ claim }) => lineOfBusinessLabel(claim.intake?.lineOfBusiness), // [fsc] picklist (illustrative)
  LossType: ({ claim }) => (claim.intake ? lossTypeLabel(claim.intake.lossType) : undefined), // [fsc] picklist (illustrative)
  LossDate: ({ claim }) => toSfDateTime(claim.intake?.lossDate ?? claim.submission.lossDate), // [fsc] DateTime
  ReportedDate: ({ claim }) => toSfDateTime(claim.submission.receivedAt), // [fsc] notification of claim — starts the MDL-902 §6A clock
  Status: ({ claim }) => fscClaimStatus(claim), // [fsc] picklist (illustrative, FSC_CLAIM_STATUS)
  Summary: ({ claim }) => truncate(claim.intake?.summary, 1_000), // [fsc]
  EstimatedAmount: ({ claim }) => (claim.intake ? centsToAmount(claim.intake.estimatedLossCents) : undefined), // [fsc] currency
  ApprovedAmount: ({ claim }) => (claim.decision ? centsToAmount(claim.decision.payoutCents) : undefined), // [fsc] currency (0 on denial)
  FinalizedDate: ({ claim }) => toSfDateTime(claim.decision?.decidedAt), // [fsc] DateTime
  // §7A: the claim file must carry the specific provision a denial relies on.
  Meridian_Denial_Provision__c: ({ claim }) => (claim.decision?.outcome === "denied" ? claim.decision.provision : undefined), // [custom]
} satisfies FieldBuilders<ClaimInput>;

export const CLAIM_PARTICIPANT_FIELDS = {
  ClaimId: ({ claimId }) => claimId, // [fsc] master-detail → Claim
  ParticipantId: ({ accountId }) => accountId, // [fsc] lookup → Account (unset for third parties without an Account)
  ParticipantRole: () => "Claimant", // [fsc] picklist (illustrative)
  Meridian_Claimant_Name__c: ({ claimant }) => claimant.name, // [custom]
  Meridian_Relationship__c: ({ claimant }) => (claimant.role === "insured" ? "Named Insured" : "Third Party"), // [custom]
} satisfies FieldBuilders<ClaimParticipantInput>;

export const CLAIM_ITEM_FIELDS = {
  ClaimId: ({ claimId }) => claimId, // [fsc] master-detail → Claim
  ClaimParticipantId: ({ participantId }) => participantId, // [fsc] lookup → ClaimParticipant
  Name: ({ item }) => truncate(item.description, 80), // [std]
  Description: ({ item }) => truncate(item.description, 1_000), // [fsc]
  EstimatedAmount: ({ item }) => centsToAmount(item.estimatedCents), // [fsc] currency
  Meridian_Item_Category__c: ({ item }) => item.category, // [custom]
  Meridian_Line_Number__c: ({ lineNumber }) => lineNumber, // [custom]
} satisfies FieldBuilders<ClaimItemInput>;

export const CLAIM_COVERAGE_FIELDS = {
  ClaimId: ({ claimId }) => claimId, // [fsc] master-detail → Claim
  Name: ({ coverage }) => truncate(coverage.name, 80), // [std]
  ReserveAmount: ({ reserveCents }) => centsToAmount(reserveCents), // [fsc] currency — verification's case reserve; 0 once a denial releases it
  LimitAmount: ({ coverage }) => centsToAmount(coverage.limitCents), // [fsc] currency
  DeductibleAmount: ({ coverage }) => centsToAmount(coverage.deductibleCents), // [fsc] currency
  Meridian_Coverage_Code__c: ({ coverage }) => coverage.code, // [custom] e.g. COLL, DWELL
} satisfies FieldBuilders<ClaimCoverageInput>;

export const CLAIM_PAYMENT_SUMMARY_FIELDS = {
  ClaimId: ({ claimId }) => claimId, // [fsc] lookup → Claim
  Name: ({ claim }) => `${claim.id} payout`, // [std] auto-number in some orgs (then dropped)
  TotalPaymentAmount: ({ payment }) => centsToAmount(disbursedCents(payment)), // [fsc] currency
  PayeeId: ({ payeeAccountId }) => payeeAccountId, // [fsc] lookup → Account
  PaymentDate: ({ payment }) => toSfDateTime(payment.status === "posted" ? payment.updatedAt : payment.createdAt), // [fsc] DateTime
  Meridian_Payment_Reference__c: ({ payment }) => payment.outboundPaymentId, // [custom] Stripe OutboundPayment id (obp_…)
  Meridian_Payment_Status__c: ({ payment }) => payment.status, // [custom] processing | posted | failed | returned | canceled
} satisfies FieldBuilders<ClaimPaymentSummaryInput>;

export const CASE_FIELDS = {
  Subject: ({ claim }) => truncate(`Claim ${claim.id}${claim.intake ? ` — ${lossTypeLabel(claim.intake.lossType)}` : ""}`, 255), // [std]
  Status: ({ claim }) => caseStatus(claim), // [std] picklist (New / Working / Closed)
  Origin: ({ claim }) => CASE_ORIGIN[claim.submission.channel], // [std] picklist
  AccountId: ({ accountId }) => accountId, // [std] lookup → Account
  Description: ({ claim }) => truncate(claim.intake?.summary, 1_000), // [std]
  Meridian_Claim__c: ({ claimId }) => claimId, // [custom] lookup → Claim
} satisfies FieldBuilders<CaseInput>;

/** Field API names Meridian intends to write, per sObject (the mock org's describe() exposes exactly these). */
export const FSC_FIELD_NAMES: Readonly<Record<FscObject, readonly string[]>> = {
  Account: Object.keys(ACCOUNT_FIELDS),
  InsurancePolicy: Object.keys(INSURANCE_POLICY_FIELDS),
  Claim: Object.keys(CLAIM_FIELDS),
  ClaimParticipant: Object.keys(CLAIM_PARTICIPANT_FIELDS),
  ClaimItem: Object.keys(CLAIM_ITEM_FIELDS),
  ClaimCoverage: Object.keys(CLAIM_COVERAGE_FIELDS),
  ClaimPaymentSummary: Object.keys(CLAIM_PAYMENT_SUMMARY_FIELDS),
  Case: Object.keys(CASE_FIELDS),
};

/** Evaluates a field map; `undefined` values are omitted. */
export function buildFields<I>(builders: FieldBuilders<I>, input: I): SObjectFields {
  const out: SObjectFields = {};
  for (const [field, build] of Object.entries(builders)) {
    const value = build(input);
    if (value !== undefined) out[field] = value;
  }
  return out;
}

/* ───────────────────────────── External ids (BUILD_SPEC §3.2) ───────────────────────────── */

/** Values of the external-id field per record — re-running a sync upserts onto the same records. */
export const FSC_EXTERNAL_IDS = {
  /** Holder email (case-insensitive); a claimant with no email gets a claim-scoped Account. */
  account: (email: string | undefined, claimId: string): string => email?.trim().toLowerCase() || `${claimId}:account`,
  policy: (policyNumber: string): string => policyNumber.trim().toUpperCase(),
  claim: (claimId: string): string => claimId,
  participant: (claimId: string): string => `${claimId}:participant:claimant`,
  item: (claimId: string, lineNumber: number): string => `${claimId}:item:${lineNumber}`,
  coverage: (claimId: string, coverageCode: string): string => `${claimId}:coverage:${coverageCode}`,
  paymentSummary: (claimId: string): string => `${claimId}:payment-summary`,
  case: (claimId: string): string => `${claimId}:case`,
} as const;
