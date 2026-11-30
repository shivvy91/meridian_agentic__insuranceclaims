# Dwell and Rework Assay — where claims wait, which steps repeat, and Deviation Drivers

The Dwell and Rework Assay reads the [Trace Register](trace-register.md) and answers three questions per charter step:
how long did it take, how long did claims wait for it, and did it run more than once? It adds a panel for the review
gate and one callout naming the step with the largest median wait. Below it, the **Deviation Drivers** card shows
where a chosen outcome is over-represented, one claim attribute at a time. The page is `/insights/dwell`.

Read it as a set of **measurements with stated limits**, not as findings. On a simulated clock most of what a
performance view would normally show cannot be measured, and the page says so in words instead of printing zeros.

| | |
|---|---|
| **Code** | [`src/insights/dwell.ts`](../../src/insights/dwell.ts) (`computeDwell`, `durationStat`, `expectedRatio`, `dwellCaveats`), [`src/insights/drivers.ts`](../../src/insights/drivers.ts) (`deviationDrivers`, `analyseDrivers`, `parseDriverTarget`, `driversAsOf`, `driverCaveats`) |
| **Page** | [`src/app/insights/dwell/page.tsx`](../../src/app/insights/dwell/page.tsx), [`DwellTable.tsx`](../../src/components/insights/DwellTable.tsx) (`DwellTable`, `GatePanel`, `BottleneckCallout`), [`DriversCard.tsx`](../../src/components/insights/DriversCard.tsx) |
| **Routes** | [`src/app/api/insights/dwell/route.ts`](../../src/app/api/insights/dwell/route.ts), [`src/app/api/insights/drivers/route.ts`](../../src/app/api/insights/drivers/route.ts) |
| **Demo** | [`scripts/demo-sections/dwell.ts`](../../scripts/demo-sections/dwell.ts) |
| **Types** | `DurationStat`, `StepDwell`, `DwellReport`, `DriverTarget`, `DriverRow` in [`src/core/types.ts`](../../src/core/types.ts); `DriverAnalysis` in `drivers.ts` |
| **Tests** | [`tests/insights/dwell.test.ts`](../../tests/insights/dwell.test.ts), [`tests/insights/drivers.test.ts`](../../tests/insights/drivers.test.ts), [`tests/insights/dwell.routes.test.ts`](../../tests/insights/dwell.routes.test.ts) |

## What it shows

- **Summary tiles:** claims; claims with rework as "k of n"; whether the clock is measured or simulated; claims
  waiting at the review gate (counted, not timed).
- **Bottleneck callout:** the one step with the largest median wait and the basis of that figure. When every step's
  median wait is zero it names no step. That does not mean nothing waited: in the terminal demo's five claims the
  gate's median dwell is under a second while its longest decided wait is 61 days, and the gate panel shows both.
- **Per-step table** (captioned), one row per charter step: agent, executions (completions), processing time, wait
  before start, the multiple of the charter's expected duration, self-loops, loops and rework claims. Durations are
  shown as median, 90th percentile and sample count. A cell the clock cannot support reads "not measured on a
  simulated clock". In a store that mixes simulated history with live claims the clock is measured, but a step's
  processing sample count can be below its executions: the cell then reads "n = k of m runs", a step only simulated
  claims reached reads "no measured sample", the caption says that only some automated completions have a measured
  duration, and the processing-time note carries the sentence "Processing time is measured for k of n automated step
  completions …" from `dwellCaveats`.
- **Review gate panel:** waits decided, dwell median and 90th percentile, information requests, and claims still
  waiting. Every dwell figure carries the label **queue plus handling**.
- **Deviation Drivers card:** five targets as plain links (`?target=`): any deviation, sent to human, reviewer
  override, SLA breach, rework. For the chosen target, a table of attribute values with the target's count in that
  group and in all other claims, which way the difference leans, and a support label in words (`Anecdotal` /
  `Indicative`). The first 15 rows are shown; the API returns all of them.
- **Synthetic banner** whenever the store holds the Proving Cohort, a "scripted" note on the table, the gate panel
  and the card, and a small-sample note below 30 claims.
