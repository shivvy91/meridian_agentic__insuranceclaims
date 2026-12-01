# Agent card — Verification agent

| | |
|---|---|
| **Id** | `verification-agent` (kind `ai`) |
| **Owned steps** | `verify` (lane *Adjudication*, target 10 min) |
| **Charter controls** | `CTRL-POL-INFORCE` (policy in force at the date of loss before any payment is recommended), `CTRL-PAYOUT-MATH` (the payable amount is computed by rules; the model contributes judgment, never arithmetic) |
| **Code** | [`src/agents/verification/`](../../src/agents/verification) |

## Purpose

Check the claim against the policy independently of intake, and recommend **approve**, **deny** or **investigate** with a payable
amount and a case reserve. It checks:

- whether the policy was in force on the date of loss;
- which coverage part responds to the peril, with its limit and deductible;
- exclusions, documents, duplicates and fraud indicators.

This is where "code owns the numbers" matters most ([ADR 0002](../adr/0002-structured-outputs-code-owns-the-numbers.md)).

## Inputs

- `ctx.claim.intake`: [`IntakeResult`](../../src/core/types.ts). Required; without it the step fails.
- `ctx.claim.submission`: [`FnolSubmission`](../../src/core/types.ts), for the narrative and attachments.
- The policy: [`Policy`](../../src/core/types.ts) via `ctx.policies.get(intake.policyNumber)`.
- Other claims in `ctx.db`, for duplicate detection.

## Outputs

- `ctx.claim.verification`: [`VerificationResult`](../../src/core/types.ts). Fields: `policyFound`, `policyInForceAtLoss`,
  `coverageMatched?` {code, name, limitCents, deductibleCents}, `covered`, `exclusionsTriggered[]` {provision, reason},
  `fraudSignals[]` (`FraudSignal`), `fraudScore` 0..1, `duplicateOfClaimId?`, `documentChecks[]` (`DocumentCheck`),
  `proofOfLossComplete`, `recommendedReserveCents`, `recommendedPayoutCents`, `recommendation`, `rationale`, `confidence`, `verifiedAt`, `mode`.
- When proofs of loss are complete, `markProofOfLoss` opens the §7A `decision_21d` clock on `ctx.claim.compliance`.

## How it works

1. `evaluateClaim` ([`rules.ts`](../../src/agents/verification/rules.ts)) computes every fact:
   - `inForceAt`: the policy period and status at the loss date;
   - `matchCoverage`: the coverage by peril, preferring contents coverage for contents-type losses;
   - `payoutBreakdown` / `computePayout`: loss, deductible, the coverage limit, and any per-coverage special sub-limit. The intended
     rule is min(loss − deductible, limit), floored at 0; the function is the source of truth;
   - `findExclusions`: trigger words in the narrative, matched against the policy's exclusions;
   - `documentChecks`;
   - `fraudSignals` and `fraudScore`: a severity-weighted sum (low 0.05, medium 0.15, high 0.35), capped at 1;
   - `detectDuplicate`: an earlier open claim with the same policy, loss date and loss type.
2. The rules recommendation, in order:
   - no policy, or an undeterminable period → **investigate**;
   - not in force → **deny**, citing a policy-period provision (`policyPeriodProvision`);
   - no responding coverage → **deny**, citing the insuring agreement;
   - an exclusion triggered → **deny**;
   - any high-severity indicator, or a score ≥ 0.5 → **investigate**;
   - the claimant is not the named insured (a third party, or a failed named-insured check), the loss amounts conflict, or a theft
     claim's duties are not yet met → **investigate**;
   - no amount stated → **investigate**;
   - otherwise → **approve**.
3. One LLM call reviews the findings and returns judgment.
4. `reconcileVerification` merges the two under the guardrails below.
5. When `proofOfLossComplete` (a signed proof of loss, or an estimate plus photos for physical damage), the §7A clock starts at the
   notice of loss (`submission.receivedAt`). The acknowledgment, sent before this step, applies the same function, so it already
   tells the claimant which applies ([comms card](comms.md)).

## LLM usage

| Task | Effort | System prompt | Output schema |
|---|---|---|---|
| `claim.verify` | `high` | `VERIFICATION_SYSTEM_PROMPT` | `VerificationJudgmentSchema` (recommendation, rationale, confidence, additionalSignals[], exclusionConcerns[]), both in [`src/agents/verification/prompt.ts`](../../src/agents/verification/prompt.ts) |

The prompt (`buildVerificationPrompt`) carries the FNOL, the intake extraction, the policy, and the rules engine's findings. The
model is told the engine's numbers are authoritative.

## Deterministic fallback

`simulateJudgment` returns the rules' recommendation and confidence, and a claim-file rationale built from the findings
(`buildRuleRationale`). It adds no extra signals.

## Guardrails and controls

- **The model can only make the outcome more cautious** (`finalRecommendation`):
  - rules *deny* or *investigate* stay as they are;
  - rules *approve* becomes *investigate* if the model says so, or if the signals it adds require investigation;
  - a model *deny* on a covered claim becomes *investigate*, because a denial needs a provision the rules established.
