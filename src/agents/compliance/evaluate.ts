/**
 * MDL-902 control evaluation over a claim file — pure (no I/O, no clock mutation).
 *
 * Every check produces a specific finding with its regulatory reference: `info` records evidence that a
 * control was met (examiners want the positive proof too), `warning` flags something to follow up, and
 * `critical` is a control violation (fails the attestation).
 *
 *   §6A  acknowledgment within 15 days of notification (unless payment is made within that period);
 *        a non-written acknowledgment must be noted in the claim file and dated — the notation records an
 *        acknowledgment that happened; a letter filed as a notation because no email is on file is not one
 *        (WRITTEN_DELIVERY_PENDING until staff mail it or call the claimant)
 *   §6D  claim forms, instructions and reasonable assistance provided
 *   §7A  acceptance/denial within 21 days after proofs of loss; denial in writing citing the specific provision —
 *        and a denial under the Duties After Loss condition only once that duty can have lapsed (a written request,
 *        then the 60 days the condition allows for a sworn proof of loss; DENIAL_BEFORE_DUTY_LAPSED otherwise)
 *   §7B  if more time is needed: written reasons within the 21 days (extends the decision deadline), then a
 *        letter 45 days from notification and every 45 days thereafter while unresolved
 *   §4   claim file reconstructable — every completed step and letter has dated audit evidence
 *   plus Process Charter controls: payment only after decision (segregation of duties), four-eyes on high-value
 *   approvals, policy in force at the date of loss before any approval (CTRL-POL-INFORCE), and critical
 *   Assayer deviations surfaced on the claim file.
 */
import { MDL_902, describeDayCounting, profileForState } from "@/core/regulatory";
import type { AuditEvent, ClaimRecord, CommunicationKind, CommunicationRecord, ComplianceFinding, ISODate, SlaClock } from "@/core/types";

/** Default straight-through ceiling (BUILD_SPEC §3.3) when the caller does not pass the configured one. */
export const DEFAULT_AUTO_APPROVE_LIMIT_CENTS = 500_000;

const DAY_MS = 86_400_000;
const NOTATION_PROVIDER = "claim-file-notation";
const DECISION_KINDS = new Set(["decision_acceptance", "decision_denial"]);
const POLICY_IN_FORCE_CONTROL = "CTRL-POL-INFORCE";

/** Days the Duties After Loss condition (HO-3/HO-4) gives the insured to send a sworn proof of loss after our request. */
export const DUTIES_PROOF_OF_LOSS_DAYS = 60;
const DUTIES_REASON_CODE = "DUTIES_AFTER_LOSS";
/** "Duties After Loss" (HO-3/HO-4) and "Duties After an Accident or Loss" (Personal Auto Policy Part E). */
const DUTIES_PROVISION = /\bduties after (?:an accident or )?loss\b/i;

/** A letter filed as a claim-file notation (no email on file) has not reached the claimant. */
export const WRITTEN_DELIVERY_PENDING = "WRITTEN_DELIVERY_PENDING";
/** A critical Assayer deviation on the latest grade that no dedicated control check covers. */
export const CRITICAL_DEVIATION_ON_FILE = "CRITICAL_DEVIATION_ON_FILE";

