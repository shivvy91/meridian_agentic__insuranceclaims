# ADR 0005 — A governed Process Charter, conformance replay, six-dimension grading, and the Calibration Log

- **Status:** Accepted
- **Applies to:** Meridian v0.1.0 (proof of concept)
- **Related:** [ADR 0001](0001-code-orchestrated-workflow.md) · [ADR 0002](0002-structured-outputs-code-owns-the-numbers.md) · [ADR 0006](0006-human-in-the-loop-gate.md) · [Assayer agent card](../agents/assayer.md)

## Context

Running agents is not the same as governing them. A claims leader needs to know:

- what the process is *supposed* to be;
- whether each run followed it;
- how good the work was, measured the same way every time;
- where people keep correcting the agents, and what should change because of it.

Process-intelligence tools govern work against a documented process model; Meridian applies a related idea to AI-agent runs with
its own design and names (Process Charter, Assayer, Calibration Log, charter amendments). It is an independent implementation with
no shared code, APIs or branding.

## Decision

The **assayer agent** owns four artifacts, all in [`src/agents/assayer/`](../../src/agents/assayer):

1. **The governed Process Charter** ([`charter.ts`](../../src/agents/assayer/charter.ts)).
   - `DEFAULT_PROCESS_CHARTER` is version `1.0.0`. It has 10 nodes, one per `StepId`, each with an owner agent, a lane, a target cycle time
     (`expectedDurationMins`) and a list of controls. In total there are 15 controls (`CONTROL_IDS`), several of them tied to MDL-902
     sections. The edges carry conditions such as `decision = approved` and `decision = denied`.
   - The active charter is stored in the `charters` collection under id `active`. Every published version is also kept as `version:<semver>`
     (`getCharterVersion`), so an older grade can be reconstructed.
   - Each claim stamps `run.charterVersion` when it is created.
2. **Conformance replay** ([`conformance.ts`](../../src/agents/assayer/conformance.ts)). `checkConformance(claim, charter, asOf, upTo)`
   replays `run.trace` token by token against the charter's node order. It reports:
   - `missing_step`, `out_of_order`, `unexpected_step` and `rework` (completing `payment` twice is critical: a possible double payout);
   - a skipped `payment` branch on an approved, payable decision;
   - control violations evaluated from the claim file (payment without, before, or different from the decision; a denial without a
     provision or a letter that does not quote it; a straight-through approval above the limit; an approval without verification or
     outside the policy period; a missing acknowledgment; completed steps with no timestamps);
   - SLA breaches read from the MDL-902 clocks.
3. **Six-dimension grading** ([`grading.ts`](../../src/agents/assayer/grading.ts)). `gradeClaim(ctx, stage)` runs at `pre_decision`
   (the `grade` step, checking up to `grade`) and at `final` (called by the compliance agent, checking up to `compliance_close`).
   - Weights (`DIMENSION_WEIGHTS`): conformance 0.25, decision quality 0.20, timeliness 0.15, data quality 0.15, compliance 0.15,
     explainability 0.10.
   - Letters (`letterFor`): A ≥ 90, B ≥ 80, C ≥ 70, D ≥ 60, otherwise F.
   - The pre-decision report also carries the **routing** decision (`routeForDecision`). The claim goes straight through only when:
     verification recommends approve with coverage confirmed, the payout is within the auto-approve limit, the fraud score is at or
     below the maximum, the score is at least the minimum, there is no critical deviation, and intake reported no gaps.
   - The model's only role is set out in [ADR 0002](0002-structured-outputs-code-owns-the-numbers.md): it writes the narrative and may
     deduct points.
4. **The Calibration Log** ([`calibration-log.ts`](../../src/agents/assayer/calibration-log.ts)).
   - Every final human decision is compared with the agents' position (`compareDecision`). They agree when the direction matches and
     the payout is within 5% (`PAYOUT_AGREEMENT_TOLERANCE`).
   - The comparison is stored as a `CalibrationEntry`.
   - On disagreement, the reviewer's `reasonCode` (or a derived code such as `PAYOUT_ADJUSTED`) selects a **proposal blueprint**. That
     creates a `CharterAmendment` with id `AMD-<CODE>-<nnn>`, or adds this claim as evidence to the proposal already open for the code.
   - A person accepts or rejects proposals (`resolveAmendment`, `POST /api/charter/amendments/[id]`). Acceptance applies the change, bumps the
     **minor** version, appends to the changelog, and audits `charter.amendment.resolved` and `charter.version.bumped`.

**Governed thresholds can only tighten routing.** `ProcessCharter` has no thresholds field, so an accepted `adjust_threshold` change is
stored as an extension property `thresholds` on the persisted charter. `effectiveRouting(config.routing, charter)` then applies whichever is
**stricter**, the operator configuration or the charter. Governance can therefore lower the auto-approve ceiling or the fraud-score
maximum, but never loosen them past what the operator configured.

