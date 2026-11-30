# Proving Run — replay of past claims against a proposed change

A Proving Run answers one question before anyone decides on a change to the Process Charter: **had this change been
in force, which past claims that today's rules send straight through would have waited for a person instead?**

It replays routing. It does not replay, estimate or predict what the reviewer would then have decided.

Two things can be replayed:

- a **proposed amendment** (from the Process Charter page), and
- an ad-hoc **what-if** on one of the three governed routing thresholds (from `/insights/proving`), which can then be
  filed as a proposed amendment of origin *impact study*.

Nothing here changes the charter. A filed what-if is a proposal; a named person still accepts or rejects it through
the existing amendment route, and only that publishes a charter version.

| | |
|---|---|
| **Code (pure)** | [`src/insights/proving-run.ts`](../../src/insights/proving-run.ts) (`computeProvingRun`, `assertTightening`, `parseWhatIfQuery`, `summarizeRun`, `latestRunForAmendment`, `THRESHOLD_META`) |
| **Code (actions)** | [`src/insights/proving-actions.ts`](../../src/insights/proving-actions.ts) (`runProvingRun`, `listProvingRuns`, `proposeThresholdAmendment`, `citeProvingRun`) |
| **Pages** | [`src/app/insights/proving/page.tsx`](../../src/app/insights/proving/page.tsx), [`ProvingRunPanel.tsx`](../../src/components/insights/ProvingRunPanel.tsx); on `/charter`: [`AmendmentList.tsx`](../../src/components/charter/AmendmentList.tsx), [`src/app/charter/page.tsx`](../../src/app/charter/page.tsx) |
| **Routes** | [`amendments/[id]/proving-run`](../../src/app/api/charter/amendments/%5Bid%5D/proving-run/route.ts), [`proving-runs`](../../src/app/api/charter/proving-runs/route.ts), [`impact-amendments`](../../src/app/api/charter/impact-amendments/route.ts) |
| **Demo** | [`scripts/demo-sections/proving.ts`](../../scripts/demo-sections/proving.ts) |
| **Types** | `ProvingScenario`, `ProvingFlip`, `ProvingRun`, `RoutingThresholdKey`, `RoutingPolicy`, `AmendmentSource`, `CharterAmendment.provingRunId` in [`src/core/types.ts`](../../src/core/types.ts) |
| **Tests** | [`proving-run.test.ts`](../../tests/insights/proving-run.test.ts), [`proving.routes.test.ts`](../../tests/insights/proving.routes.test.ts), [`proving.e2e.test.ts`](../../tests/insights/proving.e2e.test.ts), wiring in [`cite-wiring.test.ts`](../../tests/insights/cite-wiring.test.ts) |

## What it shows

**On the Process Charter page (`/charter`)**, every amendment card has a *Proving run* block:

- the latest run on file for that amendment, or the words **No proving run on file**;
- while the amendment is still proposed, a **Run proving run** button (it becomes *Run proving run again* once a run
  exists);
