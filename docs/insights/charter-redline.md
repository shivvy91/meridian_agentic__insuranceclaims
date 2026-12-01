# Charter Redline and Version Cohorts

Two questions about the history of the Process Charter, answered on one page (`/insights/versions`):

1. **What changed between two versions, and who stands behind each change?** The Charter Redline lists every
   difference in steps, controls, governed thresholds and flows, and attributes each one to the accepted amendment
   and the person who accepted it. A difference that no accepted amendment explains goes to a separate list, which
   should be empty.
2. **Did claims behave differently under the newer version?** Version Cohorts set the claims graded under one version
   beside the claims graded under the other, next to what the proving run predicted before the change was accepted.

Neither changes anything. There is no restore: going back to an earlier version would be a new amendment, accepted by
a person, and it would publish a new version.

| | |
|---|---|
| **Code (pure)** | [`src/insights/redline.ts`](../../src/insights/redline.ts) (`diffCharters`, `diffWords`, `amendmentBehindVersion`, `deltaLabel`, `describeDelta`), [`src/insights/version-cohorts.ts`](../../src/insights/version-cohorts.ts) (`compareVersionCohorts`, `cohortVersionOf`, `cohortSizes`, `latestPopulatedPair`, `totalVariationDistance`, `sharePointDifference`, `cohortRows`, `predictionSentence`) |
| **Code (read)** | [`src/insights/versions.ts`](../../src/insights/versions.ts) (`listCharterVersions`, `compareVersions`, `selectVersionPair`) |
| **Page** | [`src/app/insights/versions/page.tsx`](../../src/app/insights/versions/page.tsx), [`RedlineTable.tsx`](../../src/components/insights/RedlineTable.tsx), [`VersionCohortsTable.tsx`](../../src/components/insights/VersionCohortsTable.tsx) |
| **Routes** | [`versions`](../../src/app/api/charter/versions/route.ts), [`diff`](../../src/app/api/charter/diff/route.ts) |
| **Demo** | [`scripts/demo-sections/redline.ts`](../../scripts/demo-sections/redline.ts) |
| **Types** | `CharterVersionRef`, `CharterDelta`, `CharterRedline`, `VersionCohort`, `VersionComparison`, `Share`, `DurationStat` in [`src/core/types.ts`](../../src/core/types.ts) |
| **Tests** | [`redline.test.ts`](../../tests/insights/redline.test.ts), [`version-cohorts.test.ts`](../../tests/insights/version-cohorts.test.ts), [`versions.routes.test.ts`](../../tests/insights/versions.routes.test.ts) |

## What it shows

**Published versions.** One row per version, oldest first: the version (the active one is marked), when it was
published, the changelog entry that produced it, the amendment behind it as a link to the Process Charter page, and
how many claims were graded under it.

**Compare two versions.** Two selects, *From (older)* and *To (newer)*, submitted as a plain `GET`
(`/insights/versions?from=1.0.0&to=1.1.0`). The comparison is a link that can be shared and it writes nothing. With no
choice in the address the page compares the last two versions, which is the latest change. A pair given newest-first
is put in order and the page says so. A version that is not published is named in a warning and the default pair is
shown instead.

**Charter redline.** A captioned table with one row per attributed change:

| Column | Content |
|---|---|
| Change | *Control added*, *Control changed*, *Control removed*, *Threshold moved*, *Flow added*, *Flow removed*, *Step changed* (also *Step added*, *Step removed*, *Charter changed*) |
| Step | the step's label and id, or *Whole charter* |
| Control or threshold | the control id or the governed threshold key |
| Before and after | the text with a word-level difference: removed words inside `<del>` (struck through), added words inside `<ins>` (underlined). A threshold shows its two values; a threshold the charter did not govern before reads *not governed by the charter* |
| Behind it | the amendment (link), *accepted by <name>*, and the version that carried the change |

Below it, **Unattributed changes (n)**. With `n = 0` the page says so and adds that the list should stay empty. With
`n > 0` it raises an alert and lists the changes in the same columns.

**Version cohorts.** A captioned table with one column per version:

