/**
 * Conformance checking — token replay of a claim's execution trace against the governed Process Charter.
 *
 * The charter's node order is the reference sequence (it mirrors STEP_ORDER). Replaying `run.trace`:
 *  - a step that fires (completed | skipped) for the first time behind the replay frontier is `out_of_order`;
 *  - a step completed more than once is `rework` (critical for payment: a possible duplicate disbursement);
 *  - a trace step the charter does not declare is `unexpected_step`;
 *  - every charter step before `upTo` (exclusive) that is not completed/skipped is a `missing_step`, as is a payment
 *    skipped although the decision approved a payable amount (the conditional branch that should have fired).
 * Control checks evaluate the claim file against the charter's controls, and SLA checks read the MDL-902 clocks.
 *
 * Pure: never mutates the claim (clocks are evaluated "as of", not refreshed).
 */
import { extensionHolds, extensionLapse, isExtended, MDL_902 } from "@/core/regulatory";
import type { ClaimRecord, CommunicationRecord, ConformanceDeviation, ProcessCharter, SlaClock, SlaClockKey, StepId, StepState } from "@/core/types";
import { calendarDaysLate, formatCents, isoDay, plural } from "./format";
import { CONTROL_IDS, DEFAULT_ROUTING, charterStepOrder, controlHost, findNode } from "./charter";

export interface ConformanceOptions {
  /** Straight-through ceiling for the four-eyes control (defaults to the §3.3 default, $5,000). */
  autoApproveLimitCents?: number;
}

const DONE: ReadonlySet<StepState["status"]> = new Set(["completed", "skipped"]);
/** Earlier payout attempts that justify re-issuing the payment (PaymentRecord.previousAttempts). */
const REISSUE_STATUSES: ReadonlySet<string> = new Set(["failed", "returned", "canceled"]);

export function stepState(claim: ClaimRecord, step: StepId): StepState | undefined {
  return claim.run.steps.find((s) => s.id === step);
}

export function isDone(claim: ClaimRecord, step: StepId): boolean {
  const state = stepState(claim, step);
  return state !== undefined && DONE.has(state.status);
}

function stepName(charter: ProcessCharter, step: StepId): string {
  const node = findNode(charter, step);
  return node ? `${step} (${node.label})` : step;
}

/** Steps of the charter strictly before `upTo` (all steps when `upTo` is undefined or not on the charter). */
export function stepsBefore(charter: ProcessCharter, upTo?: StepId): StepId[] {
  const order = charterStepOrder(charter);
  const at = upTo ? order.indexOf(upTo) : -1;
  return at === -1 ? order : order.slice(0, at);
}

/** Index in the trace of a step's first completed/skipped firing (-1 if it never fired). */
function firstFiring(claim: ClaimRecord, step: StepId, statuses: ReadonlySet<string> = DONE): number {
  return claim.run.trace.findIndex((e) => e.step === step && statuses.has(e.status));
}

/* ───────────────────────────── Trace replay ───────────────────────────── */