/** Finding code → the Process Charter control it evidences (used by the audit pack). */
export const FINDING_CONTROLS = {
  ACK_ON_TIME: "CTRL-ACK-15D",
  ACK_LATE: "CTRL-ACK-15D",
  ACK_MISSING: "CTRL-ACK-15D",
  ACK_PENDING: "CTRL-ACK-15D",
  ACK_EXCEPTION_PAYMENT: "CTRL-ACK-15D",
  ACK_CLOCK_MISSING: "CTRL-ACK-15D",
  ACK_CLOCK_INCONSISTENT: "CTRL-ACK-15D",
  FORMS_PROVIDED: "CTRL-FORMS-6D",
  FORMS_NOT_EVIDENCED: "CTRL-FORMS-6D",
  DECISION_ON_TIME: "CTRL-DECISION-21D",
  DECISION_LATE: "CTRL-DECISION-21D",
  DECISION_NOT_COMMUNICATED: "CTRL-DECISION-21D",
  DECISION_CLOCK_MISSING: "CTRL-DECISION-21D",
  DECISION_BEFORE_PROOF_OF_LOSS: "CTRL-DECISION-21D",
  /** Legacy (superseded by WRITTEN_DELIVERY_PENDING); kept so stored findings are replaced on re-evaluation. */
  DECISION_DELIVERY_PENDING: "CTRL-DECISION-21D",
  DECISION_OVERDUE: "CTRL-DECISION-21D",
  DECISION_EXTENDED: "CTRL-DECISION-21D",
  DECISION_PENDING: "CTRL-DECISION-21D",
  AWAITING_PROOF_OF_LOSS: "CTRL-DECISION-21D",
  DENIAL_CITES_PROVISION: "CTRL-DENIAL-PROVISION",
  DENIAL_WITHOUT_PROVISION: "CTRL-DENIAL-PROVISION",
  DENIAL_LETTER_MISSING_PROVISION: "CTRL-DENIAL-PROVISION",
  DENIAL_BEFORE_DUTY_LAPSED: "CTRL-DENIAL-PROVISION",
  STATUS_LETTERS_ON_SCHEDULE: "CTRL-STATUS-45D",
  STATUS_LETTER_LATE: "CTRL-STATUS-45D",
  STATUS_LETTER_OVERDUE: "CTRL-STATUS-45D",
  FILE_RECONSTRUCTABLE: "CTRL-FILE-RECONSTRUCTABLE",
  FILE_EVIDENCE_MISSING: "CTRL-FILE-RECONSTRUCTABLE",
  FILE_TRACE_GAP: "CTRL-FILE-RECONSTRUCTABLE",
  COMM_EVIDENCE_MISSING: "CTRL-FILE-RECONSTRUCTABLE",
  PAYMENT_AFTER_DECISION: "CTRL-PAY-AFTER-DECISION",
  PAYMENT_WITHOUT_DECISION: "CTRL-PAY-AFTER-DECISION",
  PAYMENT_ON_DENIAL: "CTRL-PAY-AFTER-DECISION",
  PAYMENT_BEFORE_DECISION: "CTRL-PAY-AFTER-DECISION",
  PAYMENT_AMOUNT_MISMATCH: "CTRL-PAY-AFTER-DECISION",
  PAYMENT_NOT_COMPLETED: "CTRL-PAY-AFTER-DECISION",
  PAYMENT_MISSING: "CTRL-PAY-AFTER-DECISION",
  PAYMENT_CONFIRMATION_MISSING: "CTRL-PAY-AFTER-DECISION",
  FOUR_EYES_HUMAN_APPROVAL: "CTRL-FOUR-EYES-HIGH-VALUE",
  FOUR_EYES_VIOLATION: "CTRL-FOUR-EYES-HIGH-VALUE",
  STRAIGHT_THROUGH_WITHIN_LIMIT: "CTRL-FOUR-EYES-HIGH-VALUE",
  APPROVAL_POLICY_NOT_IN_FORCE: POLICY_IN_FORCE_CONTROL,
  COVERAGE_OVERRIDE_DOCUMENTED: POLICY_IN_FORCE_CONTROL,
  JURISDICTION_UNRESOLVED: "CTRL-FILE-RECONSTRUCTABLE",
  PROFILE_NEEDS_LEGAL_REVIEW: "CTRL-FILE-RECONSTRUCTABLE",
} as const satisfies Record<string, string>;

/** Codes whose control depends on the individual finding (derived from its `ref` — see findingControl). */
export const PER_FINDING_CONTROL_CODES = [WRITTEN_DELIVERY_PENDING, CRITICAL_DEVIATION_ON_FILE] as const;

export type EvaluatedFindingCode = keyof typeof FINDING_CONTROLS | (typeof PER_FINDING_CONTROL_CODES)[number];

/** Codes produced by evaluateCompliance (re-evaluation replaces these; other modules' findings are kept). */
export const EVALUATED_CODES: ReadonlySet<string> = new Set([...Object.keys(FINDING_CONTROLS), ...PER_FINDING_CONTROL_CODES]);

const REF_CONTROLS: Record<string, string> = {
  [MDL_902.ack]: "CTRL-ACK-15D",
  [MDL_902.forms]: "CTRL-FORMS-6D",
  [MDL_902.decision]: "CTRL-DECISION-21D",
  [MDL_902.moreTime]: "CTRL-STATUS-45D",
  [MDL_902.fileDocumentation]: "CTRL-FILE-RECONSTRUCTABLE",
};

/** The Process Charter control a finding evidences, or null when it maps to none. */
export function findingControl(finding: Pick<ComplianceFinding, "code" | "ref">): string | null {
  const fixed = (FINDING_CONTROLS as Record<string, string>)[finding.code];
  if (fixed) return fixed;
  if (!(PER_FINDING_CONTROL_CODES as readonly string[]).includes(finding.code)) return null;
  const ref = finding.ref ?? "";
  if (ref.startsWith("Process Charter ")) return ref.slice("Process Charter ".length).trim() || null;
  return REF_CONTROLS[ref] ?? null;
}

export interface EvaluateOptions {
  /** The claim's audit events — enables the §4 evidence checks against the ledger (else the run trace is used). */
  events?: readonly AuditEvent[];
  /** Straight-through ceiling for the four-eyes control (config.routing.autoApproveLimitCents). */
  autoApproveLimitCents?: number;
}

/* ───────────────────────────── Helpers ───────────────────────────── */

const day = (iso: ISODate | undefined) => (iso ? iso.slice(0, 10) : "—");
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const money = (cents: number) => usd.format(cents / 100);
const time = (iso: ISODate) => new Date(iso).getTime();

function daysBetween(from: ISODate, to: ISODate): number {
  return Math.max(0, Math.floor((time(to) - time(from)) / DAY_MS));
}

/**
 * Clock status as of `asOf` without mutating the claim: an open clock past due reads as overdue — except an
 * extended decision clock (§7B more-time notice), which the status-letter cadence governs instead.
 */
