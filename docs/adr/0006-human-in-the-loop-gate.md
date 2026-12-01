# ADR 0006 — A human-in-the-loop gate with defense-in-depth straight-through blockers

- **Status:** Accepted
- **Applies to:** Meridian v0.1.0 (proof of concept)
- **Related:** [ADR 0002](0002-structured-outputs-code-owns-the-numbers.md) · [ADR 0005](0005-governed-process-charter-and-calibration-log.md) · [API: POST /api/claims/[id]/review](../API.md#post-apiclaimsidreview)

## Context

Straight-through processing of small, clean claims is where automation pays for itself. Paying a high-value, suspicious or incomplete
claim without a person is where it does harm. The Process Charter names this boundary as control `CTRL-FOUR-EYES-HIGH-VALUE`: payouts
above the straight-through limit need a human adjuster's decision. That decision has to be robust to a bug in grading, a
misconfiguration, or an over-confident model.

## Decision

`human_review` is a real step on the charter, owned by `"human"`, and implemented in [`src/core/hitl.ts`](../../src/core/hitl.ts).

**1. Routing comes from the assayer, and the gate checks it again.** `humanReviewStep` reads the latest pre-decision grade
(`latestPreDecisionGrade`). If that grade said `straight_through`, `routeClaim` re-checks the hard conditions itself with
`straightThroughBlockers(claim, config.routing)`. Any one of these sends the claim to a person:

- routing mode is `always_human`;
- no verification result is on file;
- the recommendation is not `approve`;
- coverage is not confirmed in force at the date of loss;
- the recommended payout is above `autoApproveLimitCents` (default 500,000, i.e. $5,000);
- the fraud score is above `maxFraudScore` (default 0.25);
- intake listed missing information;
- the payee is unverified: the claimant is a third party, the named-insured document check failed, no policyholder email is on
  file to check the claimant's email against, or the claimant's email differs from it.

A blocker turns into a `Review gate override: …` reason. With no blockers, the gate auto-decides:

- `decision = approved` at the rules' payout, `decidedBy = { type: "system", id: "straight-through-policy" }`;
- `review.straightThrough` records the reasons;
- the ledger gets `review.straight_through` (category `decision`, ref §7A).

Otherwise the step returns `waiting` with the specific reasons, and the claim becomes `awaiting_human`.

**2. People decide through one validated function.** `applyHumanReview` (behind `MeridianService.recordHumanReview` and
`POST /api/claims/[id]/review`) does the following:

- validates the input with Zod, twice: in the route ([`src/app/api/_lib/schemas.ts`](../../src/app/api/_lib/schemas.ts)) and in the service;
- requires a non-empty reviewer;
- requires `denialProvision` for `deny` (MDL-902 §7A);
- requires `approvedPayoutCents` for `adjust`, and at least one item for `request_info`;
- rejects an amount above what the matched coverage allows (`assertWithinCoverage`), and any decision on a claim that is not
  `awaiting_human` or `info_requested` (`ConflictError`, HTTP 409);
- refuses `approve` and `adjust` on a third-party claim (`THIRD_PARTY_PAYMENT_REFUSAL`, a `ValidationError` on `decision`): a
  third-party claim is decided under the insured's liability coverage once liability is established, which this proof of concept
  does not model, so the reviewer denies citing the basis relied on, or requests information. Nothing is recorded, no letter goes
  out and no money moves on a refusal. The review form disables Approve and Adjust with the same message before submit
  ([`review-form.ts`](../../src/components/claim/review-form.ts); a test pins the two messages equal);
- runs under the per-claim lock, so only one of two concurrent final decisions wins.

Then:

- `request_info` sends the itemized §6D/§7B letter, sets `info_requested`, and keeps the gate waiting.
- `approve`, `adjust` and `deny` set `review.final` and `decision`, record the Calibration Log entry
  ([ADR 0005](0005-governed-process-charter-and-calibration-log.md)), audit `review.decided` with the agents' recommendation alongside,
  close the step on the reviewer's behalf (`Orchestrator.recordStepOutcome`), and resume the run.

**3. Later layers check again.** Each is independent of the gate:

| Layer | Where | Check |
|---|---|---|
| Grade routing | `routeForDecision` in [`grading.ts`](../../src/agents/assayer/grading.ts) | All the gate's conditions, plus `score ≥ minGradeScore` and no critical deviation. Thresholds come from `effectiveRouting`: the stricter of config and the governed charter. |
| Gate re-check | `straightThroughBlockers` in [`hitl.ts`](../../src/core/hitl.ts) | The conditions listed above, against `config.routing` |
| Denial notice | `decisionNoticeStep` in [`src/agents/comms/index.ts`](../../src/agents/comms/index.ts) | A denial with no provision → audit `control.violation` and a `failed` step (`CTRL-DENIAL-PROVISION`) |
| Payment | `paymentEligibility` in [`src/agents/payment/index.ts`](../../src/agents/payment/index.ts) | Pays only an `approved` decision with a positive whole-cent payout that the matched coverage allows; otherwise skip or fail |
| Conformance | `decisionControls` in [`conformance.ts`](../../src/agents/assayer/conformance.ts) | Critical deviation if a straight-through approval exceeds the limit with no human decision |
| Compliance | `evaluateCompliance` in [`src/agents/compliance/evaluate.ts`](../../src/agents/compliance/evaluate.ts) | `FOUR_EYES_VIOLATION` / `STRAIGHT_THROUGH_WITHIN_LIMIT` / `FOUR_EYES_HUMAN_APPROVAL` findings; a critical one fails the attestation |

## Consequences

**Positive**

- A grading bug that routes an above-limit claim straight through is caught by the gate. If the gate were bypassed, the critical conformance
  deviation and the compliance finding would still fail the claim's attestation. [`tests/core/hitl.test.ts`](../../tests/core/hitl.test.ts):
  "overrides a straight-through grade that breaks the four-eyes limit".
- Reviewers get specific reasons, such as `Payout $<amount> exceeds straight-through limit $5,000.00`, not just a score.
- Every human decision sits next to the agents' recommendation in the ledger. That makes the human–agent agreement metric possible.
- In one `npm run demo` run, 1 of 5 scenarios went straight through (the clean auto claim). The other four reached a person for the
  intended reasons.

**Negative**

- Reviewer identity is a free-text `reviewer` string. The review route is protected by one shared admin credential: a bearer token,
  or a signed, expiring session cookie, behind a same-origin check ([API.md § Authentication](../API.md#authentication)). That
  credential is not tied to a person, so the POC cannot tell who actually clicked.
- The gate re-checks `config.routing`, not the governed charter thresholds. It relies on the grade for the stricter values, and it does not
  re-check `minGradeScore` or critical deviations.
- There is no separation of duties between reviewers: one person can approve any amount. Real four-eyes control over large losses
  needs authority limits by role.
- The `request_info` → claimant-response loop is not modeled. A claim stays `info_requested` until a reviewer makes a final decision.

## Alternatives considered

| Option | Why not |
|---|---|
| Trust the grade's routing alone | A single point of failure for the most important control. |
| Human review for every claim | Supported (`MERIDIAN_ROUTING_MODE=always_human`), but it gives up straight-through processing entirely. |
| Let the model decide when a human is needed | The model is good at spotting risk, and it can push toward review through deductions and signals. It must not be able to pull a claim *away* from review. |

## Code references

- [`src/core/hitl.ts`](../../src/core/hitl.ts): `humanReviewStep`, `routeClaim`, `straightThroughBlockers`, `parseHumanReviewInput`, `applyHumanReview`, `STRAIGHT_THROUGH_ACTOR`
- [`src/agents/assayer/grading.ts`](../../src/agents/assayer/grading.ts): `routeForDecision`
- [`src/app/api/claims/[id]/review/route.ts`](../../src/app/api/claims/%5Bid%5D/review/route.ts), [`src/app/api/_lib/schemas.ts`](../../src/app/api/_lib/schemas.ts) `humanReviewSchema`
- Tests: [`tests/core/hitl.test.ts`](../../tests/core/hitl.test.ts), [`tests/e2e/scenarios.test.ts`](../../tests/e2e/scenarios.test.ts)
