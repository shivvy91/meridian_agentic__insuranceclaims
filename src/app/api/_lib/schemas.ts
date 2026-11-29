/**
 * Request-body schemas for the JSON API. The service layer re-validates (defense in depth); these give
 * API callers precise 400s before any work starts and apply HTTP-level defaults (e.g. receivedAt = now).
 */
import { z } from "zod";
import type { AttachmentKind, FnolSubmission, HumanReviewInput } from "@/core/types";

/** Mirrors the claim factory's limits so API callers get the same answer before any work starts. */
export const MAX_NARRATIVE_CHARS = 20_000;
/** $100M — larger values are data-entry errors for personal lines. */
export const MAX_ESTIMATE_CENTS = 10_000_000_000;

export const CHANNELS = ["web", "email", "phone", "agent", "api"] as const satisfies readonly FnolSubmission["channel"][];
export const ATTACHMENT_KINDS = ["photo", "estimate", "police_report", "invoice", "proof_of_loss", "other"] as const satisfies readonly AttachmentKind[];
export const DECISIONS = ["approve", "adjust", "deny", "request_info"] as const satisfies readonly HumanReviewInput["decision"][];

/** Blank strings (typical of HTML forms) mean "not provided". */
const blankToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);
const optionalText = (max: number) => z.preprocess(blankToUndefined, z.string().trim().max(max).optional());

/** ISO-8601 instant with Z/offset, or a calendar date (UTC midnight). */
const isoInstant = z.union([z.iso.datetime({ offset: true }), z.iso.date()], { error: "must be an ISO-8601 date or date-time" });
const optionalInstant = z.preprocess(blankToUndefined, isoInstant.optional());

const attachmentSchema = z.object({
  name: z.string().trim().min(1, "attachment name is required").max(256),
  kind: z.enum(ATTACHMENT_KINDS),
  description: optionalText(1_000),
});

const fnolBodySchema = z.object({
  channel: z.enum(CHANNELS).default("web"),
  receivedAt: optionalInstant,
  narrative: z
    .string({ error: "narrative is required" })
    .trim()
    .min(1, "narrative is required")
    .max(MAX_NARRATIVE_CHARS, `narrative must be at most ${MAX_NARRATIVE_CHARS} characters`),
  claimantName: optionalText(200),
  claimantEmail: z.preprocess(blankToUndefined, z.email({ error: "claimantEmail must be a valid email address" }).max(254).optional()),
  claimantPhone: optionalText(40),
  policyNumber: optionalText(64),
  lossDate: optionalInstant,
  lossLocation: optionalText(500),
  estimatedLossCents: z
    .number({ error: "estimatedLossCents must be a number of cents" })
    .int("estimatedLossCents must be integer cents")
    .min(0, "estimatedLossCents must be ≥ 0")
    .max(MAX_ESTIMATE_CENTS)
    .optional(),
  attachments: z.array(attachmentSchema).max(50).default([]),
  scenario: optionalText(64),
});

/** Drops undefined keys so the stored submission only carries what the claimant actually provided. */
function compact<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

/** Builds the FNOL schema with `receivedAt` defaulting to `now()` (the notification-of-claim instant, MDL-902 §6A). */
export function fnolRequestSchema(now: () => Date = () => new Date()) {
  return fnolBodySchema.transform((b): FnolSubmission => {
    const attachments = b.attachments.map((a) => compact({ name: a.name, kind: a.kind, description: a.description }));
    return compact({
      channel: b.channel,
      receivedAt: b.receivedAt ?? now().toISOString(),
      narrative: b.narrative,
      claimantName: b.claimantName,
      claimantEmail: b.claimantEmail,
      claimantPhone: b.claimantPhone,
      policyNumber: b.policyNumber,
      lossDate: b.lossDate,
      lossLocation: b.lossLocation,
      estimatedLossCents: b.estimatedLossCents,
      attachments,
      scenario: b.scenario,
    });
  });
}

const reviewBodySchema = z
  .object({
    reviewer: z.string({ error: "reviewer is required" }).trim().min(1, "reviewer is required").max(120),
    decision: z.enum(DECISIONS, { error: `decision must be one of ${DECISIONS.join(", ")}` }),
    approvedPayoutCents: z
      .number({ error: "approvedPayoutCents must be a number of cents" })
      .int("approvedPayoutCents must be integer cents")
      .min(0, "approvedPayoutCents must be ≥ 0")
      .max(MAX_ESTIMATE_CENTS)
      .optional(),
    denialProvision: optionalText(1_000),
    infoRequested: z.array(z.string().trim().max(500)).max(50).optional(),
    notes: optionalText(4_000),
    reasonCode: optionalText(64),
  })
  .superRefine((r, ctx) => {
    if (r.decision === "adjust" && r.approvedPayoutCents === undefined) {
      ctx.addIssue({ code: "custom", path: ["approvedPayoutCents"], message: "an adjustment requires approvedPayoutCents" });
    }
    if (r.decision === "deny" && !r.denialProvision) {
      ctx.addIssue({ code: "custom", path: ["denialProvision"], message: "a denial must cite the specific policy provision relied on (MDL-902 §7A)" });
    }
    if (r.decision === "request_info" && !(r.infoRequested ?? []).some((item) => item.length > 0)) {
      ctx.addIssue({ code: "custom", path: ["infoRequested"], message: "request_info requires at least one item the claimant must provide" });
    }
  });

/** HumanReviewInput keeping only the fields relevant to the chosen decision. */
export const humanReviewSchema = reviewBodySchema.transform((r): HumanReviewInput => {
  const base: HumanReviewInput = compact({ reviewer: r.reviewer, decision: r.decision, notes: r.notes, reasonCode: r.reasonCode });
  switch (r.decision) {
    case "deny":
      return { ...base, denialProvision: r.denialProvision };
    case "request_info":
      return { ...base, infoRequested: (r.infoRequested ?? []).filter((item) => item.length > 0) };
    case "adjust":
    case "approve":
      return r.approvedPayoutCents === undefined ? base : { ...base, approvedPayoutCents: r.approvedPayoutCents };
  }
});

export const proposalResolutionSchema = z.object({
  status: z.enum(["accepted", "rejected"], { error: 'status must be "accepted" or "rejected"' }),
  reviewer: z.string({ error: "reviewer is required" }).trim().min(1, "reviewer is required").max(120),
});

export const slaSweepSchema = z
  .object({ asOf: optionalInstant })
  .transform((b) => ({ asOf: b.asOf === undefined ? undefined : new Date(b.asOf) }));