function overdue(clock: SlaClock, asOf: Date): boolean {
  return clock.status === "open" && !(clock.key === "decision_21d" && clock.extendedAt) && time(clock.dueAt) < asOf.getTime();
}

/** Breached and never satisfied, or still open past due. */
function outstandingBreach(clock: SlaClock, asOf: Date): boolean {
  return (clock.status === "breached" && !clock.satisfiedAt) || overdue(clock, asOf);
}

const isNotation = (c: CommunicationRecord) => c.provider === NOTATION_PROVIDER;

function firstDelivered(claim: ClaimRecord, kind: CommunicationKind): CommunicationRecord | undefined {
  return claim.communications.filter((c) => c.kind === kind && !isNotation(c)).sort((a, b) => a.sentAt.localeCompare(b.sentAt))[0];
}

type Finder = (code: EvaluatedFindingCode, severity: ComplianceFinding["severity"], detail: string, ref?: string) => void;

/* ───────────────────────────── Checks ───────────────────────────── */

function checkAcknowledgment(claim: ClaimRecord, asOf: Date, add: Finder): void {
  // Only a letter that reached the claimant acknowledges the claim; a notation is reported as WRITTEN_DELIVERY_PENDING.
  const ack = firstDelivered(claim, "acknowledgment");
  const clock = claim.compliance.clocks.find((c) => c.key === "ack_15d");
  const notifiedAt = claim.submission.receivedAt;
  if (!clock) {
    add("ACK_CLOCK_MISSING", "warning", "No §6A acknowledgment clock on the claim file; timeliness cannot be demonstrated.", MDL_902.ack);
  }
  if (ack) {
    const days = daysBetween(notifiedAt, ack.sentAt);
    const base = `Acknowledgment ${ack.id} sent by email (${ack.provider}) on ${day(ack.sentAt)}, ${days} day(s) after notification on ${day(notifiedAt)}`;
    if (clock?.status === "met") add("ACK_ON_TIME", "info", `${base}; due ${day(clock.dueAt)} — met.`, MDL_902.ack);
    else if (clock?.status === "breached") add("ACK_LATE", "critical", `${base}; due ${day(clock.dueAt)} — late.`, MDL_902.ack);
    else if (clock) add("ACK_CLOCK_INCONSISTENT", "warning", `${base}, but the §6A clock is still ${clock.status}.`, MDL_902.ack);

    if (ack.regulatoryRefs.includes(MDL_902.forms)) {
      add("FORMS_PROVIDED", "info", `Acknowledgment ${ack.id} included links to the claim forms (proof of loss), instructions and contact assistance.`, MDL_902.forms);
    } else {
      add("FORMS_NOT_EVIDENCED", "warning", `Acknowledgment ${ack.id} does not evidence that claim forms and instructions were provided.`, MDL_902.forms);
    }
    return;
  }
  // §6A: acknowledgment is not required when payment is made within the acknowledgment period.
  const paidInWindow = claim.payment && clock && claim.payment.status !== "failed" && time(claim.payment.createdAt) <= time(clock.dueAt);
  const notation = claim.communications.find((c) => c.kind === "acknowledgment" && isNotation(c));
  const pendingNote = notation ? ` (notation ${notation.id} is awaiting written delivery)` : "";
  if (paidInWindow && claim.payment) {
    add("ACK_EXCEPTION_PAYMENT", "info", `No separate acknowledgment: payment ${claim.payment.outboundPaymentId} was made on ${day(claim.payment.createdAt)}, within the acknowledgment period.`, MDL_902.ack);
  } else if (clock && outstandingBreach(clock, asOf)) {
    add("ACK_MISSING", "critical", `No acknowledgment of the notification received ${day(notifiedAt)} has reached the claimant${pendingNote}; it was due ${day(clock.dueAt)}.`, MDL_902.ack);
  } else if (clock) {
    add("ACK_PENDING", "info", `Acknowledgment not yet ${notation ? "delivered" : "sent"}${pendingNote}; due ${day(clock.dueAt)}.`, MDL_902.ack);
  }
}

/** The §7B more-time notice that extended the decision clock (or, for older files, a delivered one sent in the window). */
function moreTimeNotice(claim: ClaimRecord, clock: SlaClock): { at: ISODate; id?: string } | undefined {
  const notices = claim.communications.filter((c) => (c.kind === "status_update" || c.kind === "info_request") && !isNotation(c)).sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  if (clock.extendedAt) return { at: clock.extendedAt, id: notices.find((c) => c.sentAt === clock.extendedAt)?.id };
  const legacy = notices.find((c) => time(c.sentAt) >= time(clock.startedAt) && time(c.sentAt) <= time(clock.dueAt));
  return legacy ? { at: legacy.sentAt, id: legacy.id } : undefined;
}

/** §7B status cycles due before `by` that were not sent on time — a missed cycle voids a more-time extension. */
function missedStatusCycles(claim: ClaimRecord, by: Date): SlaClock[] {
  return claim.compliance.clocks
    .filter((c) => c.key === "status_45d" && time(c.dueAt) < by.getTime() && (!c.satisfiedAt || time(c.satisfiedAt) > time(c.dueAt)))
    .sort((a, b) => (a.cycle ?? 1) - (b.cycle ?? 1));
}

