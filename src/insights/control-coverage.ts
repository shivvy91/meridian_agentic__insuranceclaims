/**
 * Control coverage — which charter controls an evaluator actually replays against a claim, and which rules the
 * review gate enforces without a control declaring them (WP6).
 *
 * The Process Charter lists controls; `checkConformance` (src/agents/assayer/conformance.ts) evaluates only some of
 * them. Documents generated from the charter must not overstate that, so every control is labelled:
 *
 *  - `replayed`      — conformance.ts references the control id and can raise a deviation against it;
 *  - `declared_only` — the charter states the control, and no evaluator checks a claim against it. Every control added
 *                      by an amendment is declared-only until someone writes an evaluator.
 *
 * Nothing here is imported by conformance.ts, and conformance.ts is not edited: the lists below are pinned to the
 * source by scan tests (tests/insights/dossier.test.ts for the replayed list and the threshold-control ids,
 * tests/insights/fineness.test.ts for the gate rules), so they fail when the code they describe moves.
 *
 * Pure: no clock, no I/O.
 */
import { CONTROL_IDS } from "@/agents/assayer/charter";
import type { ControlEnforcement, RoutingThresholdKey } from "@/core/types";

/** Control ids referenced by src/agents/assayer/conformance.ts (9 of the 15 baseline controls), in charter order. */
export const REPLAYED_CONTROL_IDS: readonly string[] = [
  CONTROL_IDS.ack15d,
  CONTROL_IDS.forms6d,
  CONTROL_IDS.policyInForce,
  CONTROL_IDS.fourEyesHighValue,
  CONTROL_IDS.denialProvision,
  CONTROL_IDS.decision21d,
  CONTROL_IDS.status45d,
  CONTROL_IDS.payAfterDecision,
  CONTROL_IDS.fileReconstructable,
];

const REPLAYED: ReadonlySet<string> = new Set(REPLAYED_CONTROL_IDS);

export function controlEnforcement(controlId: string): ControlEnforcement {
  return REPLAYED.has(controlId) ? "replayed" : "declared_only";
}

/** The words printed for an enforcement value (UI, Markdown, BPMN annotations). */
export const ENFORCEMENT_LABEL: Readonly<Record<ControlEnforcement, string>> = {
  replayed: "replayed",
  declared_only: "declared-only",
};

/**
 * The control `applyCharterChange` writes on the grade step when a governed threshold is accepted
 * (THRESHOLD_CONTROLS in charter.ts, which is not exported; pinned by test).
 */
export const THRESHOLD_CONTROL_IDS: Readonly<Record<RoutingThresholdKey, string>> = {
  "routing.autoApproveLimitCents": "CTRL-THRESHOLD-AUTO-APPROVE-LIMIT",
  "routing.minGradeScore": "CTRL-THRESHOLD-MIN-GRADE",
  "routing.maxFraudScore": "CTRL-THRESHOLD-MAX-FRAUD-SCORE",
};

const THRESHOLD_CONTROLS: ReadonlySet<string> = new Set(Object.values(THRESHOLD_CONTROL_IDS));

export function isThresholdControl(controlId: string): boolean {
  return THRESHOLD_CONTROLS.has(controlId);
}

/**
 * A qualifier for controls whose label alone would mislead. A governed-threshold control has no conformance
 * evaluator, yet the number it states is applied to every claim by routing and by the review gate.
 */
export function enforcementNote(controlId: string): string | undefined {
  return isThresholdControl(controlId) ? "the threshold it states is applied by routing; no conformance evaluator replays it" : undefined;
}

/* ───────────────────────────── Rules the review gate enforces ───────────────────────────── */

export interface GateRule {
  id: string;
  /** What the gate refuses straight-through processing for. */
  rule: string;
  /** Charter controls that state this rule. Empty: the gate enforces it and the charter does not say so. */
  declaredBy: readonly string[];
  /** A fragment of the blocker text in `straightThroughBlockers` (src/core/hitl.ts); the scan test looks for it. */
  marker: string;
}

/**
 * Every condition under which `straightThroughBlockers` (src/core/hitl.ts) sends a claim to a person, one entry per
 * blocker in source order. The four payee checks were added to the gate as code and no charter control declares them.
 * The Fineness Check reports them; clearing that warning takes an amendment that declares the rule AND an edit here
 * naming the declaring control (the check does not guess from wording).
 */
export const GATE_RULES: readonly GateRule[] = [
  {
    id: "gate.always_human",
    rule: "Operator routing mode always_human: every claim waits for a person",
    declaredBy: [CONTROL_IDS.riskRouting],
    marker: "Routing policy requires human review of every claim",
  },
  {
    id: "gate.no_verification",
    rule: "No verification result on file",
    declaredBy: [CONTROL_IDS.riskRouting, CONTROL_IDS.policyInForce],
    marker: "No verification result on file",
  },
  {
    id: "gate.recommendation",
    rule: "Verification recommends something other than approve",
    declaredBy: [CONTROL_IDS.riskRouting],
    marker: "not approve",
  },
  {
    id: "gate.coverage_in_force",
    rule: "Coverage is not confirmed in force for the date of loss",
    declaredBy: [CONTROL_IDS.policyInForce],
    marker: "Coverage is not confirmed in force for the date of loss",
  },
  {
    id: "gate.payout_limit",
    rule: "Recommended payout exceeds the straight-through limit",
    declaredBy: [CONTROL_IDS.riskRouting, CONTROL_IDS.fourEyesHighValue],
    marker: "exceeds the straight-through limit of",
  },
  {
    id: "gate.fraud_score",
    rule: "Fraud score exceeds the straight-through maximum",
    declaredBy: [CONTROL_IDS.riskRouting],
    marker: "exceeds the straight-through maximum of",
  },
  {
    id: "gate.missing_information",
    rule: "Intake recorded missing information",
    declaredBy: [CONTROL_IDS.riskRouting],
    marker: "Missing information:",
  },
  {
    id: "gate.payee_third_party",
    rule: "Claimant is a third party, not the named insured",
    declaredBy: [],
    marker: "Claimant is a third party, not the named insured",
  },
  {
    id: "gate.payee_named_insured",
    rule: "The named-insured document check failed",
    declaredBy: [],
    marker: "Named-insured check failed:",
  },
  {
    id: "gate.payee_no_holder_email",
    rule: "No policyholder email on file to verify the claimant's email against",
    declaredBy: [],
    marker: "No policyholder email on file to verify the claimant's email against",
  },
  {
    id: "gate.payee_email_mismatch",
    rule: "Claimant email differs from the policyholder email on file",
    declaredBy: [],
    marker: "Claimant email differs from the policyholder email on file",
  },
];
