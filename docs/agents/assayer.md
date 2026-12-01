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
| Decision quality | 0.20 | Recommendation consistent with coverage facts and indicators; payout reconciles (`contractPayout`: $0 for a third-party claimant, so a first-party amount on a third party's claim is a `payout_math` issue); risk penalties; human correction (final stage) |
| Timeliness | 0.15 | MDL-902 clocks met, running or breached. A §7B-extended decision clock follows the status-letter cadence while the extension holds; once a status letter is missed (extension lapsed) it is graded from its 21-day date: −40 overdue, −25 decided late. Step durations against `expectedDurationMins` |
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
| `charter.draft_from_source` (Sourcebook; no claim, run on request) | `medium` | `DRAFT_SYSTEM_PROMPT` | `DRAFT_OUTPUT_SCHEMA`: `{ findings: { kind, step, statement, quote, controlKind }[] }`, every field required, `"none"` for not applicable; both in [`src/insights/sourcebook/prompt.ts`](../../src/insights/sourcebook/prompt.ts) |

The drafting task runs as `assayer-agent` because the Assayer owns the charter, but it lives in
[`src/insights/sourcebook/`](../../src/insights/sourcebook), not in the claim pipeline. It reads one pasted document (fenced with
`wrapUntrusted`, title included), the charter's step ids and labels and the existing controls, and drafts findings: a control, an
exception path or an open question, each with a step, a one-sentence statement and the sentence of the document it rests on. It may
not supply a regulatory reference, propose a threshold, payout, limit, score or grade, or file anything; the output schema has no
field for any of it. Its output is verified in code before anyone sees it, and a finding can become only a **proposed, declared**
`add_control` amendment that a person files and a person accepts ([ADR 0015](../adr/0015-sourcebook-grounded-drafting.md),
[AI_GOVERNANCE.md §3.1](../AI_GOVERNANCE.md#31-the-sourcebook-drafting-task)).

## Deterministic fallback

`simulatedNarrative` and `simulatedRecommendations` build the claim-file narrative and next steps from the rule grade, with zero
deductions.

`charter.draft_from_source` falls back to a rule-based extractor (`extractFindings`,
[`src/insights/sourcebook/extract.ts`](../../src/insights/sourcebook/extract.ts)): it splits the document into sentences with offsets,
keeps those that read like an obligation, a conditional or an open question, maps each to a step with a lexicon built from the
charter plus a fixed synonym table, and returns them unparaphrased in the same schema. It is recall-limited, and every run made this
way is labelled `simulated (rule-based extractor)` with a note. A client that throws or answers nothing also ends in the extractor
(`fallbackReason: "client_error"`).

## Guardrails and controls

- Every score and the routing decision come from rules (`computeRuleGrade`, a pure function with no side effects).
- The model may only **deduct** 0–15 points (`MAX_LLM_DEDUCTION`, `clampDeduction`), and only from `decision_quality` and
  `explainability`. A negative "deduction" is clamped to 0.
- Routing is recomputed after the deductions. The model can therefore push a claim *to* a person, and the narrative says so, but it
  can never pull one past a control.
- The model's narrative and recommendations are sanitized. If nothing usable comes back, the deterministic text is used.
- Governed thresholds only tighten routing (`effectiveRouting`). Accepting or rejecting an amendment requires a named human reviewer.
  Changes are validated (`parseCharterChange`, `applyCharterChange`) and serialized under `withGovernanceLock`.
- A threshold amendment is re-checked when it is accepted (`assertThresholdStillTightens`). If an amendment accepted in the meantime
  already governs the same threshold at an equal or stricter value, accepting this one would loosen routing or change nothing, so
  it is refused with `ConflictError` (409) and stays `proposed` for a person to reject. Impact-study amendments are also checked when
  they are filed: a value that does not tighten the routing in force is refused (400) and records no run.
- Sourcebook findings are verified in code, identically for the model and the extractor
  ([`src/insights/sourcebook/verify.ts`](../../src/insights/sourcebook/verify.ts)): the quotation must occur in the stored document;
  the statement must pass `screenModelText` and stay within 300 characters; every number in it must be in the quotation; it may name a
  law or provision only if the quotation does; a control must name a real step; duplicates collapse; at most 25 are kept.
  `regulatoryRef` is never taken from the model, only derived from a registry section the quotation cites. Filing re-checks the
  document hash, the offsets and the statement, and the change it files is always `add_control`.

## Failure modes and how they surface

| Situation | Surfaces as |
|---|---|
| LLM refusal, error or invalid output | `llm.generate` with `mode: "simulated"`; the rule grade stands |
| Conformance deviations | Listed on the `GradeReport`; critical ones force human review; shown on the claim's charter overlay and the `/charter` heatmap |
| Unsupported or invalid charter change on acceptance | `ValidationError` → HTTP 400; nothing is persisted |
| Amendment already resolved, or unknown | `ConflictError` 409 / `NotFoundError` 404 |
| Stale threshold amendment on acceptance | `ConflictError` 409 ("… is stale: … would not tighten routing"); no version is published and the amendment stays `proposed` |
| Drafting model refusal, error or invalid output | `llm.generate` with `mode: "simulated"` and the fallback reason; the run is drafted by the extractor and says so |
| A drafted finding fails a check | Not kept; counted under its reason in `DraftingRun.rejected` and in `sourcebook.draft.completed` |
| A source document no longer matches its hash | `ConflictError` 409 on drafting and on filing; nothing is written |
| Unexpected exception in `grade` | Step `failed`, claim `failed`; retry with `advance()` |

## Human oversight points

- **Routing**: the pre-decision grade decides whether a person sees the claim ([ADR 0006](../adr/0006-human-in-the-loop-gate.md)).
- **Calibration Log**: every final human decision is recorded against the agents' position. They agree when the direction matches
  and the payout is within 5%.
- **Charter governance**: amendments wait for a governance reviewer at `POST /api/charter/amendments/[id]` or on the `/charter` page. An accepted
  `add_control` change is declarative: no evaluator runs for it until someone writes one. An accepted `adjust_threshold` change takes
  effect in routing immediately.
- **Evidence before the decision**: a reviewer can replay a proposed threshold change against the stored claims
  (`POST /api/charter/amendments/[id]/proving-run`, a Proving Run). The `/charter` page shows each proposal's latest run and the
  Fineness Check of the charter as it would read after the change. An acceptance cites the run in the ledger.
- **Two other origins, both filed by a person**: an impact study filed from a what-if proving run (`AMD-WIF.<SEGMENT>-<nnn>`), and a
  verified Sourcebook finding (`AMD-SRC.<STEP>-<nnn>`). Neither is accepted by the code that files it.

## Metrics it influences

`avgGradeScore` (the headline grade per claim: latest final, else latest of any stage), the `straightThroughRate` (through routing; a share of decided claims),
the `humanAgreementRate` (through Calibration Log entries), and the conformance heatmap on `/charter`.

## Audit events

`llm.generate` (tasks `grade.pre_decision` / `grade.final`), `grading.completed` (category `grading`: score, letter, per-dimension
scores, deviation counts, routing, LLM deductions), `calibration.recorded`, `charter.amendment.created`, `charter.amendment.evidence_added`,
`charter.amendment.resolved`, `charter.version.bumped`.

Around the charter, Process Insights adds (detail keys in [DATA_MODEL.md § 5](../DATA_MODEL.md#5-audit-event-schema-and-hash-chain)):

- `charter.proving_run.completed`: a proving run was recorded (counts and ids only);
- `charter.amendment.proving_cited`: an acceptance cites the proving run on file for the amendment, once per reviewer and run;
- `charter.amendment.created` with `origin: "impact_study"` (threshold key, from, to, proving run) or `origin: "sourcebook"`
  (source id and hash, drafting run, finding, control id and kind);
- `llm.generate` with task `charter.draft_from_source` (actor `assayer-agent`, no claim);
- `sourcebook.source.added` and `sourcebook.draft.completed` (counts by status, kind and rejection reason; the injection flag);
- `charter.dossier.published`: a person adopted the generated documents of a charter version (hashes and byte counts).

A stale acceptance (409) writes no `charter.amendment.resolved` and no `charter.version.bumped`.

## Code map

| File | Role |
|---|---|
| [`index.ts`](../../src/agents/assayer/index.ts) | `gradeStep`; re-exports the modules below |
| [`charter.ts`](../../src/agents/assayer/charter.ts) | `DEFAULT_PROCESS_CHARTER`, `CONTROL_IDS`, `EDGE_CONDITIONS`, `CANONICAL_STEP_ORDER`, `THRESHOLD_KEYS`, `getActiveCharter`, `getCharterVersion`, `effectiveRouting`, `applyCharterChange`, `bumpMinor`, `assertThresholdStillTightens`, `resolveAmendment`, `withGovernanceLock` |
| [`conformance.ts`](../../src/agents/assayer/conformance.ts) | `checkConformance`, `clockOutstandingBreach(clocks, clock, asOf)`, `decidedAfterLapsedExtension`, `extensionLapseNote`, `countBySeverity` |
| [`grading.ts`](../../src/agents/assayer/grading.ts) | `gradeClaim`, `computeRuleGrade`, `routeForDecision`, `contractPayout`, `DIMENSION_WEIGHTS`, `letterFor`, `clampDeduction` |
| [`calibration-log.ts`](../../src/agents/assayer/calibration-log.ts) | `recordHumanDecision`, `compareDecision`, `proposalBlueprint`, `PAYOUT_AGREEMENT_TOLERANCE` |
| [`overlay.ts`](../../src/agents/assayer/overlay.ts) | `buildCharterOverlay`, `aggregateConformance`, `claimDeviations` |
| [`prompt.ts`](../../src/agents/assayer/prompt.ts) | `GRADING_SYSTEM_PROMPT`, `GradingNarrativeSchema`, `MAX_LLM_DEDUCTION` |

Outside `src/agents/assayer/`, and never imported by it:

| File | Role |
|---|---|
| [`src/insights/proving-run.ts`](../../src/insights/proving-run.ts), [`proving-actions.ts`](../../src/insights/proving-actions.ts) | `computeProvingRun` (pure replay), `assertTightening`; `runProvingRun`, `proposeThresholdAmendment`, `citeProvingRun` (called by the runtime before an acceptance) |
| [`src/insights/sourcebook/`](../../src/insights/sourcebook) | `DRAFT_TASK`, `DRAFT_SYSTEM_PROMPT`, `DRAFT_OUTPUT_SCHEMA`, `buildDraftPrompt` (`prompt.ts`); `extractFindings` (`extract.ts`); `verifyDraft` (`verify.ts`); `addSource`, `draftFromSource`, `fileFinding` (`index.ts`) |

## Tests

[`tests/agents/assayer.test.ts`](../../tests/agents/assayer.test.ts): charter shape and `STEP_ORDER` parity, conformance cases,
grading and routing per scenario, the deduction clamp and fallback narrative, the Calibration Log comparison and amendment merging,
and amendment resolution and version bumps. End to end: [`tests/e2e/scenarios.test.ts`](../../tests/e2e/scenarios.test.ts).
The stale-amendment refusal: [`tests/insights/stale-threshold-amendment.test.ts`](../../tests/insights/stale-threshold-amendment.test.ts).
Proving runs and the Sourcebook: `tests/insights/proving*.test.ts`, `tests/insights/sourcebook.*.test.ts`,
[`tests/redteam/sourcebook-injection.test.ts`](../../tests/redteam/sourcebook-injection.test.ts) and
[`tests/redteam/insights-sourcebook-hardening.test.ts`](../../tests/redteam/insights-sourcebook-hardening.test.ts).