function replayTrace(claim: ClaimRecord, charter: ProcessCharter): ConformanceDeviation[] {
  const order = charterStepOrder(charter);
  const index = new Map(order.map((s, i) => [s, i] as const));
  const out: ConformanceDeviation[] = [];
  const fired = new Set<StepId>();
  const completions = new Map<StepId, number>();
  const unexpected = new Set<string>();
  let frontier = -1;
  let frontierStep: StepId | undefined;

  for (const entry of claim.run.trace) {
    const idx = index.get(entry.step);
    if (idx === undefined) {
      if (!unexpected.has(entry.step)) {
        unexpected.add(entry.step);
        out.push({ type: "unexpected_step", step: entry.step, severity: "warning", detail: `Step "${entry.step}" executed but is not declared on Process Charter v${charter.version}` });
      }
      continue;
    }
    if (entry.status === "completed") completions.set(entry.step, (completions.get(entry.step) ?? 0) + 1);
    if (!DONE.has(entry.status) || fired.has(entry.step)) continue;
    fired.add(entry.step);
    if (idx < frontier && frontierStep) {
      out.push({
        type: "out_of_order",
        step: entry.step,
        severity: "warning",
        detail: `${stepName(charter, entry.step)} ${entry.status} after ${frontierStep}; the charter places it before ${frontierStep}`,
      });
    } else {
      frontier = idx;
      frontierStep = entry.step;
    }
  }

  for (const step of order) {
    const n = completions.get(step) ?? 0;
    if (n <= 1) continue;
    const payment = step === "payment";
    if (payment) {
      // A re-issued payout (after a failed, returned or canceled attempt recorded on the payment) legitimately completes
      // the step again; only completions no earlier attempt explains are possible duplicate disbursements.
      const reissues = (claim.payment?.previousAttempts ?? []).filter((a) => REISSUE_STATUSES.has(a.status)).length;
      if (n <= 1 + reissues) {
        out.push({
          type: "rework",
          step,
          severity: "info",
          detail: `${stepName(charter, step)} completed ${n} times — payout re-issued after ${reissues} failed/returned/canceled attempt${reissues === 1 ? "" : "s"} on the payment record (attempt ${claim.payment?.attempt ?? n})`,
        });
        continue;
      }
    }
    out.push({
      type: "rework",
      step,
      severity: payment ? "critical" : "warning",
      detail: `${stepName(charter, step)} completed ${n} times (${n - 1} rework${n - 1 === 1 ? "" : "s"})${payment ? " — possible duplicate disbursement" : ""}`,
    });
  }
  return out;
}

function missingSteps(claim: ClaimRecord, charter: ProcessCharter, upTo?: StepId): ConformanceDeviation[] {
  const boundary = upTo && charterStepOrder(charter).includes(upTo) ? upTo : undefined;
  return stepsBefore(charter, boundary)
    .filter((step) => !isDone(claim, step))
    .map((step) => ({
      type: "missing_step" as const,
      step,
      severity: "critical" as const,
      detail: `${stepName(charter, step)} is ${stepState(claim, step)?.status ?? "not on the run"}; it must complete${boundary ? ` before ${boundary}` : " before the run can close"}`,
    }));
}

/** The approved-payment branch (decision_notice → payment) must fire when there is a payable amount. */
function branchDeviations(claim: ClaimRecord, charter: ProcessCharter, upTo?: StepId): ConformanceDeviation[] {
  const d = claim.decision;
  if (!stepsBefore(charter, upTo).includes("payment") || d?.outcome !== "approved" || d.payoutCents <= 0) return [];
  if (stepState(claim, "payment")?.status !== "skipped") return [];
  return [
    {
      type: "missing_step",
      step: "payment",
      severity: "critical",
      detail: `Payment was skipped although the decision approved ${formatCents(d.payoutCents)} (branch "decision = approved" not taken)`,
    },
  ];
}

/* ───────────────────────────── Controls ───────────────────────────── */

const normalizeText = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

function violation(charter: ProcessCharter, controlId: string, fallbackStep: StepId, severity: ConformanceDeviation["severity"], detail: string): ConformanceDeviation {
  return { type: "control_violation", control: controlId, step: controlHost(charter, controlId) ?? fallbackStep, severity, detail };
}

