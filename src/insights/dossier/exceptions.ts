/**
 * Charter Dossier — the exception-path catalogue (WP6).
 *
 * The charter's edges describe the declared flow. What happens when a step does not take it (a reviewer asks for
 * information, a payout is returned, a letter cannot be delivered) is decided in code, so the procedure document
 * prints those paths from this code-owned catalogue rather than leaving them out. Each entry names the trigger, the
 * step that hosts it, where the claim goes next, and the ledger action that records it.
 *
 * This is a static description of what the code does today. It is not derived from the ledger and it is not a
 * count of how often a path was taken (Worked Paths and the Dwell and Rework Assay measure that). A test checks that
 * every ledger action named here is still written by src/core or src/agents (as a literal, or as one of the
 * orchestrator's `step.<outcome>` events), so an entry cannot outlive the code path it describes; it cannot check
 * that the prose is complete.
 *
 * Pure data: no clock, no I/O.
 */
import type { StepId } from "@/core/types";

export interface ExceptionPath {
  id: string;
  name: string;
  /** What sets the path off. */
  trigger: string;
  /** The charter step where it happens ("any" for the orchestrator's own handling). */
  host: StepId | "any";
  /** Where the claim goes next. */
  destination: string;
  /** Ledger actions that record it (written by src/core or src/agents). */
  ledgerActions: readonly string[];
}

export const EXCEPTION_PATHS: readonly ExceptionPath[] = [
  {
    id: "straight_through",
    name: "Straight-through decision",
    trigger: "The pre-decision grade routes straight-through and the review gate finds no blocker of its own",
    host: "human_review",
    destination: "The gate records an approval for the recommended payout under the straight-through policy, with no reviewer; the run continues at the written decision notice",
    ledgerActions: ["review.straight_through"],
  },
  {
    id: "information_request",
    name: "Information request",
    trigger: "The reviewer asks the claimant for documents or answers instead of deciding",
    host: "human_review",
    destination: "An information-request letter is sent and the claim stays at the gate (status info_requested) until a reviewer records a final decision; the request can repeat",
    ledgerActions: ["review.info_requested"],
  },
  {
    id: "coverage_override",
    name: "Decision on a claim without confirmed coverage",
    trigger: "A reviewer records a final decision on a claim whose coverage verification did not confirm in force for the date of loss",
    host: "human_review",
    destination:
      "The decision is recorded beside the verification finding (an approval or adjustment also requires a reason code and notes); the run continues at the written decision notice",
    ledgerActions: ["review.coverage_override", "review.decided"],
  },
  {
    id: "denial",
    name: "Denial",
    trigger: "The reviewer denies the claim, citing the policy provision relied on",
    host: "decision_notice",
    destination: "The written denial is sent, the payment step is skipped, and the run continues at settlement of the system of record",
    ledgerActions: ["review.decided"],
  },
  {
    id: "denial_without_provision",
    name: "Denial without a cited provision",
    trigger: "A denial reaches the decision notice with no policy provision on the decision",
    host: "decision_notice",
    destination: "The notice is not sent; the step fails and the run halts until the decision carries a provision",
    ledgerActions: ["control.violation"],
  },
  {
    id: "undelivered_letter",
    name: "Letter that cannot be delivered",
    trigger: "A letter is due and no claimant email is on file, or the email provider rejects the message (shown on the acknowledgment; the same holds for decision and status letters)",
    host: "acknowledge",
    destination: "With no email, a dated claim-file notation is filed and a person must mail or phone the claimant; on a provider error the step fails and the next advance attempts it again",
    ledgerActions: ["claim_file.notation", "email.failed"],
  },
  {
    id: "payment_blocked",
    name: "Payment blocked",
    trigger: "The payment step is reached with no approval decision on file, or the approved amount fails the disbursement checks",
    host: "payment",
    destination: "No money moves; the step is skipped or fails and the reason is recorded against the pay-after-decision control",
    ledgerActions: ["payment.blocked"],
  },
  {
    id: "payout_reversal",
    name: "Payout failed, returned or canceled",
    trigger: "The payment provider reports the payout as failed, returned or canceled, including after the claim has closed",
    host: "payment",
    destination: "The payment step fails; settlement and attestation are reopened; the payout is re-issued as a new attempt on the next advance; an attestation made before the reversal is marked invalid",
    ledgerActions: ["payment.status_changed", "step.reopened", "payment.reissued", "compliance.attestation_invalidated"],
  },
  {
    id: "status_letter",
    name: "Status letter and missed deadlines",
    trigger: "The daily sweep finds a decision or status-letter clock due within three days, or already past due",
    host: "decision_notice",
    destination: "One status letter with reasons is sent for the claim and any breached clock is recorded; the claim stays where it is in the run",
    ledgerActions: ["compliance.sla_sweep"],
  },
  {
    id: "step_failure",
    name: "Step failure",
    trigger: "A step's handler throws or returns a failure",
    host: "any",
    destination:
      "The run stops at that step with the error on the claim file; the next advance attempts the step again. An advance that executes more than twice as many steps as the run has is halted as a possible loop",
    ledgerActions: ["step.failed", "run.halted"],
  },
];
