# ADR 0014 — A seeded, synthetic Proving Cohort, played through the real pipeline and disclosed as authored

- **Status:** Accepted
- **Applies to:** Meridian v0.1.0 (proof of concept), Process Insights
- **Related:** [ADR 0001](0001-code-orchestrated-workflow.md) · [ADR 0007](0007-mock-by-default-integrations.md) · [ADR 0013](0013-insights-as-derived-read-models.md) · [docs/insights/proving-cohort.md](../insights/proving-cohort.md) · [EVALS.md](../EVALS.md)

## Context

The Process Insights views ([ADR 0013](0013-insights-as-derived-read-models.md)) measure history: paths, waits, rework, driver
counts, and the claims graded under two charter versions. The five demo scenarios are not enough history. Every table is one or two
claims per row, a comparison of two charter versions has nothing in one of the cohorts, and a proving run has almost nothing to
replay.

Simply running more claims is not enough either. A probe of 70 claims through the real pipeline, made while the feature was planned,
measured what an honest history gives for free:

- routing replay reproduces the stored routing exactly (70 of 70), so a proving run can be checked;
- most automated step durations are 0 ms on the injected clock (615 of 669), so processing time cannot be measured;
- there are no conformance deviations and no SLA breaches unless something late or reversed happens, so anything
  deviation-driven is empty;
- reviewer behaviour does not exist at all without a reviewer.

So a useful history has to script the people and the events, and that scripting has to be disclosed, or the views become
misleading.

## Decision

1. **A seeded generator plays a synthetic history through the real pipeline.** `seedCohort(deps, { seed = 7, waves = 2, sample? })`
   ([`src/insights/cohort/`](../../src/insights/cohort)) builds a deterministic plan from an in-repo mulberry32 PRNG, resets the
   store, and spawns a sibling service on the same database and ledger with a movable clock. It then plays the plan day by day
   through the ordinary facade: `submitClaim`, `recordHumanReview`, `applyPayoutUpdate` and `advance`, `slaSweep`, and on day 13
   one what-if proving run that `cohort-owner` files as an impact-study amendment and accepts, so the second wave is graded under
   the next charter version. Simulated LLM, mock integrations and the default routing are forced through the sibling's config, so a
   developer's environment cannot change the result. It runs from `npm run cohort` or `POST /api/demo/cohort` (admin).
2. **Only FNOL builders are used, and only from the development split.** Each wave submits the 29 development-split cases of the
   golden FNOL dataset, the earlier claim its duplicate case needs, and the five demo scenarios: 35 a wave, 70 for two waves. Only
   the cases' `build` functions are called. No label, expectation or threshold is read. `isCohortEligible` admits a case only when
   `split === "dev"` and it does not carry the `post-fix-blind` tag, and `tests/insights/cohort.test.ts` fails if any holdout or blind
   case reaches the plan (AGENTS invariant 10: evals are not tuning targets).
3. **Everything that would look like a finding is authored, listed and labelled.** The plan's effects are written into
   `CohortStatus.plantedEffects` and shown on every `/insights` page in a banner, in the terminal output and in the docs:
   - two scripted reviewers follow a fixed decision table (deny on a deny recommendation; on an investigate referral, approve the
     payable amount when the script clears it, after an information request in 60% of those scripts, and otherwise request
     information and leave the claim waiting for it, never denying for unmet duties: an insured is asked under the policy's
     duties condition (`DUTIES_AFTER_LOSS_REQUEST`), a third-party claimant gets a liability request
     (`THIRD_PARTY_INFO_REQUEST`); otherwise approve). The script never clears a third-party claimant's referral: verification
     records no first-party amount for a third party, and the gate refuses an approval of one;
   - review delays are drawn from the generator (0 to 4 days to a first action, 2 to 20 days from an information request to the
     follow-up);
   - 70% of water or fire approvals above $2,500 are adjusted down 15% with `BETTERMENT_REMOVED`, which is what creates the
     Calibration Log amendment;
   - 3 reviews are held past the decision due date, 3 straight-through payouts are returned the next day and re-issued, 4 claims
     are left waiting at the gate, and the referrals the script does not clear (19 for seed 7) wait for the information requested (none is
     denied for unmet duties: the scripted reviewers never deny a referral they do not clear; only the homeowners and renters sworn
     proof of loss has a fixed period, 60 days, which is longer than the cohort's simulated span, the Personal Auto Policy's duties
     condition sets none, and the insured's duties do not bind a third party). For seed 7 one of the held
     reviews, on a third-party claimant's referral (CLM-2026-000018), is a late information request rather than a late decision: its
     decision clock stays breached and the claim waits;
   - wave B repeats wave A's inputs.
4. **SLA breaches are planted by a scripted sweep outage, and the outage is disclosed.** The daily sweep would otherwise send the
   §7B "more time needed" notice before a held review's decision deadline, which extends the clock and prevents the breach the plan
   needs. So the sweep is skipped on the notice days of the late-arriving claims: days 25 to 29 and 39 to 43 of the full cohort, 10
   scripted outage days. The banner says so next to the late reviews; the `cohort.seeded` event counts them (`sweepsSkipped`).
5. **Counts, not percentages, under 30.** Every rate in every view is `{ hits, n }`; a percentage is added only from n = 30, driver
   rows with fewer than 5 claims a side are anecdotal, and a version comparison below 30 graded claims a side reads
   `insufficient_data`. The cohort's 35-claim waves are just above that floor.
6. **The marker is written before the first claim.** Right after the store is wiped, the seeder writes a provisional `cohort:current`
   marker in `meta` whose notes say seeding has not finished; the final write replaces it. If anything fails part-way, the synthetic
   claims on file are still labelled as (part of) a cohort, never left looking like real data, and the route's 500
   (`cohort_seeding_failed`) says what the store now holds. Seeding errors are listed in the marker's notes (at most 40, the rest
   counted) and the exact count goes to the `cohort.seeded` event.
