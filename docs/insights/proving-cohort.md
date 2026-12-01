# Proving Cohort — the seeded synthetic history

Five demo claims cannot fill a variant table, a dwell distribution or a version comparison: every row would be one
case. The Proving Cohort is the data those views run on: about 70 synthetic first notices of loss played through the
**real** pipeline on a simulated clock, with scripted reviewers and a short list of planted effects. It exists to show
that the measurements work. It is not evidence of anything about claims, adjusters or the agents, and every insight
page says so in a banner.

| | |
|---|---|
| **Code** | [`src/insights/cohort/index.ts`](../../src/insights/cohort/index.ts) (`seedCohort`, `readCohortStatus`), [`plan.ts`](../../src/insights/cohort/plan.ts) (`planCohort`), [`cases.ts`](../../src/insights/cohort/cases.ts) (inputs), [`reviewers.ts`](../../src/insights/cohort/reviewers.ts) (decision table), [`prng.ts`](../../src/insights/cohort/prng.ts) |
| **Frame** | [`src/components/insights/frame.tsx`](../../src/components/insights/frame.tsx) (`InsightsNav`, `SyntheticBanner`, `ShareText`, `CohortLoader`), [`InsightStyles.tsx`](../../src/components/insights/InsightStyles.tsx) |
| **Routes** | [`src/app/api/demo/cohort/route.ts`](../../src/app/api/demo/cohort/route.ts), [`src/app/api/insights/cohort/route.ts`](../../src/app/api/insights/cohort/route.ts) |
| **Scripts** | [`scripts/cohort.ts`](../../scripts/cohort.ts) (`npm run cohort`), [`scripts/demo-sections/cohort.ts`](../../scripts/demo-sections/cohort.ts) |
| **Facade** | `MeridianService.seedCohort(opts?)`, `MeridianService.cohortStatus()` |
| **Types** | `CohortOptions`, `CohortStatus`, `CohortResult` in [`src/core/types.ts`](../../src/core/types.ts) |
| **Tests** | [`tests/insights/cohort.test.ts`](../../tests/insights/cohort.test.ts), [`tests/insights/cohort.routes.test.ts`](../../tests/insights/cohort.routes.test.ts) |

## What it shows