- a warning when the run was computed against an earlier charter version than the active one;
- for an open amendment, the Fineness Check of the charter as it would read if the amendment were accepted (structure
  and control checks only; see [below](#fineness-check-of-the-changed-charter)).

The origin badge has four values, one per member of `AmendmentSource`: *From human corrections*, *From conformance
pattern*, *From impact study*, *From Sourcebook*. An impact-study or Sourcebook amendment has no evidence claims by
design, and the card says what stands behind it instead. A Sourcebook amendment also shows its source document,
drafting run, finding and quotation.

**On `/insights/proving`:**

- the routing in force (operator configuration and effective value for each of the three thresholds);
- a what-if form: threshold and value, submitted as a plain `GET` (`?key=…&value=…`), so a preview is a link that can
  be shared and writes nothing;
- the live preview, with **Record this proving run** and **File as proposed amendment**;
- the history of recorded runs, newest first, each opening to the full run;
- the limits of the method, as text on the page.

**One run shows:**

| Field | Meaning |
|---|---|
| Would be routed to a person | flips, as "k of n" of the claims that are straight-through under the routing in force |
| Straight-through before / after | "k of n" of the replayed claims, under the routing in force and under the proposed value |
| Claims replayed | "k of n" of the claims in the store |
| Baseline mismatch | claims whose stored routing did not reproduce; excluded from every other count |
| Not replayable | claims with no pre-decision grade, graded under a charter version with no stored snapshot, or whose stored file the routing rules could not read |
| Synthetic | "k of n" of the replayed claims that come from the Proving Cohort |
| Evidence claims (amendment runs) | how many of the amendment's own evidence claims would have been routed differently, and how many already went to a person |
| Flip table | claim (link), charter version it was graded under, payout, fraud score, grade, and the reasons the routing rules add under the proposed value (first 50 by claim id; the count is always complete) |
| Notes | the caveats that apply to this particular run |

A run that could not measure the change shows **Not measurable** and the reason, and no numbers at all.

Every rate is printed as counts. A percentage is added only from 30 cases (`formatShare`).

## How it is computed

`computeProvingRun(input)` is pure: no clock, no I/O, and it does not modify the charter, the snapshots or any claim
it is given. The action passes the timestamp that is stamped on the in-memory charter copy.

### 1. The change

- **Amendment scenario:** the amendment's `change`, parsed with `parseCharterChange`.
- **What-if scenario:** `{ kind: "adjust_threshold", key, from: <value in force>, to }`.

Then:

| Change | Result |
|---|---|
| `add_control` | `measurable: false`, reason "… has no evaluator: cannot be measured by replay." A declared control changes the charter document, not the routing rules. The result is never "0 affected". |
| `adjust_threshold` that does not tighten the routing in force | `measurable: false`, reason containing "effective routing takes the stricter of operator config and charter". This covers a value equal to the one in force, a value looser than the operator configuration, and a value that would loosen an earlier governed threshold. When the operator configuration would hold the value below the one proposed, the reason names both. |
| `adjust_threshold` that tightens | replayed as below |
| unknown key, non-numeric or out-of-range value, unsupported change | `ValidationError` (HTTP 400); nothing is recorded |

"Tighter" means a lower payout limit, a lower fraud-score ceiling, or a higher minimum grade. The range rules are the
charter's own (`applyCharterChange`).

For a measurable change, `hypothetical = applyCharterChange(active, change)` is a copy held in memory. It is never
published.

### 2. Each claim

For every claim with a stored pre-decision grade:

1. **Reproduction check.** `routeForDecision` is run under `effectiveRouting(operator config, charter at the grade's
   charterVersion)` with the stored score and the stored deviations. The result must equal the stored routing: the
   same decision **and** the same list of reasons. If not, the claim is counted as `baselineMismatch` and excluded
   from before, after and flips.
   A straight-through grade names all three thresholds in its reasons, so for exactly the claims that could flip, the
   check also detects that the thresholds in force have changed since grading.
2. **Before** = straight-through under the *active* charter, with the review gate's own
   `straightThroughBlockers` empty. (A claim graded under an older version is measured against today's rules here,
   not against the rules of its day.) "Before" is therefore a replay, not a count of what happened. When a replayed
   claim went straight through under the looser charter version it was graded under but today's routing already
   sends it to a person (or, the other way round, waited then and would pass now), the run adds a note with both
   counts. On the Proving Cohort, after the day-13 amendment lowered the limit to $2,500, a what-if run reads:
   *"3 replayed claims went straight through under the charter version they were graded under, but the routing in
   force under charter v1.1.0 already sends them to a person: they count as routed to a person before and after. So
   "before" (16) is lower than the 19 that were straight-through when graded."* The cohort summary, Worked Paths and
   Version Cohorts count what happened, so they say 19.
3. **After** = the same under the hypothetical charter.
4. **Flip** = before straight-through and after human review. `addedReasons` are the reasons the routing rules give
   under the proposed value.

A claim whose stored file the routing rules cannot read at all (malformed data at rest) is counted as not replayable
and does not stop the run for the other claims.

The payee check uses the policy book: the policyholder email is looked up by the claim's policy number, and a claim
with no policy on file gets `{}`, so the email check fails closed exactly as it does at grading.

### 3. Recording

`runProvingRun(deps, scenario, requestedBy)`:

- loads the amendment for an amendment scenario (unknown: `NotFoundError`; already resolved: `ConflictError`);
- reads the active charter, the claims, the policy book and the snapshot of each charter version the claims were
  graded under;
- stores one `ProvingRun` in the `proving_runs` collection with id `PRV-<nnn>` (sequence `proving_run`);
- appends **one** audit event, `charter.proving_run.completed`, whose detail holds counts and ids only:
  `provingRunId`, `scenario`, `proposalId` (amendment runs), `changeKind`, `thresholdKey`, `from`, `to`,
  `charterVersion`, `measurable`, `notMeasurable` (a code: `no_evaluator` or `not_tightening`), `claims`, and, for a
  measurable run, `replayed`, `notReplayable`, `baselineMismatch`, `straightThroughBefore`, `straightThroughAfter`,
  `flipped`, `syntheticReplayed`, plus the three evidence counts. Reasons and notes stay in the stored run.

The event's actor is the requester (type `human`), its timestamp comes from the injected clock.

### 4. Filing a what-if as an amendment

`proposeThresholdAmendment(deps, { key, to, proposedBy, provingRunId? })`, under the governance lock:

- requires a non-empty proposer and a value that **tightens** the routing in force (equal or looser:
  `ValidationError`);
- when `provingRunId` is given, the run must exist (`NotFoundError`), be a measurable what-if for the same key and
  value (`ValidationError`), and have been computed against the active charter version (`ConflictError`);
- refuses a second open impact-study proposal for the same key and value (`ConflictError`);
- creates a `CharterAmendment` with `source: "impact_study"`, `status: "proposed"`, `targetNode: "grade"`,
  `change: { kind: "adjust_threshold", key, from, to }`, `evidenceClaimIds: []` and `provingRunId`;
- audits the existing action `charter.amendment.created` with `origin: "impact_study"`, the proposer as a human actor,
  and ids and numbers only.

**Tighten-only is checked again at acceptance.** A threshold amendment that tightened the routing in force when it
was filed can go stale before anyone decides on it: if another amendment that governs the same threshold at an equal
or stricter value is accepted first, accepting this one would loosen routing, and its changelog entry would name the
wrong "from" value. Acceptance (`resolveAmendment` in [`src/agents/assayer/charter.ts`](../../src/agents/assayer/charter.ts))
therefore checks every `adjust_threshold` change against the charter as it stands at that moment
(`assertThresholdStillTightens`) and refuses a stale one with **409** ("Charter amendment … is stale: … is already
governed at …"). No version is published and the amendment stays **proposed** for a person to reject; a further
tightening still needs a new amendment. Regression test:
[`stale-threshold-amendment.test.ts`](../../tests/insights/stale-threshold-amendment.test.ts).

**Ids.** `AMD-WIF.<KEY>-<nnn>`, where `<KEY>` is `AUTO_APPROVE_LIMIT`, `MIN_GRADE_SCORE` or `MAX_FRAUD_SCORE` and the
counter is per key (sequence `proposal:WIF.<KEY>`). The dot cannot occur in a normalised reviewer reason code, so
`amendmentReasonCode` never matches these ids and the Calibration Log never merges a reviewer correction into one
(tested with look-alike reason codes).

### 5. Citing the run at acceptance

When an amendment is accepted, the runtime calls `citeProvingRun` after its own validation and before the resolution
is written. It appends `charter.amendment.proving_cited` (actor: the accepting person; counts and ids only) when:

- a run exists for the amendment: one that replayed the amendment itself, or the what-if it was filed with;
- the amendment is still proposed;
- that run was computed against the **active** charter version (an older run is stale evidence and is not cited);
- the amendment's change can be applied (so an acceptance that `applyCharterChange` refuses leaves no citation
  behind). The stale-threshold check above is not repeated here: an acceptance of a stale threshold amendment that
  has a run on file for the active version is cited and then refused with 409, so that citation has no resolution
  after it;
- this reviewer has not already cited this run for this amendment.

The newest such run is cited, including a not-measurable one: the ledger then shows that the person accepted a change
that replay could not measure. With no run on file `citeProvingRun` does nothing; it does not read the charter and
does not take the governance lock.

With a run on file, the checks and the append happen under the governance lock, so acceptances of one amendment that
arrive together are handled one after the other. A double submit by the same reviewer therefore leaves one citation
and one resolution (the others get 409). If an acceptance cited and then failed before the resolution was written, a
retry by the same reviewer relies on the citation already on the ledger; a newer run is cited afresh. Two different
reviewers accepting at the same moment are each cited under their own name, and only one resolution follows: a
citation records that a person asked to accept with that run on file, the `charter.amendment.resolved` event records
who decided.

Ledger order at acceptance: `charter.amendment.proving_cited`, `charter.amendment.resolved`, `charter.version.bumped`.

`citeProvingRun` must be called outside the governance lock (the lock is not re-entrant). The runtime does so;
`tests/insights/cite-wiring.test.ts` pins the call.

### Fineness Check of the changed charter

For an open amendment on `/charter`, and for a measurable preview on `/insights/proving`, the page applies the change
to a copy of the charter and runs the Fineness Check on it (see the Fineness Check documentation). Only the
*structure* and *controls* groups are shown: provenance and integrity checks describe a published version (its
resolver, its snapshot, its ledger events), which an unaccepted change does not have. If the check cannot run the page
says "not available" rather than showing nothing. Passing means well-formed, not correct.

## What it cannot tell you

- **It replays routing, not what a reviewer would have decided.** A flip is a claim that would have waited for a
  person. The outcome of that review is unknown.
- **It uses today's claim file** (verification, intake, submission), not a snapshot of what the gate saw. The guard is
  the reproduction check, and its count (*baseline mismatch*) is shown with every result. A claim whose file was
  changed after grading in a way that leaves decision and reasons identical would pass the check.
- **"Before" is not what happened.** It is a replay under today's routing. Claims graded under an earlier, looser
  version can sit on the other side of today's thresholds, so "before" can differ from the number of claims that
  actually went straight through; the run says so in a note with both counts.
- **Thresholds and operator configuration in force at grading are not recorded.** The operator configuration is
  assumed unchanged; when it is not, straight-through claims surface as baseline mismatch (their stored reasons name
  the old values). Human-review claims whose reasons do not mention a threshold cannot reveal a configuration change.
- **Stored scores are reused as stored.** In live model mode a score can include the model's bounded deductions. The
  replay does not re-grade, and it does not recompute deviations or the score under the proposed value.
- **"0 of n flipped" is not evidence of safety.** It says only that none of these claims falls between the value in
  force and the proposed one. The population, a small-sample note below 30 replayed claims and the synthetic share
  are part of every result.
- **Only the three governed thresholds move results.** `add_control` amendments, which are most of what the
  Calibration Log produces, are not measurable. Loosening is not replayed.
- **It is not a simulation.** There is no arrival, staffing or queue model. The run cannot say what a tighter
  threshold costs in reviewer time or cycle time.
- **Synthetic data.** With the Proving Cohort loaded, inputs and reviewer behaviour are authored, and the second wave
  repeats the first wave's inputs, so a match between a run's prediction and the routing observed afterwards is
  expected by construction.
- **Operator mode.** With `always_human` every claim already goes to a person, so no threshold can change routing; the
  run says so in its notes.
- **Who asked.** The requester and proposer are free-text handles. The POC has no per-user authentication; the admin
  guard protects the routes, not the identity.

## Tests

`tests/insights/proving-run.test.ts`

- *Arithmetic:* fixture claims sit on and either side of each threshold. A tighter fraud ceiling flips exactly the
  straight-through claims between the two ceilings; a lower limit flips exactly those above it; a higher minimum grade
  flips exactly those below it; only the key that moved can flip a claim; the flip list is capped at 50 with the full
  count kept.
- *Not measurable:* `add_control` (with the stated reason, no flip list, never "0 affected"); equal and looser values;
  a loosening of a governed threshold. Unknown keys, `NaN`, `Infinity`, strings, negative, fractional-cent and
  out-of-range values throw `ValidationError`.
- *Reproduction check:* a file edited after grading, a grade made under another operator configuration, and a stored
  human-review decision that today's file would send straight through are all `baselineMismatch` and never flips;
  claims without a grade, without a snapshot or with an unreadable file are not replayable; older claims are checked
  under their own version and measured under the active one.
- *Payee and gate:* a claim with a payee blocker never counts as straight-through before; the gate's own checks apply.
- *Purity:* deep-frozen inputs, deep-equal afterwards, the same result twice.
- *Contract:* `RoutingThresholdKey` equals `THRESHOLD_KEYS` at the type level and at runtime.
- *Actions on a real store:* one stored run and exactly one event with counts and ids only; the active charter, the
  `charters` collection and every claim byte-identical after three runs; 404, 409 and 400 with nothing written;
  tighten-only filing; the proposer requirement; the id format per key; filing under the governance lock; the
  duplicate refusal; reviewer corrections never merging into an `AMD-WIF.` amendment; the citation (present, newest,
  not on rejection, not when stale, not when the change cannot be applied, not for an amendment that is no longer
  proposed, once for three simultaneous acceptances by one reviewer, once per reviewer for two, kept for a retry, and
  a true no-op with no run).

`tests/insights/proving.routes.test.ts`: admin guard on all three POST routes, 400/404/409 mapping, JSON-only bodies,
opaque 500, the filing route's refuse-before-recording order, the same handlers against a real service, and static
renders of the amendment list (four origins, "No proving run on file", latest run, stale run, resolved amendments,
escaped Sourcebook quotation) and of the panel, history and what-if form.

`tests/insights/proving.e2e.test.ts`: the five demo scenarios with their scripted reviews, a proving run on the
resulting amendment, a what-if at a lower limit, filing, acceptance, charter 1.1.0, the citation in the ledger and a
verified ledger; then a new claim routed as the run said. Both pages are rendered at each stage, and the demo section
is run on a second store.

## API

Rows for the endpoint summary:

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | [`/api/charter/amendments/[id]/proving-run`](#post-apicharteramendmentsidproving-run) | admin | Replay past claims against a proposed amendment and record the run |
| GET | [`/api/charter/proving-runs`](#get-apicharterproving-runs) | open | Recorded proving runs, newest first, with the routing in force |
| POST | [`/api/charter/proving-runs`](#post-apicharterproving-runs) | admin | Record a what-if proving run on one governed routing threshold |
| POST | [`/api/charter/impact-amendments`](#post-apicharterimpact-amendments) | admin | File a tighten-only threshold change as a proposed amendment |

### POST /api/charter/amendments/[id]/proving-run

Replays the stored claims against a **proposed** charter amendment and records the result. It changes no claim and
no charter; it stores one proving run and appends one `charter.proving_run.completed` event (counts and ids only).
An amendment that adds a control is recorded as not measurable.

**Body:** `{ "requestedBy": string (1–120) }`. Unknown fields are rejected.

**201** `{ "run": ProvingRun, "message": "Proving run PRV-001 recorded. …" }`

**Errors:** 400 (missing or blank `requestedBy`, unknown field, an amendment whose change is unsupported or out of
range) · 404 `"Charter amendment … not found"` · 409 `"Charter amendment … is already accepted|rejected; a proving run
replays a change that is still proposed"` · admin-guard errors.

```bash
curl -s -X POST "$BASE/api/charter/amendments/AMD-BETTERMENT_REMOVED-001/proving-run" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"requestedBy":"governance.lead"}' | jq '{id: .run.id, measurable: .run.measurable, reason: .run.notMeasurableReason}'
```

### GET /api/charter/proving-runs

Recorded proving runs, newest first (by run number), and the routing in force.

**200** `{ "count": number, "routing": { "operator": RoutingPolicy, "effective": RoutingPolicy, "charterVersion": string }, "runs": ProvingRun[] }`

`ProvingRun` is `{ id, at, requestedBy, scenario, charterVersion, change, measurable, notMeasurableReason?, population:
{ claims, replayed, notReplayable, baselineMismatch }, straightThrough: { before: { hits, n }, after: { hits, n } },
flippedCount, flipped: ProvingFlip[] (at most 50), evidence?: { claims, flipped, alreadyGated }, synthetic: { hits, n },
notes: string[] }` ([types](../../src/core/types.ts)). Shares are counts; a caller should add a percentage only from 30.

```bash
curl -s "$BASE/api/charter/proving-runs" | jq '{count, limit: .routing.effective.autoApproveLimitCents, runs: [.runs[] | {id, measurable, flippedCount}]}'
```

### POST /api/charter/proving-runs

Records a what-if proving run for one governed routing threshold. Nothing is proposed or changed. A value that does
not tighten the routing in force is recorded as a not-measurable run.

**Body:** `{ "key": "routing.autoApproveLimitCents" | "routing.minGradeScore" | "routing.maxFraudScore", "to": number, "requestedBy": string (1–120) }`.
`to` is integer cents for the payout limit, 0–100 for the grade, 0–1 for the fraud score. Unknown fields are rejected.

**201** `{ "run": ProvingRun, "message": string }`

**Errors:** 400 (unknown key, non-numeric or out-of-range `to`, fractional cents, missing `requestedBy`, unknown
field) · admin-guard errors.

```bash
curl -s -X POST "$BASE/api/charter/proving-runs" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"key":"routing.autoApproveLimitCents","to":250000,"requestedBy":"governance.lead"}' | jq '.message'
```

### POST /api/charter/impact-amendments

Files a tighten-only threshold change as a **proposed** charter amendment of origin `impact_study`
(id `AMD-WIF.<KEY>-<nnn>`). Without `provingRunId` the what-if is replayed and recorded first, so the proposal always
carries the proving run it was filed with. Nothing is accepted here: a person decides through
`POST /api/charter/amendments/[id]`, and that acceptance cites the run in the ledger. If another amendment has since
governed the same threshold at an equal or stricter value, the acceptance is refused with 409 (stale) and the
proposal stays open for a person to reject.

**Body:** `{ "key": RoutingThresholdKey, "to": number, "proposedBy": string (1–120), "provingRunId"?: string }`.
Unknown fields are rejected.

**201** `{ "proposal": CharterAmendment, "run"?: ProvingRun, "message": "Filed AMD-WIF.… with proving run PRV-…. It is a proposal: a person must still accept or reject it on the Process Charter page." }`
(`run` is present when this call recorded it).

**Errors:** 400 (a value equal to or looser than the routing in force, out-of-range value, unknown key, blank
`proposedBy`, a `provingRunId` that replayed a different change; a refused value records no run) · 404
`"Proving run … not found"` · 409 (the same change is already proposed and awaiting a decision, or the named run was
computed against an earlier charter version) · admin-guard errors.

```bash
curl -s -X POST "$BASE/api/charter/impact-amendments" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"key":"routing.autoApproveLimitCents","to":250000,"proposedBy":"governance.lead"}' | jq '{id: .proposal.id, run: .proposal.provingRunId}'
```

## Source confidence

- Replay of past cases against a proposed change: **vendor_claim_only** (a launch blog and an executive post; no
  documentation; the comparison method is not described). The Proving Run implements the announced capability for
  routing only, and says that it replays routing, not what a reviewer would have decided.
- What-if simulation / impact analysis of a process change: **primary_source**. Here it is a routing replay for the
  three governed thresholds only; it is not a discrete-event simulation and has no resource or arrival model.
- Human corrections fed back as proposed changes the owner approves or rejects: **primary_source / press_or_analyst**,
  with the vendor's own status reported as preview or roadmap. Meridian's charter amendments already work this way;
  the Proving Run adds replay evidence before the decision and cites it in the ledger at acceptance.
- Governed approval, publication and versioning of process models: **primary_source**. Acceptance still publishes the
  next minor charter version; the Fineness Check is run on the charter as it would read before that.

These sources were read as search-result excerpts, not full pages. No wording from them is quoted here.