function paymentControls(claim: ClaimRecord, charter: ProcessCharter): ConformanceDeviation[] {
  const out: ConformanceDeviation[] = [];
  const p = claim.payment;
  const d = claim.decision;
  const id = CONTROL_IDS.payAfterDecision;
  if (p) {
    if (!d) out.push(violation(charter, id, "payment", "critical", `Payment ${p.outboundPaymentId} (${formatCents(p.amountCents)}) exists without a recorded decision`));
    else if (d.outcome !== "approved") out.push(violation(charter, id, "payment", "critical", `Payment ${p.outboundPaymentId} issued on a ${d.outcome} claim`));
    else {
      if (p.amountCents !== d.payoutCents) {
        out.push(violation(charter, id, "payment", "critical", `Payment amount ${formatCents(p.amountCents)} differs from the decided payout ${formatCents(d.payoutCents)}`));
      }
      if (new Date(p.createdAt).getTime() < new Date(d.decidedAt).getTime()) {
        out.push(violation(charter, id, "payment", "critical", `Payment created ${p.createdAt} before the decision was recorded ${d.decidedAt}`));
      }
    }
  }
  const paid = firstFiring(claim, "payment", new Set(["completed"]));
  if (paid !== -1) {
    const noticed = firstFiring(claim, "decision_notice", new Set(["completed"]));
    if (noticed === -1 || noticed > paid) out.push(violation(charter, id, "payment", "warning", "Payment released before the written decision notice was sent"));
  }
  return out;
}

function decisionControls(claim: ClaimRecord, charter: ProcessCharter, limitCents: number): ConformanceDeviation[] {
  const out: ConformanceDeviation[] = [];
  const d = claim.decision;
  if (!d) return out;
  if (d.outcome === "denied") {
    const provision = d.provision?.trim() ?? "";
    if (!provision) out.push(violation(charter, CONTROL_IDS.denialProvision, "decision_notice", "critical", "Denial recorded without the specific policy provision relied on (MDL-902 §7A)"));
    const letter = claim.communications.find((c) => c.kind === "decision_denial");
    if (provision && letter && !normalizeText(letter.bodyText).includes(normalizeText(provision))) {
      out.push(violation(charter, CONTROL_IDS.denialProvision, "decision_notice", "warning", `Denial letter ${letter.id} does not quote the provision relied on ("${provision}")`));
    }
    return out;
  }
  const straightThrough = d.decidedBy.type === "system" || claim.review?.straightThrough !== undefined;
  if (straightThrough && !claim.review?.final && d.payoutCents > limitCents) {
    out.push(
      violation(
        charter,
        CONTROL_IDS.fourEyesHighValue,
        "human_review",
        "critical",
        `Payout ${formatCents(d.payoutCents)} approved straight-through above the ${formatCents(limitCents)} limit without a human decision`,
      ),
    );
  }
  const v = claim.verification;
  if (!v) out.push(violation(charter, CONTROL_IDS.policyInForce, "verify", "critical", "Claim approved without a verification result on file"));
  else if (!v.policyInForceAtLoss) out.push(violation(charter, CONTROL_IDS.policyInForce, "verify", "critical", "Claim approved although the policy was not confirmed in force on the date of loss"));
  return out;
}

/** Provider of a record filed when a letter could not be delivered (no claimant email): a notation, not a letter. */
export const CLAIM_FILE_NOTATION = "claim-file-notation";

/** A letter that actually went to the claimant — a claim-file notation records an undelivered letter, it is not one. */
export function isDeliveredLetter(c: Pick<CommunicationRecord, "provider">): boolean {
  return c.provider !== CLAIM_FILE_NOTATION;
}

/** The first delivered letter of a kind, and whether a notation of that kind is on file instead. */
export function letterOnFile(claim: ClaimRecord, kind: CommunicationRecord["kind"]): { letter?: CommunicationRecord; notation?: CommunicationRecord } {
  const ofKind = claim.communications.filter((c) => c.kind === kind);
  return { letter: ofKind.find(isDeliveredLetter), notation: ofKind.find((c) => !isDeliveredLetter(c)) };
}

/**
 * §6A/§6D: only a delivered acknowledgment counts. A claim-file notation (no email on file) records that the letter
 * is still owed — a §6A notation records an acknowledgment that HAPPENED (e.g. by phone); it is not one — so it is a
 * warning until staff mail the letter or call the claimant and record the delivery.
 */