- **API:** `GET /api/insights/dwell`, `GET /api/insights/drivers?target=`. **Demo:** the per-step table, the gate
  line, and one line per driver target.

## How it is computed

Both computations are pure: no clock, no I/O. Events are read per case in ledger sequence (`seq`) order. Timestamps
are used for differences, never for order, because on the injected clock many events of one run share a timestamp.

### Dwell: `computeDwell(log, charter)`

| Figure | Definition |
|---|---|
| **Executions** | `complete` events of the step. Failed attempts and skips are not executions. |
| **Processing time** | The `durationMs` the ledger recorded on the step's `complete` rows. |
| **Wait before start** | A `start` event's time minus the time of the latest earlier event in the same claim that ended or released a step: a completion, a skip, a failure or a reopening. The first start of a claim has nothing before it and gives no sample. A negative difference is clamped to zero. |
| **Gate dwell** | On `human_review`: the time from `suspend` (the claim enters the review queue) to the next `complete`. |
| **Self-loop** | A completion of a step directly followed by another completion of the same step. |
| **Loop** | A repeat completion of a step with another step completed in between. |
| **Rework** | Self-loops plus loops: completions beyond the first in a claim. `reworkCases` per step is the number of claims in which that step repeated; the report's `rework` share is claims in which any step repeated. |

- **Median and 90th percentile are nearest-rank.** The value at rank `ceil(p × n)` of the sorted samples, with no
  interpolation, so every statistic printed is a duration that was observed. With fewer than ten samples the 90th
  percentile is simply the largest one; the gate panel says so.
- **Gate dwell is queue plus handling.** The moment a reviewer picks a claim up is not recorded. Dwell therefore
  covers both the time a claim sat in the queue and the time a person spent deciding, and the two cannot be separated.
  It is labelled "queue plus handling" in the page, in the bottleneck basis text, in the demo and in the API.
- **An information request does not restart the wait.** Dwell spans the whole time from the queue to the decision,
  including the loop back to the claimant. Information requests are counted separately (`gate.infoLoops`).
- **Open waits are counted, not timed.** A claim still at the gate has no end time; it adds to `gate.open` and to
  nothing else. A gate that was passed without waiting (the straight-through policy decided in the same run) is an
  execution, not a decided wait. A wait that ended in a failure or a reopening is neither decided nor open.
- **Frozen clock, claim by claim.** On an injected clock that does not move inside a run (the demo, the Proving
  Cohort, most tests) every automated step records a duration of 0 ms. Printing "0 ms" would present an artefact of
  the clock as a measurement. The rule is applied to each claim on its own: a claim whose automated completions
  **all** recorded 0 ms ran on a clock that did not move, and its automated durations are left out of the processing
  figures (not counted as zero). A claim with at least one non-zero automated duration ran on a moving clock, and all
  of its durations count, its zeros included. When no claim has a measured automated duration the report says
  `clock: "frozen"` and returns `processing: null` for the automated steps. The time a person took at the gate spans
  clock moves and is always reported.
- **Mixed stores.** A store can hold simulated history and live claims at once (a seeded Proving Cohort plus claims
  submitted afterwards). The report is then `measured`, but `processing.n` counts only the completions of claims
  whose clock moved, so it can be far below `executions` (*Executions* on the page, *Runs* in the demo), and a step
  that only simulated claims reached has `processing: null` although it ran. `dwellCaveats` then adds "Processing
  time is measured for k of n automated step completions …", which the API returns in `caveats`, the demo prints and
  the page shows under the table. Before this rule a single live claim made the whole store `measured` and the
  cohort's zeros were reported as a median of 0 ms.
- **The gate's processing time** covers decisions by a person only: the ledger's duration from the gate opening to
  the decision. A pass decided by the straight-through policy is an execution without a processing sample.
- **Against charter target.** A step's median processing time divided by `expectedDurationMins` from the charter.
  It is shown only when processing was measured.
- **Bottleneck.** The step with the largest median wait. For the gate the wait is its dwell (the queue is inside the
  step, after it starts); for every other step it is the wait before start. Ties keep charter order. When every
  step's **median** wait is zero there is no bottleneck, even if some individual waits are long (a 90th percentile or
  a longest wait above zero does not name a step). The `basis` text states which figure was used and over how many
  samples.
