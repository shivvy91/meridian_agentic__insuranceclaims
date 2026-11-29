# Agent card — Assayer agent

| | |
|---|---|
| **Id** | `assayer-agent` (kind `governance`) |
| **Owned steps** | `grade` (lane *Governance*, target 2 min). It also issues the **final** grade inside `compliance_close`, called by the compliance agent. The roster lists both steps. |
| **Charter controls** | `CTRL-RISK-ROUTING` (straight-through only under the routing conditions; otherwise a human decides) |
| **Code** | [`src/agents/assayer/`](../../src/agents/assayer) |
| **Decision record** | [ADR 0005](../adr/0005-governed-process-charter-and-calibration-log.md) |

## Purpose

The governance agent. It owns four things:

- the **governed Process Charter**;
- **conformance replay** of every claim's execution trace against the charter;
- **six-dimension grading**, of the run and of each agent;
- **routing**, straight-through or human review, before the decision.

It also runs the **Calibration Log**, which turns human corrections into proposed charter changes for a governance reviewer.
The name: an *assayer* tests a sample and certifies its quality — here, each claim run is tested against the governed Process
Charter. This is an independent implementation with its own design and vocabulary.

## Inputs

- The whole `ctx.claim`: [`ClaimRecord`](../../src/core/types.ts), including `run.trace`, `run.steps`, `intake`, `verification`,
  `compliance.clocks`, `communications`, `decision`, `payment`, `review`.
- `ctx.charter`: the active [`ProcessCharter`](../../src/core/types.ts), loaded by the orchestrator with `getActiveCharter`.
- `ctx.config.routing`: `mode`, `autoApproveLimitCents`, `minGradeScore`, `maxFraudScore`. These are combined with the governed charter
  thresholds by `effectiveRouting`, which keeps the stricter value of each.
- For the Calibration Log: the reviewer's `HumanReviewInput & { decidedAt }`, from `applyHumanReview`.

## Outputs

- [`GradeReport`](../../src/core/types.ts), pushed onto `ctx.claim.grades`. Fields: `id` (`GRD-<claim>-PRE|FIN-<n>`), `stage`,
  `charterVersion`, `overallScore`, `letter`, `dimensions[]` (`GradeDimension`), `deviations[]` (`ConformanceDeviation`), `agentScores[]`,
  `routing` {decision, reasons[]}, `recommendations[]`, `narrative`, `mode`.
- [`CalibrationEntry`](../../src/core/types.ts) in the `calibrations` collection, and [`CharterAmendment`](../../src/core/types.ts)
  in `amendments`.
- New `ProcessCharter` versions in `charters` (`active` and `version:<semver>`) when an amendment is accepted.
- For the UI: `CharterOverlay` and `aggregateConformance` rows ([`overlay.ts`](../../src/agents/assayer/overlay.ts)).

## Grading in one table

| Dimension | Weight | Main signals (rules) |
|---|---|---|
| Conformance | 0.25 | Path deviations from trace replay (missing, out-of-order, unexpected, rework), failed attempts |
| Decision quality | 0.20 | Recommendation consistent with coverage facts and indicators; payout reconciles; risk penalties; human correction (final stage) |
| Timeliness | 0.15 | MDL-902 clocks met, running or breached; step durations against `expectedDurationMins` |
| Data quality | 0.15 | FNOL completeness, extraction confidence, document checks |
| Compliance | 0.15 | Control violations, SLA breaches, acknowledgment on file, jurisdiction resolved; at final: the written decision, attestation and findings |
| Explainability | 0.10 | Rationale specificity, provisions cited, step summaries, reviewer notes |

`overallScore` is the weighted sum, rounded. Letters: A ≥ 90, B ≥ 80, C ≥ 70, D ≥ 60, otherwise F (`letterFor`).

Pre-decision routing (`routeForDecision`) sends the claim to `human_review` when any of these holds: routing mode is `always_human`;
the recommendation is not approve; coverage is not confirmed; the payout is above the limit; the fraud score is above the maximum;
there is any critical deviation; intake has gaps; or the score is below the minimum. Each reason is a specific string.

## LLM usage

| Task | Effort | System prompt | Output schema |
|---|---|---|---|
| `grade.pre_decision`, `grade.final` | `high` | `GRADING_SYSTEM_PROMPT` | `GradingNarrativeSchema` (narrative, recommendations[], decisionQualityDeduction, explainabilityDeduction, deductionRationale), both in [`src/agents/assayer/prompt.ts`](../../src/agents/assayer/prompt.ts) |

## Deterministic fallback

