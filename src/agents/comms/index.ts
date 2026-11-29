/**
 * Communications agent — MDL-902 correspondence. Owns the `acknowledge` and `decision_notice` steps and
 * `sendCommunication`, which every other module uses to write to the claimant (HITL info requests, §7B
 * status letters from the SLA sweep, payment confirmations).
 *
 * sendCommunication: build the letter from code templates (+ an optional LLM-written opening), deliver it by
 * email, keep the copy in the claim file (§4, §7A), move the regulatory clocks, and audit the send.
 *
 * No email on file: the letter is filed as a dated claim-file notation that documents WRITTEN DELIVERY IS
 * PENDING. A notation records an acknowledgment or letter that happened; it is not one — so it moves no
 * clock, and a WRITTEN_DELIVERY_PENDING finding tells staff to mail it or call the claimant and record the
 * date (§6A: a non-written acknowledgment must be noted in the claim file and dated).
 */
import { randomUUID } from "node:crypto";
import { WRITTEN_DELIVERY_PENDING, writtenDeliveryFindings } from "@/agents/compliance/evaluate";
import type { AgentContext, PolicyRepository, StepHandler, StepOutcome } from "@/core/agent";
import { MDL_902, closeClock, extendDecisionClock, markProofOfLoss, rearmStatusClock, refreshClockStatuses, satisfyClock, statusLetterEffect } from "@/core/regulatory";
import type { ClaimRecord, CommunicationKind, CommunicationRecord, ComplianceState, ExecutionMode, ISODate, Policy, SlaClock, SlaClockKey } from "@/core/types";
import { calendarDaysBetween, formatUsd, oneLine } from "./format";
import { COMMS_SYSTEM_PROMPT, LetterOpeningSchema, buildOpeningPrompt, screenOpening } from "./prompt";
import { buildLetter, templateOpening, type LetterContext } from "./templates";

export * from "./templates";
export { COMMS_SYSTEM_PROMPT, LetterOpeningSchema, buildOpeningPrompt, screenOpening, type LetterOpening } from "./prompt";

export const CLAIM_FILE_NOTATION_PROVIDER = "claim-file-notation";
export const NO_EMAIL_ON_FILE = "(no email on file)";
export const DENIAL_PROVISION_CONTROL = "CTRL-DENIAL-PROVISION";

/** True when the record is a claim-file notation (no email on file) — written delivery is still pending. */
export function isClaimFileNotation(record: Pick<CommunicationRecord, "provider">): boolean {
  return record.provider === CLAIM_FILE_NOTATION_PROVIDER;
}

/**
 * Thrown when an automated status update would only file a second undeliverable notation: one is already
 * pending written delivery (no email on file). Nothing is filed and no clock moves.
 */
export class WrittenDeliveryPendingError extends Error {
  constructor(
    readonly claimId: string,
    readonly pendingCommunicationId: string,
  ) {
    super(
      `${claimId}: status letter ${pendingCommunicationId} is already in the claim file awaiting written delivery (no email on file) — mail it or call the claimant, and record the date`,
    );
    this.name = "WrittenDeliveryPendingError";
  }
}

export interface SendCommunicationOptions {
  /** info_request: what the claimant must provide (shown verbatim, itemized). */
  infoRequested?: string[];
  /** status_update: why more time is needed (§7B). */
  reason?: string;
}

/* ───────────────────────────── Recipient ───────────────────────────── */

const EMAIL_RE = /^[^\s@<>()[\]",;:]+@[^\s@<>()[\]",;:]+\.[A-Za-z]{2,}$/;

export function isDeliverableEmail(value: string | undefined): value is string {
  return !!value && value.length <= 254 && EMAIL_RE.test(value.trim());
}

export interface Recipient {
  name: string;
  /** Undefined → no email on file (claim-file notation path). */
  email?: string;
  policy?: Policy;
}

/** Claimant email from intake, else the FNOL, else the policyholder on the policy. */
export async function resolveRecipient(claim: ClaimRecord, policies: PolicyRepository): Promise<Recipient> {
  const policyNumber = claim.intake?.policyNumber ?? claim.submission.policyNumber;
  const policy = policyNumber ? await policies.get(policyNumber) : undefined;
  const email = [claim.intake?.claimant.email, claim.submission.claimantEmail, policy?.holderEmail].map((e) => e?.trim()).find(isDeliverableEmail);
  const name =
    [claim.intake?.claimant.name, claim.submission.claimantName, policy?.holderName].map((n) => oneLine(n, 120)).find((n) => n.length > 0 && !/^unknown\b/i.test(n)) ??
    "Policyholder";
  return { name, email, policy };
}