function noticeLabel(n: { at: ISODate; id?: string }): string {
  return `${n.id ? `${n.id}, ` : ""}${day(n.at)}`;
}

function cyclesLabel(cycles: SlaClock[]): string {
  return cycles.map((c) => `cycle ${c.cycle ?? 1} (due ${day(c.dueAt)})`).join(", ");
}

function checkDecision(claim: ClaimRecord, asOf: Date, add: Finder): void {
  const clock = claim.compliance.clocks.find((c) => c.key === "decision_21d");
  const decision = claim.decision;
  if (decision) {
    const kind = decision.outcome === "approved" ? "decision_acceptance" : "decision_denial";
    const letter = firstDelivered(claim, kind);
    const word = decision.outcome === "approved" ? "acceptance" : "denial";
    if (!letter) {
      // A notation-only decision letter is reported as WRITTEN_DELIVERY_PENDING (critical once the 21 days run).
      if (!claim.communications.some((c) => c.kind === kind)) {
        add("DECISION_NOT_COMMUNICATED", "critical", `Decision (${decision.outcome}, ${day(decision.decidedAt)}) has no written ${word} in the claim file.`, MDL_902.decision);
      }
      return;
    }
    const beforeProofOfLoss = claim.verification !== undefined && !claim.verification.proofOfLossComplete;
    if (!clock) {
      add("DECISION_CLOCK_MISSING", "warning", `Written ${word} ${letter.id} sent ${day(letter.sentAt)}, but no §7A decision clock is on file.`, MDL_902.decision);
    } else {
      const started = beforeProofOfLoss ? `§7A clock started ${day(clock.startedAt)}` : `${daysBetween(clock.startedAt, letter.sentAt)} day(s) after proofs of loss (${day(clock.startedAt)})`;
      const base = `Written ${word} ${letter.id} sent by email (${letter.provider}) on ${day(letter.sentAt)}, ${started}`;
      const late = time(letter.sentAt) > time(clock.dueAt);
      const notice = late ? moreTimeNotice(claim, clock) : undefined;
      if (!late && clock.status !== "breached") {
        add("DECISION_ON_TIME", "info", `${base}; due ${day(clock.dueAt)} — met.`, MDL_902.decision);
      } else if (notice) {
        const missed = missedStatusCycles(claim, new Date(letter.sentAt));
        if (missed.length === 0) {
          add(
            "DECISION_EXTENDED",
            "info",
            `${base}, after the ${day(clock.dueAt)} date — extended under §7B: a written more-time notice with reasons (${noticeLabel(notice)}) was sent within the period and every §7B status letter due before the decision was sent on time.`,
            MDL_902.moreTime,
          );
        } else {
          add(
            "DECISION_LATE",
            "critical",
            `${base}; due ${day(clock.dueAt)} — late. A §7B more-time notice was sent (${noticeLabel(notice)}), but the extension lapsed: status letter ${cyclesLabel(missed)} was not sent on time.`,
            MDL_902.decision,
          );
        }
      } else {
        add("DECISION_LATE", "critical", `${base}; due ${day(clock.dueAt)} — late, and no §7B more-time notice was sent within the period.`, MDL_902.decision);
      }
    }
    if (beforeProofOfLoss) {
      add(
        "DECISION_BEFORE_PROOF_OF_LOSS",
        "info",
        "Decision communicated before properly executed proofs of loss were complete; the §7A clock was opened and satisfied on the decision date.",
        MDL_902.decision,
      );
    }
    return;
  }

  if (!clock) {
    add("AWAITING_PROOF_OF_LOSS", "info", "§7A 21-day decision clock not started: properly executed proofs of loss are not yet complete.", MDL_902.decision);
    return;
  }
  const notice = moreTimeNotice(claim, clock);
  if (clock.status === "breached" || time(clock.dueAt) < asOf.getTime()) {
    // §7B: needing more time is permitted when the claimant is told so, with reasons, within the 21 days —
    // and then kept informed every 45 days.
    if (notice) {
      const missed = missedStatusCycles(claim, asOf);
      if (missed.length === 0) {
        add("DECISION_EXTENDED", "info", `Decision due ${day(clock.dueAt)} not yet made; written notice that more time is needed (${noticeLabel(notice)}) was sent within the period, and §7B status letters are on schedule.`, MDL_902.moreTime);
      } else {
        add(
          "DECISION_OVERDUE",
          "critical",
          `Proofs of loss received ${day(clock.startedAt)}; decision due ${day(clock.dueAt)}. A §7B more-time notice was sent (${noticeLabel(notice)}), but the extension lapsed: status letter ${cyclesLabel(missed)} was not sent on time.`,
          MDL_902.decision,
        );
      }
    } else {
      add("DECISION_OVERDUE", "critical", `Proofs of loss received ${day(clock.startedAt)}; no acceptance, denial or more-time notice by ${day(clock.dueAt)}.`, MDL_902.decision);
    }
    return;
  }
  const extended = notice ? `; more-time notice sent ${noticeLabel(notice)}` : "";
  add("DECISION_PENDING", "info", `Decision due ${day(clock.dueAt)} (proofs of loss received ${day(clock.startedAt)})${extended}.`, MDL_902.decision);
}