- **A banner on every `/insights` page** while the cohort is in the store: "Synthetic cohort", the seed, the number of
  synthetic claims, the simulated day range, the charter versions claims were graded under, the operator routing that was
  forced while seeding (where the Process Charter in force sets a stricter threshold, the charter's applies), the number
  of duplicate / split-claim indicators, and two collapsible lists: *Planted effects* and *Notes and
  limits*. With no cohort the banner renders nothing. In a mixed store it also says how many claims are not part of
  the cohort.
- **`npm run cohort [-- --seed=7 --waves=2 --sample=N --no-sections]`** resets the data directory, seeds the cohort,
  prints the summary below and then every process-insight section that is present. Exit code 1 on a refused or failed
  seeding, any seeding error, a failing section, or a ledger that does not verify.
- **The demo section** prints the same summary read-only (it never seeds; seeding resets the store). Without a cohort
  it says so and explains that shares print as "k of n".
- **`CohortLoader`** is a ready-made button for a page that wants to offer loading from the browser. Its copy says
  that loading resets the store, takes about a minute, may exceed a serverless time limit, and is refused unless every
  integration is mock.
- Each cohort claim carries `submission.scenario` starting with `cohort:` (for example `cohort:A:clean-auto`), which
  is what `isSyntheticClaim` tests.

How a rate is printed everywhere in the insights: `ShareText` and `formatShare` print "4 of 12", and add a
percentage only from 30 cases ("4 of 35 (11%)").

## How it is computed

Two parts: a pure plan, and a seeder that plays the plan through the pipeline.

### Inputs

FNOL **builders only**: the five demo scenarios and the 29 development-split cases of the FNOL golden set, plus the
earlier claim that the dataset's duplicate case needs. That is 35 submissions per wave and 70 for the default two
waves. Only each case's `build` function is called. No label, expected routing or threshold is read, nothing in the
dataset or the engines is changed, and holdout cases (including the ones tagged `post-fix-blind`) are filtered out in
`cohortGoldenCases` and by a test that fails if one appears in a plan. Evals stay evaluation data, not tuning targets.

### The plan (`planCohort(seed, waves, sample?)`)

A pure function of its arguments. It reads no clock and no store, and it contains day numbers and scripts, never
dates or ids. Everything random comes from one mulberry32 generator seeded once.

1. **Arrival order and days.** The builders are shuffled per wave. Wave A arrives on days 0 to 11 and wave B on days
   14 to 25, about three claims a day. A duplicate case always arrives on the same day as its original, right after it.
2. **Keeping unrelated claims apart.** All claimants share five synthetic policies, and verification compares each
   claim with earlier claims on the same policy and loss day. The planner therefore nudges an arrival day forward
   (wrapping inside the wave) until no two unrelated builders share a policy and a declared loss day. The policy is
   the declared number when it is in the policy book, otherwise the policyholder matched by the claimant's email. A
   FNOL with no declared loss date cannot be planned exactly: the planner reserves the arrival day and the day before
   (where "this morning" or "last night" would put the loss) and avoids those when it can. Whatever still collides is
   counted after seeding, not hidden (see `crossClaimSignals`).
3. **Reviewer scripts.** One script per claim: which of the two scripted reviewers, the delay to the first action
   (0 to 4 days), whether to ask for information first, how long the answer takes (2 to 20 days), and so on. Which
   values are used depends on what the pipeline recommends for that claim.
4. **Planted-effect slots.** The plan cannot know which claims will go straight through, so planted effects are
   addressed by slot ("the 2nd straight-through payout of wave A") and resolved while seeding.
5. **The amendment.** Day 13, between the waves (two-wave cohorts only).

### The seeder (`seedCohort(deps, opts)`)

1. **Guard.** Refused with a conflict (HTTP 409) while any of the four integrations of the calling runtime is live, when
   the store is in-memory, or while another seeding is running on the same store. Options are validated first. In all of
   these cases nothing has been changed.
2. **Isolation.** A sibling service is spawned on the same store and ledger with the simulated LLM, mock integrations
   and the documented default routing forced through its configuration, and it is checked to be offline before
   anything is wiped. A developer's environment cannot change the result. The store is then reset.
   **Provisional marker.** Right after the reset, before the first synthetic claim is written, a provisional
   `cohort:current` marker is stored (seed, waves, day 0, the forced routing) with one note:
   `error: seeding started and did not finish; the store holds part of a cohort. Seed again or reset the store.` The
   final marker replaces it when seeding finishes. If seeding throws part-way, the claims already written still read
   as a (partial) synthetic cohort, never as real data: every insight page keeps its banner and lists the note under
   *Notes and limits*, `npm run cohort` exits 1, and `POST /api/demo/cohort` answers 500 `cohort_seeding_failed`
   saying how many claims the store holds and that its marker says seeding did not finish.
3. **Clock.** Day 0 is 12:00 UTC on the day the sample policy book was built (recovered from the book itself). Each
   FNOL is built relative to its own arrival day so loss dates stay inside the policy periods. The clock does not move
   within a day.
4. **Each day, in this order:** that day's arrivals are submitted; scheduled reviews and payout reversals are applied;
   on day 13 the amendment step runs; the daily SLA sweep runs. The last day is day 50 (day 36 for one wave).
5. **Marker and audit.** One `cohort.seeded` event (counts, ids and versions only, including the exact number of
   seeding errors) and a `meta` document `cohort:current` holding the `CohortStatus`. `reset()` removes the marker
   with everything else. **Error notes are capped.** The marker's reader treats a marker outside its limits (more than
   100 notes, a note over 2,000 characters) as absent, so a run with many seeding errors would otherwise read back as
   "no cohort" over a store full of cohort claims. The seeder therefore lists the first 40 errors as notes, counts the
   rest in one closing note (`error: N more seeding errors are not listed (M in all); the cohort.seeded ledger event
   records the count.`), cuts every line to 2,000 characters, and, if the status still does not fit, stores a minimal
   marker (seed, waves, claim count, dates, routing) with one error note saying that planted effects and notes were
   left out.