| Measure | What it counts |
|---|---|
| Graded claims | claims whose latest pre-decision grade was made under the version |
| Straight-through | claims decided by the straight-through policy, of graded claims |
| Reviewer agreement | final human decisions that agreed with the agents, of the claims with a Calibration Log entry |
| Gate dwell | waiting at the review gate until a decision: median, 90th percentile and the number of decided waits |
| Deviations per claim | mean number of deviations on each claim's latest grade |
| Most common path | claims on the cohort's most frequent path variant, of its claims in the Trace Register |

A verdict sits above the table:

- **Insufficient data** when either cohort has fewer than 30 graded claims. Every figure is then a count ("k of n"),
  no difference is printed and no percentage appears anywhere, including for a cohort that would be large enough on
  its own.
- **Compared** when both cohorts have at least 30. Shares then carry a percentage (from 30 cases, the rule every
  insight page uses), a *Difference* column shows percentage points for shares whose two sides both have 30 cases,
  and a *Path-mix distance* row is added.

Under the table: the **proving-run prediction beside the observed change** (or a sentence saying there is none, with
the reason in the caveat list), and the caveats that apply to this particular pair.

When one side of the chosen pair has no graded claims yet, which is the usual state right after an acceptance, the
page links to the latest two versions that both have graded claims.

The synthetic banner is shown whenever the store holds the Proving Cohort.

## How it is computed

### 1. Listing versions

`listCharterVersions(deps)` reads the `charters` collection. Every accepted amendment stores the new charter twice
(src/agents/assayer/charter.ts): as the `active` document and as a `version:<semver>` snapshot. The list is built from
the snapshots:

- a document is listed only if its id is `version:<v>`, its own content states the same `<v>`, and it has the fields a
  redline reads (steps with controls, flows, a changelog). Anything else is ignored. Nothing is repaired or replaced;
- versions are ordered numerically (1.9.0 before 1.10.0);
- `change` and `proposalId` come from the snapshot's own changelog entry for its version, or from the active
  charter's changelog when the snapshot has none; `publishedAt` is that entry's time, or the snapshot's `updatedAt`;
- `active` is true on the version the active document carries. If the active document cannot be read, no version is
  flagged and the document is left as it is.

The function never seeds. A store that has not published a charter lists no versions; pages and routes read the active
charter first, which is what publishes version 1.0.0 on first use.

### 2. The structural difference

`diffCharters(a, b, amendments)` is pure. It compares:

- **steps**, matched by id. A field that differs (`label`, `agent`, `lane`, `description`, `expectedDurationMins`) is
  one row. A step on one side only is one row, and its controls are listed as added or removed. A change in the
  relative order of the steps both sides share is one row, because step order is the sequence conformance replays
  against. A changed charter name, description or id is one row with no step;
- **controls**, matched by id across the whole charter: added, removed, or changed when the description, kind,
  regulatory reference or host step differs. The order of controls inside a step carries no meaning and is not compared;
- **governed thresholds**, read with `charterThresholds` (malformed stored values are ignored there, never printed);
- **flows**, matched by from, to and guard. A changed guard is the old flow removed and the new one added.

The version number, `updatedAt` and the changelog are not compared. The changelog is the evidence the attribution
reads, not a subject of the redline.

A control is compared as one line, `<description> [<kind>; <regulatory reference>]`, and `diffWords` marks the
difference between the two lines by longest common subsequence over whitespace-separated words. Texts too long to
compare (more than a million table cells) are shown whole.

Charter documents are data at rest. Every field is read defensively: a value that is not text is named as
`[not text]`, repeated ids are kept apart rather than merged, and no input makes the function throw.

### 3. Attribution is a replay

The redline does not match a row to an amendment by reading descriptions. It replays:

1. take the changelog entries of `b` whose version lies in `(a.version, b.version]`, in order;
2. for each entry that names an **accepted** amendment, apply that amendment's stored change to a copy of `a` with
   `applyCharterChange`, the same pure function acceptance uses, and note which rows that application touched;
3. compare the replayed charter with `b`.