7. **Guards before the wipe.** The seeder refuses (409, nothing changed) unless every integration is mock, refuses an in-memory store,
   refuses when the sibling cannot be forced offline, and refuses a second seeding of the same store while one is running.

## Consequences

**Positive**

- Every insights view has enough history to show its mechanism. From `npm run cohort` on 2026-12-01 (seed 7): 70 claims, 49
  scripted reviews (28 decisions and 21 information requests), 41 daily sweeps and 3 payout reversals, seeded in 49.7 seconds;
  3,263 ledger events, hash chain intact; 1,292 Trace Register events and 7 path variants; at the gate 19 of 70 straight-through,
  12 approved, 5 adjusted and 11 denied by a reviewer, 23 still waiting (4 never reviewed, 19 waiting for requested information),
  21 with an information request first; gate dwell median 2.0 days, p90 21.0 days over 28 decided waits; 3 SLA breaches (one of
  them, CLM-2026-000018, an open decision clock past its due date rather than a late decision) and 3 rework claims, exactly the
  planted ones; two charter versions with 35 graded claims each.
- It runs real code. The cohort exercises the same orchestrator, gate, Calibration Log, sweep, payout webhook path and governance
  as a live claim, so a defect in those paths shows up in the cohort. In the same run a what-if proving run (`PRV-003`) replayed
  70 of 70 claims with no baseline mismatch: the stored routing reproduced for every claim.
- Reproducible for a seed: the plan, claim ids, statuses, routing decisions, variants, Calibration Log counts, proving-run flips and
  the redline. Event ids, ledger hashes and absolute dates are not, and determinism tests do not claim them.

**Negative**

- **The cohort can never prove anything about real claims.** Reviewer decisions, delays, late reviews and payout reversals are
  authored, so the dwell distribution, the driver rows and the override counts describe the script. It cannot show that the agents
  adjudicate well, that reviewers would behave this way, or that a threshold is right.
- **Prediction against observation agrees by construction.** Wave B repeats wave A's inputs, so a Version Cohorts match between a
  proving run's prediction and the observed change is expected, and the view says so.
- Five synthetic policies are shared by every claimant, so cross-claim indicators can fire between unrelated cohort claims. The
  seed-7 run counts 2, both from the dataset's intentional duplicate case; the count is reported, not hidden.
- Seeding wipes the store, and a full cohort takes about a minute because every ledger append rewrites the audit file. The route may
  exceed a serverless time limit (`maxDuration = 300`). The full run is exercised by `npm run cohort` and by one end-to-end test
  (`tests/e2e/cohort-letters.test.ts`, which pins its counts and letters); the unit tests seed a sample.
- Like the demo, the cohort writes events dated after the wall clock, so every function that evaluates open clocks takes `asOf`.
- Importing the golden dataset from `src` puts it in the server bundle.

## Alternatives considered

| Option | Why not |
|---|---|
| Show the views on the five demo claims only | Single-case rows; every comparison is empty and nothing reaches n = 30 |
| Generate events directly into the ledger, without running the pipeline | Faster, but it would prove nothing about the pipeline and could produce histories the orchestrator cannot produce |
| Use the whole golden dataset, holdout included | Turns evaluation cases into inputs of a feature people look at, which is how a dataset becomes a tuning target |
| Random reviewers with no planted effects | Honest history has no breaches and no rework, so the dwell, rework and driver views would be empty, and random behaviour cannot be reproduced for a demo |
| Hide the scripting and present the views as observations | Misleading. The banner and the planted-effects list are acceptance criteria, not decoration |
| A larger cohort | Seeding cost grows roughly with the square of the event count ([ADR 0013](0013-insights-as-derived-read-models.md)) |

## Code references

- [`src/insights/cohort/index.ts`](../../src/insights/cohort/index.ts): `seedCohort`, `resolveCohortOptions`, `readCohortStatus`, `cohortErrors`, `COHORT_MARKER_ID`, `SEEDING_UNFINISHED_NOTE`, `MAX_ERRORS_LISTED`
- [`src/insights/cohort/plan.ts`](../../src/insights/cohort/plan.ts): `planCohort`, `OUTAGE_OFFSETS`, `LATE_ARRIVAL_OFFSETS`, `COHORT_GENERATOR`; [`cases.ts`](../../src/insights/cohort/cases.ts): `cohortBuilders`, `isCohortEligible`, `BLIND_TAG`; [`prng.ts`](../../src/insights/cohort/prng.ts); [`reviewers.ts`](../../src/insights/cohort/reviewers.ts)
- [`src/insights/format.ts`](../../src/insights/format.ts): `isSyntheticClaim`, `COHORT_SCENARIO_PREFIX`, `formatShare`, `MIN_RATE_N`
- [`src/app/api/demo/cohort/route.ts`](../../src/app/api/demo/cohort/route.ts), [`src/app/api/insights/cohort/route.ts`](../../src/app/api/insights/cohort/route.ts), [`scripts/cohort.ts`](../../scripts/cohort.ts), [`src/components/insights/frame.tsx`](../../src/components/insights/frame.tsx) (`SyntheticBanner`)
- Tests: [`tests/insights/cohort.test.ts`](../../tests/insights/cohort.test.ts) (plan determinism, the dev-split guard, planted effects), `tests/insights/cohort.routes.test.ts`, `tests/insights/review-correctness.cohort.test.ts` (the error cap)