`simulatedNarrative` and `simulatedRecommendations` build the claim-file narrative and next steps from the rule grade, with zero
deductions.

## Guardrails and controls

- Every score and the routing decision come from rules (`computeRuleGrade`, a pure function with no side effects).
- The model may only **deduct** 0–15 points (`MAX_LLM_DEDUCTION`, `clampDeduction`), and only from `decision_quality` and
  `explainability`. A negative "deduction" is clamped to 0.
- Routing is recomputed after the deductions. The model can therefore push a claim *to* a person, and the narrative says so, but it
  can never pull one past a control.
- The model's narrative and recommendations are sanitized. If nothing usable comes back, the deterministic text is used.
- Governed thresholds only tighten routing (`effectiveRouting`). Accepting or rejecting an amendment requires a named human reviewer.
  Changes are validated (`parseCharterChange`, `applyCharterChange`) and serialized under `withGovernanceLock`.

## Failure modes and how they surface

| Situation | Surfaces as |
|---|---|
| LLM refusal, error or invalid output | `llm.generate` with `mode: "simulated"`; the rule grade stands |
| Conformance deviations | Listed on the `GradeReport`; critical ones force human review; shown on the claim's charter overlay and the `/charter` heatmap |
| Unsupported or invalid charter change on acceptance | `ValidationError` → HTTP 400; nothing is persisted |
| Amendment already resolved, or unknown | `ConflictError` 409 / `NotFoundError` 404 |
| Unexpected exception in `grade` | Step `failed`, claim `failed`; retry with `advance()` |

## Human oversight points

- **Routing**: the pre-decision grade decides whether a person sees the claim ([ADR 0006](../adr/0006-human-in-the-loop-gate.md)).
- **Calibration Log**: every final human decision is recorded against the agents' position. They agree when the direction matches
  and the payout is within 5%.
- **Charter governance**: amendments wait for a governance reviewer at `POST /api/charter/amendments/[id]` or on the `/charter` page. An accepted
  `add_control` change is declarative: no evaluator runs for it until someone writes one. An accepted `adjust_threshold` change takes
  effect in routing immediately.

## Metrics it influences

`avgGradeScore` (the headline grade per claim: latest final, else latest of any stage), the `straightThroughRate` (through routing),
the `humanAgreementRate` (through Calibration Log entries), and the conformance heatmap on `/charter`.

## Audit events

`llm.generate` (tasks `grade.pre_decision` / `grade.final`), `grading.completed` (category `grading`: score, letter, per-dimension
scores, deviation counts, routing, LLM deductions), `calibration.recorded`, `charter.amendment.created`, `charter.amendment.evidence_added`,
`charter.amendment.resolved`, `charter.version.bumped`.

## Code map

| File | Role |
|---|---|
| [`index.ts`](../../src/agents/assayer/index.ts) | `gradeStep`; re-exports the modules below |
| [`charter.ts`](../../src/agents/assayer/charter.ts) | `DEFAULT_PROCESS_CHARTER`, `CONTROL_IDS`, `EDGE_CONDITIONS`, `CANONICAL_STEP_ORDER`, `getActiveCharter`, `getCharterVersion`, `effectiveRouting`, `applyCharterChange`, `bumpMinor`, `resolveAmendment`, `withGovernanceLock` |
| [`conformance.ts`](../../src/agents/assayer/conformance.ts) | `checkConformance`, `clockOutstandingBreach`, `countBySeverity` |
| [`grading.ts`](../../src/agents/assayer/grading.ts) | `gradeClaim`, `computeRuleGrade`, `routeForDecision`, `DIMENSION_WEIGHTS`, `letterFor`, `clampDeduction` |
| [`calibration-log.ts`](../../src/agents/assayer/calibration-log.ts) | `recordHumanDecision`, `compareDecision`, `proposalBlueprint`, `PAYOUT_AGREEMENT_TOLERANCE` |
| [`overlay.ts`](../../src/agents/assayer/overlay.ts) | `buildCharterOverlay`, `aggregateConformance`, `claimDeviations` |
| [`prompt.ts`](../../src/agents/assayer/prompt.ts) | `GRADING_SYSTEM_PROMPT`, `GradingNarrativeSchema`, `MAX_LLM_DEDUCTION` |

## Tests

[`tests/agents/assayer.test.ts`](../../tests/agents/assayer.test.ts): charter shape and `STEP_ORDER` parity, conformance cases,
grading and routing per scenario, the deduction clamp and fallback narrative, the Calibration Log comparison and amendment merging,
and amendment resolution and version bumps. End to end: [`tests/e2e/scenarios.test.ts`](../../tests/e2e/scenarios.test.ts).