/* ───────────────────────────── Clocks ───────────────────────────── */

export interface ClockEffect {
  key: SlaClockKey;
  change: "satisfied" | "opened" | "closed" | "armed" | "breached" | "extended";
  status: SlaClock["status"];
  dueAt: ISODate;
  cycle?: number;
  extendedAt?: ISODate;
}

function effect(clock: SlaClock, change: ClockEffect["change"]): ClockEffect {
  return {
    key: clock.key,
    change,
    status: clock.status,
    dueAt: clock.dueAt,
    ...(clock.cycle !== undefined ? { cycle: clock.cycle } : {}),
    ...(change === "extended" && clock.extendedAt ? { extendedAt: clock.extendedAt } : {}),
  };
}

/**
 * Applies a DELIVERED letter's effect on the MDL-902 clocks (mutates `compliance`) and reports what changed.
 * Clock statuses are refreshed as of the send first, so a deadline that already passed is recorded as
 * breached before the letter moves anything (a late decision never erases a missed status letter). Then:
 *  - acknowledgment → ack_15d satisfied (§6A; met if on/before due, else breached-late)
 *  - decision letters → decision_21d satisfied (opened first via markProofOfLoss if proofs of loss were never
 *    marked complete), and the §7B status cycle closed — no further status letters once a decision is sent;
 *    a cycle already past due stays breached
 *  - status_update → the §7B more-time notice: extends an open decision clock that is not yet due; and the
 *    current 45-day cycle satisfied + the next armed (see statusLetterEffect for when a more-time notice
 *    does not also count as the 45-day letter)
 *  - info_request → itemized reasons more time is needed: extends an open decision clock that is not yet due
 * Claim-file notations (no email on file) never reach this function — they move no clock.
 */
export function applyClockEffects(compliance: ComplianceState, kind: CommunicationKind, at: ISODate): ClockEffect[] {
  const effects: ClockEffect[] = [];
  const wasOpen = compliance.clocks.filter((c) => c.status === "open");
  refreshClockStatuses(compliance.clocks, new Date(at));
  for (const c of wasOpen) if (c.status === "breached") effects.push(effect(c, "breached"));

  if (kind === "acknowledgment") {
    const c = satisfyClock(compliance.clocks, "ack_15d", at);
    if (c) effects.push(effect(c, "satisfied"));
  } else if (kind === "decision_acceptance" || kind === "decision_denial") {
    if (!compliance.clocks.some((c) => c.key === "decision_21d")) effects.push(effect(markProofOfLoss(compliance, at), "opened"));
    const c = satisfyClock(compliance.clocks, "decision_21d", at);
    if (c) effects.push(effect(c, "satisfied"));
    for (const closed of closeClock(compliance, "status_45d", at)) effects.push(effect(closed, closed.status === "breached" ? "breached" : "closed"));
  } else if (kind === "status_update") {
    const plan = statusLetterEffect(compliance.clocks, at);
    if (plan.extendsDecision) {
      const extended = extendDecisionClock(compliance.clocks, at);
      if (extended) effects.push(effect(extended, "extended"));
    }
    if (plan.satisfiesStatusCycle) {
      const current = plan.cycle;
      const next = rearmStatusClock(compliance, at);
      if (current?.satisfiedAt === at) effects.push(effect(current, "satisfied"));
      if (next) effects.push(effect(next, "armed"));
    }
  } else if (kind === "info_request") {
    const extended = extendDecisionClock(compliance.clocks, at);
    if (extended) effects.push(effect(extended, "extended"));
  }
  return effects;
}

/** The status-update notation still awaiting written delivery (filed after the last delivered status letter). */
function pendingStatusNotation(claim: ClaimRecord): CommunicationRecord | undefined {
  const updates = claim.communications.filter((c) => c.kind === "status_update").sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  const lastDelivered = updates.filter((c) => !isClaimFileNotation(c)).at(-1);
  return updates.find((c) => isClaimFileNotation(c) && (!lastDelivered || c.sentAt >= lastDelivered.sentAt));
}

/* ───────────────────────────── Opening (LLM) ───────────────────────────── */