A difference between `a` and `b` that the replayed charter reproduces exactly is **attributed** to the last entry that
touched it: its version, the amendment id, and the amendment's `resolvedBy`. Everything else is **unattributed**:

- a difference the replay does not reproduce: a stored document edited outside the amendment route, a changelog entry
  that names no amendment, an amendment that is still proposed or was rejected, or one whose change cannot be applied;
- a change the replay makes that `b` does not hold: an accepted amendment whose effect is missing from the snapshot.
  It is invisible between `a` and `b`, so it is written as the difference between the replayed charter and `b`.

`deltas` (attributed) and `unattributed` are disjoint. An amendment explains exactly what it produces and nothing more:
if the control it added was later edited by hand, that row is unattributed even though an amendment names the control.

Attribution reads forward only. Compared newest-first, there is no changelog range to replay and every difference is
unattributed; the page orders the pair and the API refuses the reversed order.

### 4. Why "added" can read "changed"

Acceptance upserts a control by id. Re-adding an id that already exists replaces its text: a second move of the same
governed threshold rewrites `CTRL-THRESHOLD-…`, and an `add_control` amendment that reuses an id replaces that
control. The changelog entry still says "Added control …" or "Adjusted …". The redline reports what happened to the
document, so between those two versions the row reads *Control changed*, with the word-level difference.

### 5. Version cohorts

`compareVersionCohorts(claims, calibrations, log, from, to, provingRuns, context)` is pure. `log` is the Trace Register
(`buildEventLog`); `context.charter` is the `to` version's charter and `context.amendments` the amendments on file.

- **Cohort key.** A claim belongs to the charter version on its **latest pre-decision grade**, the version whose
  routing rules decided whether it went straight through. That can differ from `run.charterVersion` (the version in
  force when the run started). A claim with no pre-decision grade is in no cohort.
- **Straight-through** counts claims the straight-through policy decided (the marker is set and no person made the
  final decision). A graded claim still waiting at the gate is not a hit.
- **Agreement** uses the latest Calibration Log entry per claim. Only final human decisions reach that log.
- **Gate dwell** is `suspend` to the next `complete` on `human_review` in the Trace Register, in ledger order. It is
  queue plus handling; reviewer pick-up time is not recorded. A wait that has not ended is not timed. Median and 90th
  percentile are nearest-rank, so each is a duration that was observed.
- **Deviations per claim** is the mean number of deviations on each claim's latest grade: the final grade once the
  claim has closed, the pre-decision grade until then. Open claims therefore carry fewer deviations than they may end with.
- **Most common path** is the largest path variant in the cohort (`computePaths`), open claims included.
- **Verdict.** `insufficient_data` unless both cohorts hold at least 30 graded claims (`minCohort`). Then
  `variantDistance` is null and the row helpers print counts only.
- **Path-mix distance** (only when compared) is the total variation distance between the two cohorts' path-variant
  mixes: half the sum of the absolute differences of the two share vectors. 0 means the same mix, 1 means no path in
  common.
- **Prediction.** The `to` charter's changelog names the amendment behind that version. If it is accepted and a
  proving run for it is on file (a run that replayed the amendment, or the what-if run it was filed with; the newest
  wins), `predicted.flipped` is the run's flipped claims of the claims that were straight-through when it was
  recorded. A run that could not measure the change gives no prediction, and the caveat list says why.

`cohortRows` and `predictionSentence` turn a comparison into text for the page and the demo, so the small-sample rule
is applied in one place.

## What it cannot tell you

- **Before and after are different claims.** The two cohorts can differ in claim mix (loss types, amounts, channels),
  so a difference between them need not be the effect of the charter change alone, and "compared" means only that both
  cohorts are large enough to print rates for.
- **The usual verdict is insufficient data, and that is the correct output.** With one version bump on live data the
  newer cohort may be a single claim. Nothing is extrapolated from it.
- **Only two kinds of change exist** (`add_control`, `adjust_threshold`). Nothing can be removed or reordered through
  an amendment, so removals and reorders are exercised by test fixtures only. If one appears on a real store, a
  document was edited outside the amendment route, and it is listed as unattributed.