function checkDenialProvision(claim: ClaimRecord, add: Finder): void {
  const decision = claim.decision;
  if (decision?.outcome !== "denied") return;
  const provision = decision.provision?.trim() ?? "";
  if (!provision) {
    add("DENIAL_WITHOUT_PROVISION", "critical", "Denial does not reference the specific policy provision, condition or exclusion relied on.", MDL_902.decision);
    return;
  }
  const letters = claim.communications.filter((c) => c.kind === "decision_denial");
  if (letters.length === 0) return; // reported as DECISION_NOT_COMMUNICATED
  const citing = letters.find((l) => l.bodyText.includes(provision));
  if (!citing) {
    add("DENIAL_LETTER_MISSING_PROVISION", "critical", `Written denial ${letters[0].id} does not quote the provision relied on ("${provision}").`, MDL_902.decision);
  } else {
    add("DENIAL_CITES_PROVISION", "info", `Written denial ${citing.id} quotes "${provision}"; a copy is retained in the claim file.`, MDL_902.decision);
  }
}

/** Whole calendar days (UTC dates) from `from` to `to`. */
function calendarDays(from: ISODate, to: ISODate): number {
  return Math.round((time(to.slice(0, 10)) - time(from.slice(0, 10))) / DAY_MS);
}

/**
 * A denial that rests on the Duties After Loss condition (review reason code DUTIES_AFTER_LOSS, or a provision that
 * names the condition) has to come after the insured could comply: a written request for what is needed, then the
 * period the condition allows (60 days after the request for a signed, sworn proof of loss on the HO-3/HO-4 forms).
 * Denying with no request, or inside that period, denies for a duty that has not lapsed — an unfair-claims-practice
 * pattern. A warning rather than a violation: the file cannot show whether some other duty did lapse (a refused
 * examination, say), so a reviewer confirms.
 */
function checkDutiesDenial(claim: ClaimRecord, add: Finder): void {
  const decision = claim.decision;
  if (decision?.outcome !== "denied") return;
  const reasonCode = claim.review?.final?.reasonCode?.trim().toUpperCase();
  if (reasonCode !== DUTIES_REASON_CODE && !DUTIES_PROVISION.test(decision.provision ?? "")) return;
  const requests = claim.communications
    .filter((c) => c.kind === "info_request" && time(c.sentAt) <= time(decision.decidedAt))
    .sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  const first = requests.find((c) => !isNotation(c));
  const denied = `Denial of ${day(decision.decidedAt)} rests on the Duties After Loss condition`;
  const period = `the condition gives the insured ${DUTIES_PROOF_OF_LOSS_DAYS} days after a written request to send a signed, sworn proof of loss`;
  if (!first) {
    const notation = requests.find(isNotation);
    const pending = notation ? ` (notation ${notation.id} is awaiting written delivery)` : "";
    add(
      "DENIAL_BEFORE_DUTY_LAPSED",
      "warning",
      `${denied}, but no written request for information reached the claimant before it${pending}; ${period}. Request what is needed in writing and let that period run before denying on this ground.`,
    );
    return;
  }
  const days = calendarDays(first.sentAt, decision.decidedAt);
  if (days > DUTIES_PROOF_OF_LOSS_DAYS) return;
  const lapses = new Date(time(first.sentAt.slice(0, 10)) + (DUTIES_PROOF_OF_LOSS_DAYS + 1) * DAY_MS).toISOString();
  add(
    "DENIAL_BEFORE_DUTY_LAPSED",
    "warning",
    `${denied}, ${days} day(s) after the first written request (${first.id}, ${day(first.sentAt)}); ${period}, so that duty had not lapsed. Confirm another duty had lapsed, or wait until ${day(lapses)} before denying on this ground.`,
  );
}

function checkStatusLetters(claim: ClaimRecord, asOf: Date, add: Finder): void {
  const clocks = claim.compliance.clocks.filter((c) => c.key === "status_45d").sort((a, b) => (a.cycle ?? 1) - (b.cycle ?? 1));
  if (clocks.length === 0) return;
  const decisionLetter = claim.communications.filter((c) => DECISION_KINDS.has(c.kind) && !isNotation(c)).sort((a, b) => a.sentAt.localeCompare(b.sentAt))[0];
  let met = 0;
  let violations = 0;
  for (const c of clocks) {
    const cycle = c.cycle ?? 1;
    if (c.status === "met") met++;
    else if (c.status === "breached" && c.satisfiedAt) {
      violations++;
      add("STATUS_LETTER_LATE", "critical", `§7B status letter for cycle ${cycle} sent ${day(c.satisfiedAt)}, after it was due ${day(c.dueAt)}.`, MDL_902.moreTime);
    } else if (outstandingBreach(c, asOf) || (c.status === "not_applicable" && !c.satisfiedAt && decisionLetter && time(c.dueAt) < time(decisionLetter.sentAt))) {
      // The last clause catches files closed before closeClock kept a missed cycle breached.
      violations++;
      const tail = decisionLetter && time(c.dueAt) < time(decisionLetter.sentAt) ? `; none was sent before the written decision on ${day(decisionLetter.sentAt)}` : " and has not been sent";
      add("STATUS_LETTER_OVERDUE", "critical", `§7B status letter for cycle ${cycle} was due ${day(c.dueAt)}${tail}.`, MDL_902.moreTime);
    }
  }
  if (violations > 0) return;
  const pending = clocks.find((c) => c.status === "open");
  const tail = decisionLetter
    ? `no further letters required after the written decision on ${day(decisionLetter.sentAt)}`
    : pending
      ? `next letter due ${day(pending.dueAt)}`
      : "no letter currently due";
  add("STATUS_LETTERS_ON_SCHEDULE", "info", `${met} §7B status letter(s) sent on time; ${tail}.`, MDL_902.moreTime);
}