### Scripted reviewers

Two reviewers, `cohort-reviewer-1` and `cohort-reviewer-2`, apply this table through the normal review API. Every
review they write starts its notes with "Scripted cohort review".

| Verification recommends | The script does |
|---|---|
| deny | Deny, citing the exclusion on file, else the policy-period provision, else the insuring agreement |
| investigate | The script clears the referral in half of the scripts, and only when a payable amount and no high-severity indicator are on file and the claimant is not a third party: it approves the payable amount at once, or (60% of scripts) after an information request and a 2 to 20 day wait. Otherwise it requests information and takes no further action: the claim waits, `info_requested`, while the daily sweep sends its §7B status letters. An insured is asked under the policy's duties condition (reason code `DUTIES_AFTER_LOSS_REQUEST`) for the items intake listed as missing, else documents that support the amount, with a signed, sworn proof of loss only when none is on file. A third-party claimant is asked for a written statement of how the accident (or damage) happened and who was involved, plus intake's gaps or the damage documents not on file (`THIRD_PARTY_INFO_REQUEST`), never a proof of loss. The script never clears a third-party claimant's referral: verification records no first-party amount for a third party, and the gate refuses approve and adjust on one. It never denies a referral it does not clear, so nothing is denied for unmet duties (only the homeowners and renters sworn proof of loss has a fixed period, and its 60 days are longer than the cohort) |
| no verification result | Treated as a referral the script cannot clear: an information request, then the claim waits |
| approve | Approve the recommended amount, except water or fire approvals above $2,500: 70% of scripts reduce them by 15% with reason code `BETTERMENT_REMOVED` |

A $0.00 approval is written only for a covered loss within the deductible; otherwise the script denies in writing.

### Planted effects

These are authored. They are listed in `CohortStatus.plantedEffects` with the claim ids they landed on, shown in the
banner, and printed by the scripts.

| Effect | Full cohort | Why it is there |
|---|---|---|
| Reviews held past the decision due date | 3 | SLA-breach deviations. See the outage note below. A held review decides at once where the table has a decision; a referral the script does not clear gets its information request late instead (seed 7: CLM-2026-000018, a third-party claimant, gets its information request after the due date; its decision clock stays breached and the claim waits, `info_requested`, with no decision on file) |
| Straight-through payouts returned the day after payment and re-issued | 3 | Rework paths, through the real payout-update and re-issue path |
| Claims left waiting at the human gate | 4 | Work in progress |
| Referrals waiting for requested information | 19 (seed 7: 15 homeowners or renters insureds, 6 of them asked for a sworn proof of loss; 2 Personal Auto Policy insureds; 2 third-party claimants) | Uncleared referrals pend instead of being denied before the duty could lapse. The banner lists them, breaks them down from the claim files (only the sworn proof of loss on the homeowners and renters forms has a 60-day period; the Personal Auto Policy's duties condition sets none, and the insured's duties do not bind a third party), and says how old the oldest request was on the last simulated day (45 days for seed 7) |
| Betterment reductions | as scripted | Reviewer corrections, which create the Calibration Log amendment (an added control) |
| Threshold amendment on day 13 | 1 | `cohort-owner` runs a what-if proving run on `routing.autoApproveLimitCents` at $2,500, files it as an impact-study amendment and accepts it, so wave B is graded under charter 1.1.0 and there are two version cohorts |

**The scripted sweep outage.** The daily sweep sends a "more time needed" notice three days before a decision is
due, and a timely notice extends the decision clock, so a late decision alone never breaches it. To let three clocks
actually run out, the cohort skips the sweep on days 25 to 29 and 39 to 43: the three notice days of every claim
that arrived on days 6 to 8 of its wave. Only claims at the gate with an open decision clock whose notice days all
fall in the outage can be held. Claims left open are chosen among those that arrived outside that window and whose
decision clock counts calendar days, so their notice always goes out on a day the sweep runs. If any other claim
still ends with a breached clock, a note says so.

