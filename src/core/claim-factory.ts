/**
 * Claim factory: validates a First Notice of Loss and builds a fresh ClaimRecord (not persisted).
 *
 * The claim's compliance state opens at `submission.receivedAt` — the "notification of claim" that
 * starts the MDL-902 §6A acknowledgment clock and the §7B 45-day status cycle. When the FNOL carries a
 * policy number that resolves, the risk state picks the regulatory profile immediately; otherwise the
 * jurisdiction stays "UNKNOWN" (model profile) until intake resolves the policy and rebases it.
 */
// Import the registry before anything else from the agent graph so it is the root of that import cycle.
import { STEP_HANDLERS, STEP_ORDER } from "@/agents/registry";
import { z } from "zod";
import type { PolicyRepository } from "./agent";
import type { Database } from "./db";
import { ValidationError, toValidationIssues } from "./errors";
import { createPolicyRepository } from "./policy-repo";
import { initComplianceState } from "./regulatory";
import type { AttachmentKind, ClaimRecord, FnolSubmission, ProcessCharter, StepState } from "./types";

export const MAX_NARRATIVE_CHARS = 20_000;
/** $100M — anything larger is a data-entry error, not a personal-lines claim. */
export const MAX_ESTIMATE_CENTS = 10_000_000_000;
/** A notification cannot be dated in the future (clock-skew tolerance only). */
const FUTURE_TOLERANCE_MS = 24 * 60 * 60 * 1000;

const ATTACHMENT_KINDS = ["photo", "estimate", "police_report", "invoice", "proof_of_loss", "other"] as const satisfies readonly AttachmentKind[];
const CHANNELS = ["web", "email", "phone", "agent", "api"] as const satisfies readonly FnolSubmission["channel"][];

/** Blank strings from forms mean "not provided". */
const blankToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

const optionalText = (max: number) => z.preprocess(blankToUndefined, z.string().trim().max(max).optional());

/** ISO-8601 instant with an explicit offset/Z, or a calendar date (interpreted as UTC midnight). */
const isoInstant = z.union([z.iso.datetime({ offset: true }), z.iso.date()], { error: "must be an ISO-8601 date or date-time" });

const attachmentSchema = z.object({
  name: z.string().trim().min(1, "attachment name is required").max(256),
  kind: z.enum(ATTACHMENT_KINDS),
  description: optionalText(1_000),
});

export const fnolSubmissionSchema = z.object({
  channel: z.enum(CHANNELS),
  receivedAt: isoInstant,
  narrative: z.string().trim().min(1, "narrative is required").max(MAX_NARRATIVE_CHARS, `narrative must be at most ${MAX_NARRATIVE_CHARS} characters`),
  claimantName: optionalText(200),
  claimantEmail: z.preprocess(blankToUndefined, z.email({ error: "claimantEmail must be a valid email address" }).max(254).optional()),
  claimantPhone: z.preprocess(blankToUndefined, z.string().trim().regex(/^[+()\d\s.-]{7,40}$/, "claimantPhone must be a phone number").optional()),
  policyNumber: optionalText(64),
  lossDate: z.preprocess(blankToUndefined, isoInstant.optional()),
  lossLocation: optionalText(500),
  estimatedLossCents: z.number().int("estimatedLossCents must be integer cents").min(0).max(MAX_ESTIMATE_CENTS).optional(),
  attachments: z.array(attachmentSchema).max(50).optional(),
  scenario: optionalText(64),
});

/**
 * Validates and normalizes an FNOL (trimmed strings, blanks dropped, timestamps as canonical UTC ISO).
 * Throws ValidationError listing every problem.
 */
export function parseFnolSubmission(input: unknown, now: Date): FnolSubmission {
  const parsed = fnolSubmissionSchema.safeParse(input);
  if (!parsed.success) {
    const issues = toValidationIssues(parsed.error.issues);
    throw new ValidationError(`Invalid FNOL submission: ${issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ")}`, issues);
  }
  const s = parsed.data;
  const receivedAt = new Date(s.receivedAt);
  if (receivedAt.getTime() > now.getTime() + FUTURE_TOLERANCE_MS) {
    throw new ValidationError("Invalid FNOL submission: receivedAt cannot be in the future", [{ path: "receivedAt", message: "cannot be in the future" }]);
  }
  const submission: FnolSubmission = {
    channel: s.channel,
    receivedAt: receivedAt.toISOString(),
    narrative: s.narrative,
    claimantName: s.claimantName,
    claimantEmail: s.claimantEmail,
    claimantPhone: s.claimantPhone,
    policyNumber: s.policyNumber,
    lossDate: s.lossDate ? new Date(s.lossDate).toISOString() : undefined,
    lossLocation: s.lossLocation,
    estimatedLossCents: s.estimatedLossCents,
    attachments: s.attachments?.map((a) => ({ name: a.name, kind: a.kind, description: a.description })),
    scenario: s.scenario,
  };
  return dropUndefined(submission);
}

function dropUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

export function formatClaimId(year: number, seq: number): string {
  return `CLM-${year}-${String(seq).padStart(6, "0")}`;
}

export const CLAIM_ID_PATTERN = /^CLM-\d{4}-\d{6,}$/;

/** Initial run: every step of the Process Charter pending, owned by its registered handler's agent. */
export function initialSteps(charter: ProcessCharter): StepState[] {
  return STEP_ORDER.map((id) => {
    const agent = STEP_HANDLERS[id]?.agent ?? charter.nodes.find((n) => n.id === id)?.agent;
    if (!agent) throw new Error(`No handler or charter node registered for step "${id}"`);
    return { id, agent, status: "pending", attempts: 0 };
  });
}

/** Pure builder for a validated submission — no I/O. Used by createClaimRecord and test helpers. */
export function buildClaimRecord(args: { id: string; submission: FnolSubmission; charter: ProcessCharter; now: Date; jurisdiction?: string }): ClaimRecord {
  const at = args.now.toISOString();
  return {
    id: args.id,
    createdAt: at,
    updatedAt: at,
    status: "received",
    submission: args.submission,
    grades: [],
    crm: { participantIds: [], claimItemIds: [], claimCoverageIds: [], warnings: [] },
    communications: [],
    compliance: initComplianceState({ notificationAt: args.submission.receivedAt, jurisdiction: args.jurisdiction }),
    run: { charterVersion: args.charter.version, steps: initialSteps(args.charter), trace: [] },
  };
}

/**
 * Validates the FNOL (at runtime too — callers may pass untrusted JSON) and builds a new claim with id
 * `CLM-<YYYY>-<6-digit seq>`. Does not persist it. `now` may be an instant or a clock function.
 */
export async function createClaimRecord(
  db: Database,
  submission: FnolSubmission,
  charter: ProcessCharter,
  now: Date | (() => Date) = new Date(),
  policies: PolicyRepository = createPolicyRepository(),
): Promise<ClaimRecord> {
  const at = typeof now === "function" ? now() : now;
  const valid = parseFnolSubmission(submission, at);
  const policy = valid.policyNumber ? await policies.get(valid.policyNumber) : undefined;
  const id = await nextClaimId(db, at.getUTCFullYear());
  return buildClaimRecord({ id, submission: valid, charter, now: at, jurisdiction: policy?.state });
}

/** Next free claim id; skips ids already present (e.g. a counter restored from an older snapshot). */
async function nextClaimId(db: Database, year: number): Promise<string> {
  const claims = db.collection<ClaimRecord>("claims");
  for (;;) {
    const id = formatClaimId(year, await db.nextSequence("claim"));
    if (!(await claims.get(id))) return id;
  }
}