const KIND_LABELS: Record<CommunicationKind, string> = {
  acknowledgment: "Acknowledgment",
  info_request: "Information request",
  status_update: "Status letter",
  decision_acceptance: "Written acceptance",
  decision_denial: "Written denial",
  payment_confirmation: "Payment confirmation",
};

const KIND_REFS: Record<CommunicationKind, string> = {
  acknowledgment: MDL_902.ack,
  info_request: MDL_902.forms,
  status_update: MDL_902.moreTime,
  decision_acceptance: MDL_902.decision,
  decision_denial: MDL_902.decision,
  payment_confirmation: `Process Charter ${FINDING_CONTROLS.PAYMENT_CONFIRMATION_MISSING}`,
};

const CLOCK_NAMES: Record<SlaClock["key"], string> = { ack_15d: "§6A acknowledgment", decision_21d: "§7A decision", status_45d: "§7B status letter" };

/** The clocks a notation's letter would have moved had it been delivered. */
function clocksAwaiting(claim: ClaimRecord, kind: CommunicationKind): SlaClock[] {
  const clocks = claim.compliance.clocks;
  const decision = clocks.find((c) => c.key === "decision_21d" && !c.satisfiedAt && (c.status === "open" || c.status === "breached"));
  const unextended = decision && !decision.extendedAt ? decision : undefined;
  switch (kind) {
    case "acknowledgment":
      return clocks.filter((c) => c.key === "ack_15d" && !c.satisfiedAt && c.status !== "not_applicable");
    case "decision_acceptance":
    case "decision_denial":
      return decision ? [decision] : [];
    case "status_update": {
      const cycle = clocks.filter((c) => c.key === "status_45d" && !c.satisfiedAt && (c.status === "open" || c.status === "breached")).sort((a, b) => (a.cycle ?? 1) - (b.cycle ?? 1))[0];
      return [cycle, unextended].filter((c): c is SlaClock => c !== undefined);
    }
    case "info_request":
      return unextended ? [unextended] : [];
    case "payment_confirmation":
      return [];
  }
}

function checkWrittenDelivery(claim: ClaimRecord, asOf: Date, add: Finder): void {
  for (const n of claim.communications.filter(isNotation).sort((a, b) => a.sentAt.localeCompare(b.sentAt))) {
    const superseded = claim.communications.some((c) => c.kind === n.kind && !isNotation(c) && (n.kind === "acknowledgment" || c.sentAt >= n.sentAt));
    if (superseded) continue;
    const awaiting = clocksAwaiting(claim, n.kind);
    const breached = awaiting.filter((c) => outstandingBreach(c, asOf));
    const label = KIND_LABELS[n.kind];
    const what =
      n.kind === "acknowledgment"
        ? "it has not reached the claimant, and neither have the claim forms and instructions in it (§6D). Acknowledge the claim by phone or mail and record the date and method in the claim file"
        : "it has not reached the claimant. Mail it (or call the claimant) and record the date and method in the claim file";
    const clockText = awaiting.length
      ? ` ${awaiting.map((c) => `The ${CLOCK_NAMES[c.key]} clock (due ${day(c.dueAt)}) ${outstandingBreach(c, asOf) ? "has passed" : "stays open until then"}`).join("; ")}.`
      : "";
    add(
      WRITTEN_DELIVERY_PENDING,
      breached.length > 0 ? "critical" : "warning",
      `${label} ${n.id} was filed on ${day(n.sentAt)} as a claim-file notation because no email is on file — ${what}.${clockText}`,
      KIND_REFS[n.kind],
    );
  }
}