**If the amendment step cannot run** (for example the proving-run package is not available), the seeder records
`amendment step skipped: <reason>` in `CohortStatus.notes`, both waves are graded under one charter version, and the
cohort is still usable.

A sampled cohort (`sample: N`) gets a proportional share of each quota and at least one of each effect. The status
always reports how many were applied out of how many were planned.

## Determinism

For the same seed, waves and sample, two runs in separate stores give the same plan, claim ids, statuses, routing
decisions, reviewer decisions and Calibration Log counts, and the ledger verifies. A test seeds a sample twice in one
process and compares them.

Runs on different calendar days share the plan, and every date in a claim is relative to day 0, so the outcomes are
expected to match. That is not tested and not claimed: two regulatory profiles count working days, so their clock
dates depend on the weekday of day 0, and a few narratives name a weekday. Which claims are held or left open does
not depend on the weekday (a test checks this for all seven).

Not reproducible, and not claimed: event ids (random), ledger hashes, and absolute dates (they follow the day the
policy book was built). Mock adapters also stamp a few of their own records with the wall clock (for example the
outbox's accepted time); ledger timestamps and claim timestamps come from the simulated clock, and a test checks that
every event lies between day 0 and the last day.

## What it cannot tell you

- **It proves mechanics, not findings.** Reviewer decisions, delays, late reviews, payout reversals and the sweep
  outage are authored. A dwell time, an agreement rate or an SLA-breach count read off the cohort describes the script.
- **Shared policies.** Five synthetic policies are shared by every claimant, so duplicate and split-claim indicators
  can fire between claims that have nothing to do with each other. The planner removes the collisions it can see;
  the rest are counted in `crossClaimSignals` and shown in the banner. In a one-wave run with seed 7 the only
  indicator left was the dataset's intentional duplicate case; other seeds and the second wave can leave more.
- **Wave B repeats wave A's inputs.** A before-and-after comparison of the two waves therefore agrees with the
  proving-run prediction by construction. The Version Cohorts view must be read with that in mind.
- **Golden cases are inputs only.** Labels and thresholds are untouched and holdout cases are excluded by test. Because
  each claim is built relative to its arrival day, a case can also behave differently from its eval run (for example
  an early-loss indicator depends on how long after policy inception the claim arrives). That is expected and has no
  bearing on eval scores.
- **Forward-dated history.** Like the existing demo, the cohort writes events dated after the wall clock. Insight
  computations must take their "as of" from `insightsAsOf(now, cohort)`.
- **Frozen clock within a day.** Automated steps complete inside one clock tick, so their processing time is not
  measured.
- **Cost.** Every ledger append rewrites the audit file, so cost grows roughly with the square of the number of
  events. One 35-claim wave measured about 15 seconds while this package was built, and a 70-claim cohort was measured
  at about a minute during design. The API route works locally but may exceed a serverless time limit; unit tests use
  `sample`. Larger cohorts are not supported and the ledger is deliberately not changed to make them cheaper.

## Tests

`tests/insights/cohort.test.ts`: the generator; the input guard (a hostile dataset with a relabelled holdout case and
a blind-tagged case is filtered); plan determinism, wave structure, collision-free scheduling over 60 seeds, slots,
outage windows and the amendment day; every row of the reviewers' table, checked against the real review validator,
including oversized and hostile claim text; that a referral the script does not clear is asked for information and never
denied for unmet duties, and that its proof-of-loss window equals the compliance check's; that claims verification did
not refer keep the outcomes they had before that change; holding a review past its clock; option validation; the four
live-integration refusals with the store left untouched; the marker (including malformed markers, which are treated
as absent); a sampled cohort seeded twice into separate stores; timestamps inside the simulated range; at least four
distinct completed-path shapes in the ledger, and the open information-request loops; the forced offline configuration
under a hostile parent configuration; the amendment step applied and skipped; the frame components; and the demo
section.

`tests/insights/cohort.routes.test.ts`: the admin guard, body validation (unknown keys are rejected), status mapping,
409 for each live integration through the real guard, one end-to-end seeding through the route, and the status route.

`tests/insights/review-correctness.cohort.test.ts`: a run with more than a hundred seeding errors still stores a
marker its reader accepts, with 40 errors listed, the rest counted, and the exact count on the `cohort.seeded` event.
`tests/insights/review-security.routes.test.ts`: a failure after the wipe leaves the synthetic claims under the
provisional marker, the route's 500 says so, and a finished run replaces the marker.

`tests/e2e/cohort-letters.test.ts` seeds the full 70-claim cohort once (about a minute) and pins its counts (49
scripted reviews: 28 decisions and 21 information requests; 47 closed and 23 open; 11 denials), that no third-party
claimant is approved, paid or sent an acceptance letter and that the held third-party review stays an open, breached
clock, that no request asks for a proof of loss already on file, that every acknowledgment reads the proof of loss as
verification does, that no letter puts the insured's proof of loss or duties to a third party, the 60-day date, and the
breakdown of the 19 waiting referrals. `npm run cohort` runs the same seeding and prints every section.

## API

Rows for the endpoint summary:

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | [`/api/demo/cohort`](#post-apidemocohort) | admin | Reset the store and seed the synthetic Proving Cohort (409 unless every integration is mock) |
| GET | [`/api/insights/cohort`](#get-apiinsightscohort) | open | The synthetic-cohort marker, and synthetic versus live claim counts |

### POST /api/demo/cohort

**Wipes all data**, then plays the seeded synthetic Proving Cohort through the real pipeline on a simulated clock. The
simulated LLM, mock integrations and the default routing are forced for the run whatever the environment says. A full
cohort takes about a minute locally and may exceed a serverless time limit (`maxDuration` is 300 seconds); from a
terminal `npm run cohort` does the same.

Body (all optional; unknown keys are rejected):

| Field | Type | Notes |
|---|---|---|
| `seed` | integer 0 to 4294967295 | Default 7 |
| `waves` | `1 \| 2` | Default 2. The day-13 threshold amendment needs two waves |
| `sample` | integer 1 to 35 | First N builders of the canonical list per wave (tests and quick runs) |

**201** `{ "message": "Loaded the Proving Cohort: 70 synthetic claims, …", "result": CohortResult }` where `CohortResult` is
`{ "status": CohortStatus, "claims", "reviews", "sweeps", "payoutReversals", "ledgerOk", "elapsedMs" }`
([types](../../src/core/types.ts)). Seeding problems, if any, are in `result.status.notes` with the prefix `error: `
(the first 40 listed, the rest counted in one note).
**400** invalid options · **409** an integration is live, the store is in-memory, or a seeding is already running
(nothing was changed) · **500** `cohort_seeding_failed` when seeding failed after the wipe: the body says how many
claims the store holds and whether its marker says seeding did not finish (`store: { claims, cohortMarker,
seedingUnfinished }`); seed again or reset

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"sample":12,"waves":1}' "$BASE/api/demo/cohort" | jq -r .message
```

### GET /api/insights/cohort

The cohort marker and how many claims in the store are synthetic. `cohort` is `{ "loaded": false }` when no cohort is
in the store.

**200** `{ "cohort": CohortStatus, "claims": { "total", "synthetic", "live" } }`

```bash
curl -s "$BASE/api/insights/cohort" | jq '{loaded: .cohort.loaded, seed: .cohort.seed, claims, planted: .cohort.plantedEffects}'
```

## Source confidence

- The cohort is an enabler for the analytic views and **not a vendor feature**: nothing in the research describes a
  seeded synthetic history, and no document should present it as mirroring one.
- The principle it serves, treating event data as a first-class asset for process analysis, is attributed to the
  process-mining literature with source confidence **primary_source**. The wording was read from search excerpts and
  has not been re-checked, so it is not quoted here.