- **There is no change-point test and no alerting.** The cohorts are set side by side. Nothing here detects drift on
  its own, tests significance, or notifies anyone.
- **Attributed does not mean correct.** An attributed change is one an accepted amendment produces when replayed.
  Whether the amendment was a good idea is the reviewer's judgement, recorded with their name. The redline also says
  nothing about whether a control is enforced; a control added by an amendment is declared, not evaluated (see
  [Fineness Check and Hallmarks](fineness-and-hallmarks.md)).
- **The redline reports, it does not repair.** An unattributed change raises an alert on the page and nothing else.
  The pipeline does not stop, and `getActiveCharter` still republishes the default charter when the active document
  is unreadable. That gap is known and is not closed here.
- **The prediction and the observation are over different claims.** The proving run replayed routing over the claims
  in the store when it was recorded, and it predicts routing flips, not reviewer decisions.
- **On the Proving Cohort the match is built in.** Wave B repeats wave A inputs, so a prediction that matches the
  observed change is expected by construction. The page says so whenever a compared cohort holds synthetic claims,
  and states how many of the compared claims are synthetic.
- **Open claims count toward a cohort's size.** They have no outcome yet, are not straight-through hits, and their
  gate wait is not timed.
- **No restore.** Versions can be listed and compared. Rolling back is a new amendment.

## Tests

`tests/insights/redline.test.ts`

- *Identity:* a charter against itself, against a clone and under key reordering is empty; version, `updatedAt` and
  the changelog are not compared.
- *Accepted amendments:* `adjust_threshold` yields the threshold row and its `CTRL-THRESHOLD-*` control row, both
  attributed to the amendment and resolver; `add_control` yields one attributed row; across several versions each
  change is credited to its own amendment and person; a re-added control id reads *changed*.
- *Unattributed:* a hand-edited snapshot; an edit to the very control an amendment added; a hand-edited governed
  threshold; an accepted change missing from the snapshot; a proposed, rejected, missing or inapplicable amendment; a
  changelog entry that names none; an amendment that says something other than the snapshot holds; a reversed pair.
- *Fixtures no amendment can produce:* removed control, flow and step; reordered steps (one row) and reordered
  controls (no row); added step and flow, changed guard, moved control, changed step fields.
- *Purity and hostile documents:* deep-frozen inputs, wrong types, missing arrays, `__proto__` and `constructor` as
  ids, malformed thresholds, repeated control ids.
- *`diffWords`:* the differing words only, both texts reconstructed from the segments, empty sides, the size cap.
- *Versions on a real store:* nothing listed and nothing written before a charter exists; semver order; the active
  flag, change text and amendment id per version; unreadable documents ignored and never repaired; the default pair,
  single-side requests, swapping and unknown versions.

`tests/insights/version-cohorts.test.ts`: hand-built claims, Calibration Log entries, a hand-built Trace Register and
proving runs. Cohort key follows the latest pre-decision grade when it differs from `run.charterVersion`; below 30 a
side the verdict is `insufficient_data` and nothing printed for it contains a percentage; the floor at 29 and 30; every
figure of two 35-claim cohorts; total variation distance 0 for identical mixes and 1 for disjoint ones; the prediction
(run filed with the amendment, run that replayed it, newest wins, none, not measurable, no amendment, another
version); the caveats (claim mix always, the wave caveat on cohort data only, the synthetic count); static renders of
the table in each state.

`tests/insights/versions.routes.test.ts`: both routes against a real service (400 for missing, blank, over-long and
reversed parameters; 404 for an unknown version on either side and for a snapshot stored under another version's id;
opaque 500; read-only), the page rendered to static markup (plain `GET` selects, no client component, default pair,
attribution, word-level difference, unknown and reversed requests, the alert for an edited snapshot, escaped hostile
text, the honesty copy), the same over a sampled Proving Cohort seeded through the real pipeline, and the demo section.

## API