function checkFileEvidence(claim: ClaimRecord, add: Finder, events: readonly AuditEvent[] | undefined): void {
  const done = claim.run.steps.filter((s) => s.status === "completed" || s.status === "skipped");
  if (events) {
    const own = events.filter((e) => e.claimId === undefined || e.claimId === claim.id);
    const missing = done.filter((s) => !own.some((e) => e.action === `step.${s.status}` && e.step === s.id)).map((s) => s.id);
    const communicated = new Set(
      own.filter((e) => e.action === "email.sent" || e.action === "claim_file.notation").map((e) => (typeof e.detail.communicationId === "string" ? e.detail.communicationId : "")),
    );
    const letters = claim.communications.filter((c) => !communicated.has(c.id)).map((c) => c.id);
    if (missing.length) add("FILE_EVIDENCE_MISSING", "critical", `Completed steps without dated audit evidence: ${missing.join(", ")}.`, MDL_902.fileDocumentation);
    if (letters.length) add("COMM_EVIDENCE_MISSING", "critical", `Letters without a send/notation audit event: ${letters.join(", ")}.`, MDL_902.fileDocumentation);
    if (!missing.length && !letters.length) {
      add(
        "FILE_RECONSTRUCTABLE",
        "info",
        `Every completed step has dated audit evidence (${done.map((s) => `${s.id} ${day(s.endedAt)}`).join(", ") || "none yet"}); ${claim.communications.length} letter(s) evidenced; ${own.length} audit events.`,
        MDL_902.fileDocumentation,
      );
    }
    return;
  }
  const gaps = done.filter((s) => !s.endedAt || !claim.run.trace.some((t) => t.step === s.id && t.status === s.status)).map((s) => s.id);
  if (gaps.length) add("FILE_TRACE_GAP", "warning", `Completed steps missing from the run trace: ${gaps.join(", ")}.`, MDL_902.fileDocumentation);
  else add("FILE_RECONSTRUCTABLE", "info", `Every completed step is dated in the run trace: ${done.map((s) => s.id).join(", ") || "none yet"}.`, MDL_902.fileDocumentation);
}

function checkPayment(claim: ClaimRecord, add: Finder): void {
  const { payment, decision } = claim;
  if (!payment) {
    if (decision?.outcome === "approved" && decision.payoutCents > 0 && claim.run.steps.some((s) => s.id === "payment" && (s.status === "completed" || s.status === "skipped"))) {
      add("PAYMENT_MISSING", "warning", `Approved payout of ${money(decision.payoutCents)} has no payment on file.`);
    }
    return;
  }
  if (!decision) {
    add("PAYMENT_WITHOUT_DECISION", "critical", `Payment ${payment.outboundPaymentId} (${money(payment.amountCents)}) exists without a recorded decision.`);
    return;
  }
  if (decision.outcome !== "approved") {
    add("PAYMENT_ON_DENIAL", "critical", `Payment ${payment.outboundPaymentId} (${money(payment.amountCents)}) was created on a denied claim.`);
    return;
  }
  let ok = true;
  if (time(payment.createdAt) < time(decision.decidedAt)) {
    ok = false;
    add("PAYMENT_BEFORE_DECISION", "critical", `Payment ${payment.outboundPaymentId} created ${payment.createdAt}, before the decision at ${decision.decidedAt}.`);
  }
  if (payment.amountCents !== decision.payoutCents) {
    ok = false;
    add("PAYMENT_AMOUNT_MISMATCH", "critical", `Payment ${payment.outboundPaymentId} is ${money(payment.amountCents)} but the decided payout is ${money(decision.payoutCents)}.`);
  }
  if (ok) {
    add(
      "PAYMENT_AFTER_DECISION",
      "info",
      `Payment ${payment.outboundPaymentId} of ${money(payment.amountCents)} created ${day(payment.createdAt)} after the approval of ${day(decision.decidedAt)} by ${decision.decidedBy.type}:${decision.decidedBy.id} (idempotency key ${payment.idempotencyKey}).`,
    );
  }
  if (payment.status === "failed" || payment.status === "returned" || payment.status === "canceled") {
    add("PAYMENT_NOT_COMPLETED", "warning", `Payment ${payment.outboundPaymentId} is ${payment.status}${payment.failureReason ? `: ${payment.failureReason}` : ""}; the claimant has not been paid.`);
  } else if (payment.status === "posted" && !claim.communications.some((c) => c.kind === "payment_confirmation")) {
    add("PAYMENT_CONFIRMATION_MISSING", "warning", `Payment ${payment.outboundPaymentId} posted but no payment confirmation was sent to the claimant.`);
  }
}

function checkFourEyes(claim: ClaimRecord, limitCents: number, add: Finder): void {
  const decision = claim.decision;
  if (decision?.outcome !== "approved") return;
  if (decision.payoutCents > limitCents) {
    if (decision.decidedBy.type === "human") {
      add("FOUR_EYES_HUMAN_APPROVAL", "info", `Approval of ${money(decision.payoutCents)} (above the ${money(limitCents)} straight-through limit) was decided by human reviewer ${decision.decidedBy.id}.`);
    } else {
      add("FOUR_EYES_VIOLATION", "critical", `Approval of ${money(decision.payoutCents)} exceeds the ${money(limitCents)} straight-through limit but was decided by ${decision.decidedBy.type}:${decision.decidedBy.id}, not a human reviewer.`);
    }
  } else if (decision.decidedBy.type !== "human") {
    add("STRAIGHT_THROUGH_WITHIN_LIMIT", "info", `Straight-through approval of ${money(decision.payoutCents)} is within the ${money(limitCents)} limit.`);
  }
}