function acknowledgmentControls(claim: ClaimRecord, charter: ProcessCharter): ConformanceDeviation[] {
  const { letter, notation } = letterOnFile(claim, "acknowledgment");
  if (!letter) {
    if (notation) {
      return [
        violation(
          charter,
          CONTROL_IDS.ack15d,
          "acknowledge",
          "warning",
          `Acknowledgment not delivered: only a claim-file notation (${notation.id}) is on file — mail the letter or contact the claimant and record the dated acknowledgment (MDL-902 §6A)`,
        ),
      ];
    }
    return isDone(claim, "acknowledge")
      ? [violation(charter, CONTROL_IDS.ack15d, "acknowledge", "critical", "Acknowledge step finished but no delivered acknowledgment is on file")]
      : [];
  }
  if (!letter.regulatoryRefs.includes(MDL_902.forms)) {
    return [violation(charter, CONTROL_IDS.forms6d, "acknowledge", "info", `Acknowledgment ${letter.id} does not reference the §6D forms and instructions`)];
  }
  return [];
}

function fileControls(claim: ClaimRecord, charter: ProcessCharter, upTo?: StepId): ConformanceDeviation[] {
  const out: ConformanceDeviation[] = [];
  for (const step of stepsBefore(charter, upTo)) {
    const state = stepState(claim, step);
    if (state?.status !== "completed") continue;
    if (!state.startedAt || !state.endedAt) {
      out.push(violation(charter, CONTROL_IDS.fileReconstructable, step, "warning", `${stepName(charter, step)} completed without recorded start/end timestamps`));
    } else if (!claim.run.trace.some((e) => e.step === step && e.status === "completed")) {
      out.push(violation(charter, CONTROL_IDS.fileReconstructable, step, "warning", `${stepName(charter, step)} is completed but absent from the execution trace`));
    }
  }
  return out;
}

/* ───────────────────────────── SLA clocks ───────────────────────────── */

const CLOCK_CONTROLS: Record<SlaClockKey, { control: string; step: StepId; name: string }> = {
  ack_15d: { control: CONTROL_IDS.ack15d, step: "acknowledge", name: `Acknowledgment (${MDL_902.ack})` },
  decision_21d: { control: CONTROL_IDS.decision21d, step: "decision_notice", name: `Decision after proofs of loss (${MDL_902.decision})` },
  status_45d: { control: CONTROL_IDS.status45d, step: "decision_notice", name: `Status letter (${MDL_902.moreTime})` },
};

/**
 * An unsatisfied clock is outstanding-breached when marked breached or (still open and) past due as of `asOf`.
 * A decision clock whose §7B extension holds (a timely more-time notice, and every status letter due since sent on
 * time) is not breached by its 21-day date: the 45-day status-letter cadence governs it instead. Once a status letter
 * is missed the extension has lapsed and the 21-day date binds again (extensionHolds in src/core/regulatory.ts, the
 * judgment the compliance evaluation and every display of the clock make). `clocks` are all the claim's clocks.
 */
export function clockOutstandingBreach(clocks: readonly SlaClock[], clock: SlaClock, asOf: Date): boolean {
  if (clock.satisfiedAt || clock.status === "met" || clock.status === "not_applicable") return false;
  if (clock.status === "breached") return true;
  return !extensionHolds(clocks, clock, asOf) && new Date(clock.dueAt).getTime() < asOf.getTime();
}

/**
 * A decision clock decided after its 21-day date under a §7B extension that had lapsed by the decision (a status letter
 * missed): the decision was late, as the compliance evaluation reports (DECISION_LATE), although satisfyClock stored
 * the extended clock met. `clocks` are all the claim's clocks.
 */
export function decidedAfterLapsedExtension(clocks: readonly SlaClock[], clock: SlaClock): boolean {
  if (!isExtended(clock) || !clock.satisfiedAt || new Date(clock.satisfiedAt).getTime() <= new Date(clock.dueAt).getTime()) return false;
  return extensionLapse(clocks, clock, new Date(clock.satisfiedAt)).length > 0;
}