Rows for the endpoint summary:

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | [`/api/charter/versions`](#get-apicharterversions) | open | Published charter versions, oldest first, with the amendment behind each |
| GET | [`/api/charter/diff`](#get-apicharterdiff) | open | Redline between two versions and the claims graded under each (`?from=&to=`) |

### GET /api/charter/versions

Every published charter version, oldest first. Reading it seeds the default charter on a fresh store, as every charter
read does; otherwise nothing is written.

**200** `{ "count": number, "activeVersion": string, "versions": CharterVersionRef[] }`

`CharterVersionRef` is `{ version, publishedAt, active, change?, proposalId? }` ([types](../../src/core/types.ts)).
`change` is the changelog entry for the version; `proposalId` is the amendment that entry names, absent for the
seeded version.

```bash
curl -s "$BASE/api/charter/versions" | jq '{activeVersion, versions: [.versions[] | {version, active, proposalId}]}'
```

### GET /api/charter/diff

The Charter Redline between two published versions, and the comparison of the claims graded under each. Read-only.

**Query:** `from` and `to`, both required: published charter versions, at most 32 characters, older first.
`from` and `to` may be equal (an empty redline).

**200** `{ "from": string, "to": string, "activeVersion": string, "redline": CharterRedline, "cohorts": VersionComparison }`

- `CharterRedline` is `{ from, to, deltas: CharterDelta[], unattributed: CharterDelta[] }`. `deltas` holds the changes
  an accepted amendment reproduces, each with `attributedTo: { version, proposalId?, resolvedBy? }`. `unattributed`
  holds every other difference and should be empty. The two lists are disjoint.
- `CharterDelta` is `{ kind, node?, controlId?, thresholdKey?, before?, after?, attributedTo? }` with `kind` one of
  `control_added | control_changed | control_removed | threshold_changed | edge_added | edge_removed | node_changed`.
  A missing `before` means added (for a threshold: not governed before); a missing `after` means removed.
- `VersionComparison` is `{ from: VersionCohort, to: VersionCohort, verdict: "insufficient_data" | "compared",
  minCohort, variantDistance: number | null, predicted?: { provingRunId, flipped: { hits, n } }, caveats: string[] }`,
  and `VersionCohort` is `{ version, gradedClaims, straightThrough: { hits, n }, agreement: { hits, n },
  gateDwell: { n, medianMs, p90Ms, maxMs } | null, deviationsPerClaim: number | null, topPath: { hits, n } }`.
  Shares are counts. While `verdict` is `insufficient_data` a caller must not print a percentage for either cohort.

**Errors:** 400 (`from` or `to` missing, blank or longer than 32 characters; `from` a later version than `to`) ·
404 `"Charter version … not found"` (no published snapshot under that version).

```bash
curl -s "$BASE/api/charter/diff?from=1.0.0&to=1.1.0" \
  | jq '{changes: [.redline.deltas[] | {kind, controlId, thresholdKey, by: .attributedTo.resolvedBy}], unattributed: (.redline.unattributed | length), verdict: .cohorts.verdict}'
```

## Source confidence

- Version history with restore; documents kept consistent with the model: **press_or_analyst**. Meridian lists and
  compares versions here and regenerates documents from any version in the [Charter Dossier](charter-dossier.md).
  Restore is not built: a rollback would be a new amendment.
- Versioned, owned process model: **primary_source**. Versioning, the changelog and the resolver's name already
  existed; the redline shows them per change.
- Governed approval, publication and versioning of process models: **primary_source**. Acceptance already publishes
  the next minor version with a changelog entry; this feature lists and compares the versions.
- Concept drift detection: **primary_source**, and the sources cover a process changing over time, not an agent's
  behaviour changing. Version Cohorts compare two charter-version cohorts. There is no change-point test, and below
  30 claims per cohort the verdict is insufficient data.
- Continuous model maintenance from runtime insight: **vendor_claim_only**. Version Cohorts put behaviour before and
  after a charter version next to the proving-run prediction. Meridian does not claim to mirror a documented
  capability here.

These sources were read as search-result excerpts, not full pages. No wording from them is quoted here.