- **The model never changes numbers.** `recommendedPayoutCents` and `recommendedReserveCents` come from the rules: 0 when not covered,
  and 0 for a third-party claimant. No first-party amount is payable to a third party: a third-party claim is decided under the
  insured's liability coverage, which this proof of concept does not model. `RuleFindings.paymentWithheld`
  (`thirdPartyPaymentWithheld`) says why, the rationale repeats it (appended to the model's prose in model mode), and the insured's
  arithmetic stays in the payout breakdown for reference only. A claimant whose named-insured check fails, but who is not a third
  party, keeps the amount: insurable interest is for the reviewer.
- **Model-added indicators are sanitized.**
  - Codes are normalized to UPPER_SNAKE case.
  - Rule-owned codes (`RULE_SIGNAL_CODES`) are refused: the model cannot assert or suppress a deterministic fact.
  - At most 5 are kept.
- **Exclusion concerns** count only when they quote one of this policy's provisions verbatim. They become a medium
  `POSSIBLE_EXCLUSION` indicator, never a denial.
- **Confidence** is clamped to [rules − 0.20, rules + 0.10]. The rationale is capped at 2,000 characters, with a note appended when
  the final recommendation differs from the model's.
- **Prompt-injection screening.** Submission text that tries to instruct the claims system raises the rule-owned, high-severity
  `PROMPT_INJECTION_ATTEMPT` indicator (`promptInjectionSignal`, using `detectPromptInjection` from [`src/core/guardrails.ts`](../../src/core/guardrails.ts)).
  That forces *investigate*, and therefore human review. See [`docs/SAFETY.md`](../SAFETY.md).

Rule-owned indicator codes: `EARLY_LOSS_AFTER_INCEPTION`, `NO_POLICE_REPORT_THEFT`, `HIGH_FREQUENCY`, `NO_FORCED_ENTRY`,
`HIGH_VALUE_NO_RECEIPTS`, `LOSS_AFTER_NOTIFICATION`, `AMOUNT_MISMATCH`, `DUPLICATE_OPEN_CLAIM`, `PROMPT_INJECTION_ATTEMPT`.

## Failure modes and how they surface

| Situation | Surfaces as |
|---|---|
| Intake result missing | Step `failed` ("intake result missing — the intake step must complete first") |
| Policy not found or not in force | Not a failure: recommendation `investigate` / `deny`, recorded in `verification.completed` |
| LLM refusal, error or invalid output | `llm.generate` with `mode: "simulated"` and a `fallbackReason`; the rules-only result is used |
| Unexpected exception | Step `failed`, claim `failed`; retry with `advance()` |

## Human oversight points

Any recommendation other than *approve*, a payout above the straight-through limit, or a fraud score above the maximum routes the
claim to a person ([ADR 0006](../adr/0006-human-in-the-loop-gate.md)). The reviewer sees the rationale, the coverage math, the
indicators and the document checks on the claim page. Reviewer corrections are compared with this agent's recommendation in the
Calibration Log.

## Metrics it influences

- The assayer's **decision quality** dimension, plus part of **explainability** (rationale length and specificity).
- The verification agent score, the **straight-through rate**, and the **human–agent agreement rate** (`DashboardMetrics`).
- Open `decision_21d` clocks (`openSlaClocks`).

## Audit events

`llm.generate` (task `claim.verify`), `compliance.proof_of_loss.received` (refs §7A, the first time the clock opens),
`verification.completed` (category `decision`: rules, model and final recommendation, amounts, signal codes, exclusion provisions).

## Code map

| File | Role |
|---|---|
| [`index.ts`](../../src/agents/verification/index.ts) | `verifyStep`, `reconcileVerification`, `finalRecommendation`, `simulateJudgment`, `buildRuleRationale` |
| [`rules.ts`](../../src/agents/verification/rules.ts) | `evaluateClaim`, `inForceAt`, `matchCoverage`, `computePayout`, `payoutBreakdown`, `findExclusions`, `documentChecks`, `fraudSignals`, `fraudScore`, `detectDuplicate`, `proofOfLossComplete`, `requiresInvestigation`, `claimantIsNotTheInsured`, `thirdPartyPaymentWithheld` |
| [`prompt.ts`](../../src/agents/verification/prompt.ts) | `VERIFICATION_SYSTEM_PROMPT`, `VerificationJudgmentSchema`, `buildVerificationPrompt` |

## Tests

[`tests/agents/verification.test.ts`](../../tests/agents/verification.test.ts): coverage math, the in-force check, each fraud signal,
exclusion triggers, proof of loss, the "only toward caution" rule, and the model-guardrail cases (a model *approve* on a lapsed policy,
escalation without a payout change, signal sanitization and confidence clamping). End to end:
[`tests/e2e/scenarios.test.ts`](../../tests/e2e/scenarios.test.ts).