/** CTRL-POL-INFORCE: an approval needs the policy confirmed in force at the date of loss, or a documented override. */
function checkPolicyInForce(claim: ClaimRecord, add: Finder): void {
  const decision = claim.decision;
  if (decision?.outcome !== "approved") return;
  const v = claim.verification;
  if (v?.policyInForceAtLoss) return;
  const why = v ? "the policy was not confirmed in force on the date of loss" : "no verification result is on file";
  const final = claim.review?.final;
  const overridden = final !== undefined && (final.decision === "approve" || final.decision === "adjust") && !!final.reasonCode?.trim() && !!final.notes?.trim();
  if (overridden && final) {
    add(
      "COVERAGE_OVERRIDE_DOCUMENTED",
      "warning",
      `Approval of ${money(decision.payoutCents)} although ${why} — override documented: reviewer ${final.reviewer} recorded reason code ${final.reasonCode?.trim()} with notes on ${day(final.decidedAt)}. Confirm the override with a second reviewer.`,
    );
  } else {
    add(
      "APPROVAL_POLICY_NOT_IN_FORCE",
      "critical",
      `Approval of ${money(decision.payoutCents)} by ${decision.decidedBy.type}:${decision.decidedBy.id} although ${why}, with no documented coverage override (a reason code and notes from the reviewer).`,
    );
  }
}

/** Critical Assayer deviations on the latest grade that the checks above do not already cover. */
function checkGradeDeviations(claim: ClaimRecord, add: Finder): void {
  const latest = [...claim.grades].sort((a, b) => a.gradedAt.localeCompare(b.gradedAt)).at(-1);
  if (!latest) return;
  for (const d of latest.deviations) {
    if (d.severity !== "critical" || d.control === POLICY_IN_FORCE_CONTROL) continue;
    const where = [d.control, d.step ? `at ${d.step}` : ""].filter(Boolean).join(" ");
    add(
      CRITICAL_DEVIATION_ON_FILE,
      "warning",
      `Assayer ${latest.stage.replace("_", "-")} grade ${latest.id} (${day(latest.gradedAt)}) recorded a critical ${d.type.replace(/_/g, " ")}${where ? ` (${where})` : ""}: ${d.detail}`,
      d.control ? `Process Charter ${d.control}` : "Process Charter",
    );
  }
}

function checkJurisdiction(claim: ClaimRecord, add: Finder): void {
  const j = claim.compliance.jurisdiction;
  if (!j || j === "UNKNOWN") {
    add("JURISDICTION_UNRESOLVED", "warning", "Risk state unknown: clocks were computed under the NAIC model profile (calendar days). Confirm the adopting state's rules.", MDL_902.days);
    return;
  }
  const profile = profileForState(j);
  if (profile.verification === "needs_legal_review") {
    add(
      "PROFILE_NEEDS_LEGAL_REVIEW",
      "info",
      `Clocks computed under the illustrative ${profile.id} profile (${describeDayCounting(profile).toLowerCase()}) for ${j}; confirm against the state's current regulation.`,
      MDL_902.days,
    );
  }
}

/* ───────────────────────────── Entry point ───────────────────────────── */

/**
 * Evaluates every MDL-902 / Process Charter control on the claim file as of `asOf`. Pure: reads the claim,
 * never mutates it. Pass `events` (the claim's audit events) to check §4 evidence against the ledger.
 */
export function evaluateCompliance(claim: ClaimRecord, asOf: Date, opts: EvaluateOptions = {}): ComplianceFinding[] {
  const at = asOf.toISOString();
  const findings: ComplianceFinding[] = [];
  // Controls with no MDL-902 section (segregation of duties, four-eyes) reference the Process Charter control.
  const add: Finder = (code, severity, detail, ref) => {
    const fallback = (FINDING_CONTROLS as Record<string, string>)[code];
    findings.push({ code, severity, detail, ref: ref ?? (fallback ? `Process Charter ${fallback}` : "Process Charter"), at });
  };
  checkAcknowledgment(claim, asOf, add);
  checkDecision(claim, asOf, add);
  checkDenialProvision(claim, add);
  checkDutiesDenial(claim, add);
  checkStatusLetters(claim, asOf, add);
  checkWrittenDelivery(claim, asOf, add);
  checkFileEvidence(claim, add, opts.events);
  checkPayment(claim, add);
  checkFourEyes(claim, opts.autoApproveLimitCents ?? DEFAULT_AUTO_APPROVE_LIMIT_CENTS, add);
  checkPolicyInForce(claim, add);
  checkGradeDeviations(claim, add);
  checkJurisdiction(claim, add);
  return findings;
}

/** Only the WRITTEN_DELIVERY_PENDING findings (the comms agent records them as soon as a notation is filed). */
export function writtenDeliveryFindings(claim: ClaimRecord, asOf: Date): ComplianceFinding[] {
  const at = asOf.toISOString();
  const findings: ComplianceFinding[] = [];
  checkWrittenDelivery(claim, asOf, (code, severity, detail, ref) => findings.push({ code, severity, detail, ref, at }));
  return findings;
}

export function hasCriticalFinding(findings: readonly ComplianceFinding[]): boolean {
  return findings.some((f) => f.severity === "critical");
}