- **Robustness.** Events of cases the log does not list are ignored; a repeated case id counts once; an activity
  that is not a charter step gets no row (it still counts towards the case's rework); unreadable timestamps and
  invalid durations are skipped rather than turned into numbers.

### Deviation Drivers: `deviationDrivers(cases, claims, calibrations, charter, target, asOf)`

For the chosen target and for each value of each case attribute, the claims with that value are compared with all
the other assessed claims:

```
in group     = target hits among claims with the value, of those claims
rest         = target hits among the other claims, of those claims
differencePts = (share in group − share in the rest) × 100, to one decimal place
support      = "anecdotal" when either side has fewer than 5 claims, otherwise "indicative"
```

| Target | True when | Assessed over |
|---|---|---|
| `any_deviation` | the conformance replay reports at least one deviation on the claim's run, checked up to the step the run has reached | every claim |
| `sent_to_human` | the claim was not passed straight-through at the review gate | claims with a pre-decision grade |
| `reviewer_override` | a final human decision in the Calibration Log disagreed with the agents' recommendation | claims with a final human decision |
| `sla_breach` | a regulatory clock was satisfied late, or is overdue as of the evaluation time | every claim |
| `rework` | a step completed more than once on the claim's run | every claim |

- **Attributes** are the `CaseAttributes` the Trace Register attaches to each case: channel, loss type, line of
  business, jurisdiction, routing at the gate, outcome, fraud-score band, recommended-payout band, and whether the
  claim is a synthetic cohort claim. The band edges are fixed in code and are never tuned from data.
- **Attributes left out.** For `sent_to_human` and `reviewer_override`, routing and outcome are not compared,
  because the comparison would be circular (the attribute is the target, or is decided after it). An attribute with
  a single value among the assessed claims produces no rows. The card lists both sets and the reason.
- **Claims left out.** A claim the target does not apply to (an ungraded claim for `sent_to_human`, an unreviewed
  one for `reviewer_override`) is not assessed and is counted in `notAssessed`; it is not treated as a miss.
- **Order.** Indicative rows first, then by difference (largest first), then by group size. A tiny group can never
  outrank a supported one, however large its difference.
- **Rare targets.** The support label speaks only to the size of the two groups. When fewer than 5 assessed claims
  met the target (or fewer than 5 did not), a row can read "indicative" on the strength of one claim. `thinTargetNote`
  produces a sentence saying so; the card shows it above the table, the API puts it first in `caveats`, and the demo
  lists the targets it applies to.
- **Deviations, SLA breaches and rework** are read with the existing conformance replay (`claimDeviations`), always
  with an explicit `asOf`. The function never reads a clock and rejects a missing or invalid `asOf`.
- **Evaluation time.** The page and the route read the wall clock once, at the request boundary, and pass
  `driversAsOf(now, cohort, events)`: the latest of that clock, the end of the Proving Cohort's simulated clock
  (`insightsAsOf`), and the last event in the ledger. Demo and cohort history is dated after the wall clock;
  evaluating a store before its own last event would report clocks as "not yet due" that the recorded history has
  already run past. The demo section uses the service's injected clock instead of the wall clock. The evaluation
  time is returned as `asOf` and printed on the card for the two targets that depend on it.
- **What the card prints.** Both sides as counts ("k of n"; a percentage only from 30 claims on that side). The
  difference in points is printed only when both sides have at least 30 claims; below that the row says only "more
  often in this group", "less often in this group" or "no difference". The API always returns `differencePts`; a
  client should apply the same rule before showing it.

## What it cannot tell you

- **Handling time apart from queue time.** Reviewer pick-up time is not recorded, so gate dwell is queue plus
  handling. A long dwell does not show whether reviewers are slow or the queue is long.
- **Anything about a wait that has not ended.** Open waits are counted only. A claim that has been waiting for weeks
  does not move the median until it is decided.
- **Automated processing time on a simulated clock.** It is not measured, which is different from fast. In a store
  that mixes simulated and live claims it is measured for the live claims only, so its sample count can be far below
  the step's runs and says nothing about the simulated ones. Even on a real clock, tool and model calls inside a step
  are not events, so time is not broken down below the step.
- **Whether a target duration is right.** Expected durations are targets written into the Process Charter by its
  authors, not benchmarks. A multiple of a target compares the run with that intent only.
- **Real reviewer behaviour, in the Proving Cohort.** Reviewer delays, late reviews, information requests and payout
  reversals are authored by the cohort schedule, so the dwell distribution and the rework counts are scripted. They
  demonstrate the measurement.
- **Why a target happened.** Each driver row compares one attribute at a time. Attributes travel together (loss type
  with line of business, payout band with routing), so a difference on one can be produced entirely by another, and
  a combination of attributes can behave differently from each attribute on its own. A row is a place to look, not
  an explanation, and the card never names a cause.
- **Statistical significance.** No test is run and no interval is computed. "Indicative" means only that both sides
  have at least 5 claims; it says nothing about how many of them met the target, which is why a rare target carries
  its own warning. In the cohort a difference can also be an artefact of the schedule that planted the late reviews
  and reversals.
- **Small samples.** With the five demo claims every driver row is anecdotal and every median is a single wait or
  two. Shares are counts; a percentage appears only from 30.
- **Conformance under the charter each claim was graded with.** Deviations are replayed against the active charter
  with the replay's default settings, exactly as the conformance heatmap on the Process Charter page does. A claim
  graded under an earlier charter version is therefore checked against today's charter, not the one it ran under.
- **Two records for rework.** The per-step rework counts come from the Trace Register (the ledger); the `rework`
  driver target comes from the conformance replay over the claim file's run trace. Both mean "a step completed more
  than once". A claim with no step rows in the ledger (a degraded case) can differ between the two.
- **Positioning.** Cycle-time, rework and driver analysis are standard process-mining techniques, applied here to
  agent runs. They are not presented as a mirror of any vendor product feature.

## Tests

`tests/insights/dwell.test.ts` builds event logs by hand, so it does not depend on how the Trace Register is built:
nearest-rank medians and 90th percentiles for sample counts from 1 to 70; exact waits and processing times; the wait
measured from a skip, a failure and a reopening; the frozen-clock rule and its edge cases; self-loop, loop and rework
counts on a payout-reversal fixture; the claim-by-claim frozen-clock rule in a store that mixes simulated and live
claims, and the caveat that says how many automated completions are measured; gate dwell from suspend to complete, across an information loop, for open and
failed waits; the bottleneck by median with ties; ordering by `seq` only; hostile activity names, unreadable
timestamps and invalid durations. One test runs three claims through the real pipeline on a movable clock, and the
demo section's output is checked line by line, including that it uses the service's clock and writes nothing.

`tests/insights/drivers.test.ts` plants a relationship in a synthetic set and checks that it ranks first, that an
evenly spread attribute shows no difference, that rows under the support floor are labelled anecdotal and never
outrank supported rows, that each target is assessed over the right claims, that an open clock is or is not a breach
depending on the `asOf` given, that the wall clock is never read, and that a rare target is flagged even when a row
is labelled indicative. It also renders the card: the caveats, the
five links, counts on both sides, no percentage and no point difference under 30 a side, hostile attribute values
escaped, and that the card never uses the wording the insight pages avoid for a cause.

`tests/insights/dwell.routes.test.ts` runs the two routes against a recording facade (only read methods are
touched; an unknown or repeated `target` is a 400 before the store is read; no token is needed), pins the evaluation
time with a faked clock, and renders `/insights/dwell` to static markup over a real store: the captioned table, the
"queue plus handling" label wherever dwell appears, the unmeasured cells, the scripted notes with a cohort marker,
and the fallback for an unknown `?target=`. `tests/insights/review-honesty.dwell-table.test.ts` renders the table over a
mixed store: the "Processing time is measured for k of n" caveat, "n = k of m runs", and no bare dash for a step that
ran without a measured sample.

## API

Rows for the endpoint summary:

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | [`/api/insights/dwell`](#get-apiinsightsdwell) | open | Dwell and Rework Assay: per-step processing, waiting and rework, and the review gate's dwell (queue plus handling) |
| GET | [`/api/insights/drivers`](#get-apiinsightsdrivers) | open | Deviation Drivers for one target (`?target=`): single-attribute count comparisons with support labels |

### GET /api/insights/dwell

Per-step dwell and rework computed from the Trace Register against the active charter. Durations are milliseconds;
medians and 90th percentiles are nearest-rank. `dwell.gate.dwell` is **queue plus handling**: it runs from the claim
entering the review queue to the decision, and reviewer pick-up time is not recorded. `processing: null` means not
measured (`clock: "frozen"`, a simulated clock), which is not zero. On a `measured` clock `processing.n` can be below
`executions` when the store mixes simulated history with live claims, and `caveats` then says how many automated
completions are measured. `expectedMins` is a charter-authored target, not a benchmark. `synthetic` is the share of Proving Cohort claims; `caveats` carries the limits as sentences.

**200** `{ "charterVersion": string, "cohort": CohortStatus, "synthetic": { hits, n }, "dwell": DwellReport, "caveats": string[] }`,
where `DwellReport` is `{ clock: "measured" | "frozen", steps: StepDwell[], gate: { decided, open, dwell: DurationStat | null, infoLoops }, rework: { hits, n }, bottleneck: { step, basis } | null }`,
`StepDwell` is `{ step, agent, executions, processing: DurationStat | null, waitBefore: DurationStat | null, expectedMins, selfLoops, loops, reworkCases }`
and `DurationStat` is `{ n, medianMs, p90Ms, maxMs }` ([types](../../src/core/types.ts)).

```bash
curl -s "$BASE/api/insights/dwell" | jq '{clock: .dwell.clock, gate: .dwell.gate, rework: .dwell.rework, bottleneck: .dwell.bottleneck}'
```

### GET /api/insights/drivers

Deviation Drivers for one target. `?target=` is one of `any_deviation` (the default when absent or empty),
`sent_to_human`, `reviewer_override`, `sla_breach`, `rework`; case and surrounding spaces are ignored. The target is
validated before the store is read, and a repeated parameter is rejected.

Each row compares claims with one attribute value against all other assessed claims. `inGroup` and `rest` are counts
(`hits` of `n`). `differencePts` is the difference of the two shares in percentage points; show it only when both
sides have at least 30 claims. `support` is `"anecdotal"` when either side has fewer than 5 claims, otherwise
`"indicative"`; neither is a significance claim. Rows look at one attribute at a time and do not explain why the
target happened. `drivers.asOf` is the moment open regulatory clocks were evaluated at: the latest of the server
clock, the end of the Proving Cohort's simulated clock and the last ledger event.

**200** `{ "charterVersion": string, "cohort": CohortStatus, "synthetic": { hits, n }, "label": string, "meaning": string, "assessedOver": string, "drivers": DriverAnalysis, "caveats": string[] }`,
where `DriverAnalysis` is `{ target, asOf, population: { hits, n }, notAssessed, compared: string[], constant: string[], excluded: { attribute, reason }[], rows: DriverRow[] }`
and `DriverRow` is `{ attribute, value, inGroup: { hits, n }, rest: { hits, n }, differencePts, support }` ([types](../../src/core/types.ts)) ·
**400** `"target must be one of: any_deviation, sent_to_human, reviewer_override, sla_breach, rework"` (issue path `target`; the rejected value is not echoed)

```bash
curl -s "$BASE/api/insights/drivers?target=sla_breach" | jq '{asOf: .drivers.asOf, population: .drivers.population, top: .drivers.rows[0]}'
```

## Source confidence

- Performance, cycle-time and bottleneck analysis: **primary_source**. Waiting time is measured; automated
  processing time is shown as not measured on a frozen clock; queue and handling time at the gate cannot be separated.
- Rework and loop detection: **primary_source**. Self-loops, loops and rework cases per step from the Trace Register.
- Driver analysis: **primary_source**. The card shows single-attribute rate differences with support labels and is
  never presented as an explanation of causes.
- Positioning as a complement to process mining and task mining: **press_or_analyst**. The Dwell and Rework Assay
  is a process-mining capability over Meridian's own governed record, not a vendor-product feature.