**A threshold amendment is re-checked at acceptance, not only when it was proposed.** Two amendments on the same threshold can both
be valid tightenings when they are filed (for example $5,000 → $2,500 and $5,000 → $1,000). Once the stricter one is accepted, accepting
the other would loosen the routing in force back to $2,500, and its changelog entry would name the wrong previous value. So
`resolveAmendment` calls `assertThresholdStillTightens` for every `adjust_threshold` change, inside the governance lock, against the
charter as it stands at that moment. If the charter already governs that threshold at a value **equal to or stricter than** the
amendment's `to`, the acceptance is refused with a `ConflictError` (**409**, "… is stale …"). No version is published, no
`charter.amendment.resolved` or `charter.version.bumped` event is appended, and the amendment stays `proposed` so that a person can
reject it (and file a new one if a change is still wanted). One event can precede the refusal: when a proving run for the amendment
was recorded at the active charter version, the runtime appends its `charter.amendment.proving_cited` citation before the acceptance
is attempted. A threshold the charter does not govern yet is not re-checked
here, because filing already compared it with the routing in force and routing takes the stricter of configuration and charter anyway.
Regression test: [`tests/insights/stale-threshold-amendment.test.ts`](../../tests/insights/stale-threshold-amendment.test.ts).

A per-database governance lock (`withGovernanceLock`) serializes proposal merges and resolutions.

## Consequences

**Positive**

- Each claim file carries two grade reports with findings per dimension and deviations, pinned to a charter version.
  The `/charter` page aggregates conformance across claims (`aggregateConformance`) for a heatmap.
- Corrections turn into evidence. In `npm run demo`, the water-damage reviewer cut the agent-recommended payout by more than
  the 5% tolerance (betterment removed), producing `AMD-BETTERMENT_REMOVED-001`, an `add_control` on `verify`.
  The lapsed-policy denial agreed with the agents. The theft denial followed an agent recommendation of *investigate*, which
  counts as an **escalation confirmed** (agreement), not an override — so it produces no proposal. Human–agent agreement is
  2 of 3 final decisions (67%). An earlier version scored investigate → deny as a disagreement and proposed lowering the
  fraud ceiling; the correctness review showed that change would not have altered that claim's routing, so threshold
  proposals are now only raised from claims that were (or would have been) straight-through.
- Proposals are merged by reason code, so repeated corrections pile up behind one change instead of flooding the queue.

**Negative**

- **An accepted `add_control` change is declarative.** The new control (for example `CTRL-BETTERMENT-CHECK`) appears on the charter, in the
  UI and in the compliance dimension's control count. No evaluator exists for it until someone writes the check in code. Only
  `adjust_threshold` changes change runtime behavior.
- Blueprints are a fixed table keyed by reason code (`BLUEPRINTS`). An unknown code gets a generic "codify reviewer correction" control.
  The assayer does not invent new rules.
- Grades are heuristic. The penalty weights (`SEVERITY_PENALTY`, `CONTROL_PENALTY`, `SLA_PENALTY`, `RISK_PENALTY`) are design choices,
  not calibrated against an outcomes dataset.
- The human gate re-checks the operator's configured routing, not the stricter governed one ([ADR 0006](0006-human-in-the-loop-gate.md)).
  This is safe because the grade has already applied the stricter values, but it means the governed thresholds are enforced in one
  place only.

## Alternatives considered

| Option | Why not |
|---|---|
| Process mining after the fact on event logs, with no declared charter | Shows what happened, not what should have happened. It cannot be used to route before a decision. |
| Use the charter as the executable workflow definition (BPMN-like) | Couples governance to execution. A charter edit could change behavior with no code review. See [ADR 0001](0001-code-orchestrated-workflow.md). |
| Let accepted proposals rewrite rules automatically | Unsafe in a regulated process. A person accepts each change, and only threshold tightening takes effect without a code change. |
| A single pass/fail conformance check | Too blunt to route on, or to compare agents and runs over time. |

## Code references

- [`src/agents/assayer/charter.ts`](../../src/agents/assayer/charter.ts): `DEFAULT_PROCESS_CHARTER`, `CONTROL_IDS`, `getActiveCharter`, `getCharterVersion`, `effectiveRouting`, `applyCharterChange`, `assertThresholdStillTightens`, `resolveAmendment`, `withGovernanceLock`
- [`src/agents/assayer/conformance.ts`](../../src/agents/assayer/conformance.ts): `checkConformance`
- [`src/agents/assayer/grading.ts`](../../src/agents/assayer/grading.ts): `DIMENSION_WEIGHTS`, `letterFor`, `routeForDecision`, `computeRuleGrade`, `gradeClaim`
- [`src/agents/assayer/calibration-log.ts`](../../src/agents/assayer/calibration-log.ts): `compareDecision`, `proposalBlueprint`, `recordHumanDecision`
- [`src/agents/assayer/overlay.ts`](../../src/agents/assayer/overlay.ts): `buildCharterOverlay`, `aggregateConformance`
- Tests: [`tests/agents/assayer.test.ts`](../../tests/agents/assayer.test.ts), [`tests/e2e/scenarios.test.ts`](../../tests/e2e/scenarios.test.ts), [`tests/insights/stale-threshold-amendment.test.ts`](../../tests/insights/stale-threshold-amendment.test.ts)