async function writeOpening(ctx: AgentContext, kind: CommunicationKind, letterCtx: LetterContext, opts: SendCommunicationOptions): Promise<{ opening?: string; generatedBy: ExecutionMode }> {
  const task = `letter.opening.${kind}`;
  const fallback = templateOpening(kind, letterCtx);
  const result = await ctx.llm.generate({
    agent: "comms-agent",
    task,
    system: COMMS_SYSTEM_PROMPT,
    prompt: buildOpeningPrompt(kind, ctx.claim, letterCtx.recipientName, { reason: opts.reason, itemsRequested: opts.infoRequested?.length }),
    schema: LetterOpeningSchema,
    simulate: () => ({ opening: fallback }),
    effort: "low",
    maxTokens: 1_024,
  });
  const screened = result.mode === "llm" ? screenOpening(result.data.opening) : undefined;
  await ctx.audit({
    action: "llm.generate",
    category: "llm",
    mode: result.mode,
    detail: {
      task,
      model: result.model,
      fallbackReason: result.fallbackReason,
      usage: result.usage,
      latencyMs: result.latencyMs,
      ...(result.mode === "llm" ? { openingAccepted: screened !== undefined } : {}),
    },
  });
  return screened ? { opening: screened, generatedBy: "llm" } : { generatedBy: "simulated" };
}

/* ───────────────────────────── Send ───────────────────────────── */