/** "; the §7B extension lapsed: status letter cycle 1 (due 2027-01-15) was not sent on time", or "" when none was missed. */
export function extensionLapseNote(missed: readonly SlaClock[]): string {
  if (missed.length === 0) return "";
  const cycles = missed.map((c) => `cycle ${c.cycle ?? 1} (due ${isoDay(c.dueAt)})`).join(", ");
  return `; the §7B extension lapsed: status letter${missed.length === 1 ? "" : "s"} ${cycles} ${missed.length === 1 ? "was" : "were"} not sent on time`;
}

function slaBreaches(claim: ClaimRecord, charter: ProcessCharter, asOf: Date): ConformanceDeviation[] {
  const out: ConformanceDeviation[] = [];
  const clocks = claim.compliance.clocks;
  for (const clock of clocks) {
    const spec = CLOCK_CONTROLS[clock.key];
    if (!spec) continue;
    const name = clock.key === "status_45d" && clock.cycle ? `${spec.name}, cycle ${clock.cycle}` : spec.name;
    const step = controlHost(charter, spec.control) ?? spec.step;
    // Empty unless this is an extended decision clock whose extension lapsed (judged at the decision once decided).
    const lapseNote = extensionLapseNote(extensionLapse(clocks, clock, asOf));
    if (clock.satisfiedAt && (clock.status === "breached" || decidedAfterLapsedExtension(clocks, clock))) {
      out.push({
        type: "sla_breach",
        step,
        control: spec.control,
        severity: "warning",
        detail: `${name} satisfied ${plural(calendarDaysLate(clock.dueAt, clock.satisfiedAt), "day")} late (due ${isoDay(clock.dueAt)})${lapseNote}`,
      });
    } else if (clockOutstandingBreach(clocks, clock, asOf)) {
      out.push({
        type: "sla_breach",
        step,
        control: spec.control,
        severity: "critical",
        detail: `${name} overdue: due ${isoDay(clock.dueAt)}, not satisfied as of ${isoDay(asOf.toISOString())}${lapseNote}`,
      });
    }
  }
  return out;
}

/* ───────────────────────────── Entry point ───────────────────────────── */

function dedupe(deviations: ConformanceDeviation[]): ConformanceDeviation[] {
  const seen = new Set<string>();
  return deviations.filter((d) => {
    const key = `${d.type}|${d.step ?? ""}|${d.control ?? ""}|${d.detail}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Replays the claim's run against the charter as of `asOf`. `upTo` (exclusive) bounds the missing-step check: the
 * grade step checks everything before "grade", the final grade everything before "compliance_close"; omit it to
 * require the whole run. `opts.autoApproveLimitCents` sets the four-eyes ceiling (default $5,000).
 */
export function checkConformance(claim: ClaimRecord, charter: ProcessCharter, asOf: Date, upTo?: StepId, opts: ConformanceOptions = {}): ConformanceDeviation[] {
  const limit = opts.autoApproveLimitCents ?? DEFAULT_ROUTING.autoApproveLimitCents;
  return dedupe([
    ...replayTrace(claim, charter),
    ...missingSteps(claim, charter, upTo),
    ...branchDeviations(claim, charter, upTo),
    ...acknowledgmentControls(claim, charter),
    ...decisionControls(claim, charter, limit),
    ...paymentControls(claim, charter),
    ...fileControls(claim, charter, upTo),
    ...slaBreaches(claim, charter, asOf),
  ]);
}

export function countBySeverity(deviations: readonly ConformanceDeviation[]): Record<ConformanceDeviation["severity"], number> {
  const out = { info: 0, warning: 0, critical: 0 };
  for (const d of deviations) out[d.severity] += 1;
  return out;
}