function communicationId(): string {
  return `com_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

/**
 * Builds, delivers, files and audits one letter. Throws when the email provider rejects the send (after
 * auditing `email.failed`) — nothing is filed and no clock moves, so a retry starts clean.
 *
 * With no email on file the letter is filed as a claim-file notation (written delivery pending): no clock
 * moves, the claim gets a WRITTEN_DELIVERY_PENDING finding, and the notation is audited as
 * `claim_file.notation`. A status update is refused (WrittenDeliveryPendingError) while an earlier status
 * notation is still pending, so the daily sweep does not pile up undeliverable copies.
 */
export async function sendCommunication(ctx: AgentContext, kind: CommunicationKind, opts: SendCommunicationOptions = {}): Promise<CommunicationRecord> {
  const at = ctx.now().toISOString();
  const claim = ctx.claim;
  const recipient = await resolveRecipient(claim, ctx.policies);
  if (!recipient.email && kind === "status_update") {
    // The daily sweep would otherwise file a fresh undeliverable notation every day once a cycle is due.
    const pending = pendingStatusNotation(claim);
    if (pending) throw new WrittenDeliveryPendingError(claim.id, pending.id);
  }
  const letterCtx: LetterContext = {
    claim,
    insurer: ctx.config.insurer,
    date: at,
    recipientName: recipient.name,
    delivery: recipient.email ? "email" : "claim_file_notation",
    policy: recipient.policy,
    infoRequested: opts.infoRequested,
    reason: opts.reason,
  };
  const { opening, generatedBy } = await writeOpening(ctx, kind, letterCtx, opts);
  const letter = buildLetter(kind, { ...letterCtx, opening });
  const id = communicationId();
  const from = ctx.config.email.from;

  let delivery: Pick<CommunicationRecord, "to" | "provider" | "providerMessageId" | "mode">;
  let regulatoryRefs = letter.regulatoryRefs;
  if (recipient.email) {
    try {
      const sent = await ctx.integrations.email.send({
        to: recipient.email,
        from,
        replyTo: ctx.config.insurer.claimsEmail,
        subject: letter.subject,
        html: letter.html,
        text: letter.text,
        claimId: claim.id,
        kind,
      });
      delivery = { to: recipient.email, provider: sent.provider, providerMessageId: sent.messageId, mode: sent.mode };
    } catch (err) {
      await ctx.audit({
        action: "email.failed",
        category: "communication",
        mode: ctx.integrations.email.mode,
        regulatoryRefs,
        detail: { kind, communicationId: id, error: err instanceof Error ? oneLine(err.message, 300) : "unknown error" },
      });
      throw err;
    }
  } else {
    // Nothing can be emailed: file the letter as a dated notation that written delivery is pending (§4). It is
    // NOT an acknowledgment or a written notice — staff must mail it or call the claimant and record that.
    delivery = { to: NO_EMAIL_ON_FILE, provider: CLAIM_FILE_NOTATION_PROVIDER, providerMessageId: `note_${id.slice(4)}`, mode: "system" };
    regulatoryRefs = [...new Set([...regulatoryRefs, MDL_902.fileDocumentation])];
  }
  const notation = delivery.provider === CLAIM_FILE_NOTATION_PROVIDER;

  const record: CommunicationRecord = {
    id,
    claimId: claim.id,
    kind,
    to: delivery.to,
    from,
    subject: letter.subject,
    bodyText: letter.text,
    bodyHtml: letter.html,
    sentAt: at,
    provider: delivery.provider,
    providerMessageId: delivery.providerMessageId,
    mode: delivery.mode,
    regulatoryRefs,
    generatedBy,
  };
  claim.communications.push(record);
  const clocks = notation ? [] : applyClockEffects(claim.compliance, kind, at);
  if (notation) {
    claim.compliance.findings = [...claim.compliance.findings.filter((f) => f.code !== WRITTEN_DELIVERY_PENDING), ...writtenDeliveryFindings(claim, ctx.now())];
  }

  await ctx.audit({
    action: notation ? "claim_file.notation" : "email.sent",
    category: "communication",
    mode: delivery.mode,
    regulatoryRefs,
    detail: {
      kind,
      communicationId: id,
      to: delivery.to,
      subject: letter.subject,
      provider: delivery.provider,
      providerMessageId: delivery.providerMessageId,
      generatedBy,
      ...(opts.infoRequested ? { itemsRequested: opts.infoRequested.length } : {}),
      ...(notation ? { writtenDeliveryPending: true } : {}),
      clocks,
    },
  });
  return record;
}

/* ───────────────────────────── Steps ───────────────────────────── */

function deliveredVia(record: CommunicationRecord): string {
  return isClaimFileNotation(record)
    ? "filed as a claim-file notation — no email on file, written delivery pending (mail it or call the claimant and record the date)"
    : `sent via ${record.provider}`;
}

function clockNote(claim: ClaimRecord, key: SlaClockKey): string {
  const c = claim.compliance.clocks.find((k) => k.key === key && k.satisfiedAt);
  if (!c?.satisfiedAt) return "";
  return `; ${key} ${c.status} (${calendarDaysBetween(c.startedAt, c.satisfiedAt)}d after start, due ${c.dueAt.slice(0, 10)})`;
}

export const acknowledgeStep: StepHandler = {
  step: "acknowledge",
  agent: "comms-agent",
  async run(ctx): Promise<StepOutcome> {
    const existing = ctx.claim.communications.find((c) => c.kind === "acknowledgment");
    if (existing) {
      // Idempotent retry: never re-send; make sure the clock reflects a delivered letter already on file.
      if (!isClaimFileNotation(existing)) applyClockEffects(ctx.claim.compliance, "acknowledgment", existing.sentAt);
      return { status: "completed", summary: `Acknowledgment ${existing.id} already on file (${existing.sentAt.slice(0, 10)})`, mode: "system" };
    }
    const record = await sendCommunication(ctx, "acknowledgment");
    return { status: "completed", summary: `§6A/§6D acknowledgment ${deliveredVia(record)}${clockNote(ctx.claim, "ack_15d")}`, mode: record.mode };
  },
};

export const decisionNoticeStep: StepHandler = {
  step: "decision_notice",
  agent: "comms-agent",
  async run(ctx): Promise<StepOutcome> {
    const decision = ctx.claim.decision;
    if (!decision) {
      const error = "No decision on file — the written decision notice requires an approve/deny decision from the review gate";
      return { status: "failed", summary: error, mode: "system", error };
    }
    const kind: CommunicationKind = decision.outcome === "approved" ? "decision_acceptance" : "decision_denial";

    if (kind === "decision_denial" && !decision.provision?.trim()) {
      const error = `${DENIAL_PROVISION_CONTROL}: a written denial must reference the specific policy provision, condition or exclusion relied on (${MDL_902.decision}); the decision has no provision`;
      await ctx.audit({
        action: "control.violation",
        category: "compliance",
        mode: "system",
        regulatoryRefs: [MDL_902.decision],
        detail: { control: DENIAL_PROVISION_CONTROL, decidedBy: decision.decidedBy.id, decidedAt: decision.decidedAt },
      });
      return { status: "failed", summary: `Denial blocked by ${DENIAL_PROVISION_CONTROL}: no policy provision cited`, mode: "system", error };
    }

    const existing = ctx.claim.communications.find((c) => c.kind === kind && c.sentAt >= decision.decidedAt);
    if (existing) {
      return { status: "completed", summary: `Written ${kind === "decision_acceptance" ? "acceptance" : "denial"} ${existing.id} already on file (${existing.sentAt.slice(0, 10)})`, mode: "system" };
    }

    const record = await sendCommunication(ctx, kind);
    const what = kind === "decision_acceptance" ? `Written acceptance of ${formatUsd(decision.payoutCents)}` : `Written denial citing "${oneLine(decision.provision, 160)}"`;
    return { status: "completed", summary: `§7A ${what} ${deliveredVia(record)}${clockNote(ctx.claim, "decision_21d")}`, mode: record.mode };
  },
};
