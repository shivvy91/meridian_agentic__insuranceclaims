# Worked Paths — execution variants and the directly-follows overlay

Worked Paths reads the [Trace Register](trace-register.md) and answers two questions: which sequences of steps did
claims actually complete, and how often was each declared flow of the Process Charter taken? It is the hub page of
Process Insights (`/insights`).

Read it as a **conformance result, not a discovery**. Meridian's steps are orchestrated in code, so two runs can differ
only by retries, skips, reopenings and loops at the review gate. The graph therefore mostly mirrors the charter. What
the page adds is evidence: counts per declared flow, and any step order the charter does not declare.

| | |
|---|---|
| **Code** | [`src/insights/paths.ts`](../../src/insights/paths.ts) (`computePaths`, `describeVariant`, `mostCommonPath`, `stepTallies`) |
| **Page** | [`src/app/insights/page.tsx`](../../src/app/insights/page.tsx), [`WorkedPathsTable.tsx`](../../src/components/insights/WorkedPathsTable.tsx), [`PathsCanvas.tsx`](../../src/components/insights/PathsCanvas.tsx) |
| **Route** | [`src/app/api/insights/paths/route.ts`](../../src/app/api/insights/paths/route.ts) |
| **Demo** | [`scripts/demo-sections/paths.ts`](../../scripts/demo-sections/paths.ts) |
| **Types** | `PathVariant`, `FlowEdge`, `PathsReport` in [`src/core/types.ts`](../../src/core/types.ts) |
| **Tests** | [`tests/insights/paths.test.ts`](../../tests/insights/paths.test.ts), [`tests/insights/paths.page.test.ts`](../../tests/insights/paths.page.test.ts), [`tests/insights/register.routes.test.ts`](../../tests/insights/register.routes.test.ts) |

## What it shows

- **Summary tiles:** number of path variants; the most common path among closed claims as "k of n" (and how many
  other paths tie with it); declared flows taken as "k of n"; the number of observed step orders the charter does not
  declare.
- **Path variants table** (captioned): one row per variant with a one-line reading of the path, the path as an ordered
  list of step tokens, claims as "k of n", the median cycle time of its closed claims, the outcome mix, a rework
  marker, and whether the order is declared by the charter. Every marker is text plus a glyph; colour only reinforces it.
  Each row can be opened to list the claims on that path as links to their claim files (the first 20; the API
  returns every id).
- **Directly-follows overlay:** the charter's swimlanes with a count on every flow.
  - solid line with a number: a declared flow and how many times it was taken (thicker = more often);
  - dotted line marked `0`: a declared flow that was never taken;
  - dashed arc marked `! n`: an order that was observed but is not declared by the charter (a self-loop is drawn as
    a small loop above the step).
- **Text equivalent of the diagram** (captioned table): every declared flow and every observed pair with its traversal
  count, a status in words (`Declared, taken` / `Declared, never taken` / `Observed, not declared by the charter`) and
  the charter's guard text. Nothing is available only in the drawing.
- **Synthetic banner** whenever the store holds the Proving Cohort, and a small-sample note below 30 claims.
- **API:** `GET /api/insights/paths`. **Demo:** a table of variants and the list of undeclared and untaken flows.

## How it is computed

`computePaths(log, charter)` is pure: no clock, no I/O. Events are read per case in `seq` order.

### Variants

A variant is the ordered list of a case's **completed** activities, repeats kept, written as tokens and joined with `>`:

| Token | Meaning |
|---|---|
| `verify` | the step completed |
| `human_review:auto` | the review gate was completed by the straight-through policy |
| `human_review:human` | the review gate was completed by a person |
| `…+info` | one or more information requests preceded that gate decision |
| `human_review+info` | information was requested and the gate has not been decided yet |
| `payment~` | the step was skipped (for example on a denial) |
| `(open)` | last token of a claim that has not closed |

- **The gate tag comes from who completed the gate**, not from the grade's routing and not from whether the claim
  waited. Straight-through is a property of the gate token, not a separate edge, so straight-through and human-gate
  claims never share a variant but walk the same edges.
- **Information requests collapse to one marker.** Three requests and one request give the same variant, so loop
  counts do not fragment the table.
- **Open claims form their own variants.** The `(open)` token keeps work in progress apart from finished runs, even
  when a claim that had closed is reopened by a payout reversal and has completed the same steps as a finished one.
  Each claim is in exactly one variant, and the variant counts add up to the number of claims.
- **Per variant:** `cases`, `caseIds`, `closedCases`, `outcomes` (approved / denied / no decision yet), `reworkCases`
  (claims in which some step completed more than once, the same definition conformance checking uses), `declared`
  (every consecutive pair of completed steps is an edge of the charter) and `medianCycleMs`.
- **Median cycle time** is taken over closed claims only: the time from a claim's first event to its last, median by
  nearest rank (for an even count, the lower of the two middle values; no interpolation). Open variants have `null`.
- **Order of the table:** claims descending, then finished variants before open ones, then key.
- **Most common path** is the closed-run variant with the most claims. When several tie, the page says how many tie
  and badges none of them.

### Directly-follows

For each case, consecutive pairs of completed events are counted; skipped steps are excluded, as in the per-claim
charter overlay. `count` is the number of traversals over all claims (a rework claim that walks an edge twice counts
twice). Each pair is then set-compared with `charter.edges`:

- `edges`: every observed pair with `declared: true` or `false`;
- `untraversed`: every charter edge that no claim walked.

A failed attempt that is retried once is not rework and adds no edge, because the step completed once. A payout that
is returned after the claim closed and then re-issued completes `payment`, `crm_settle` and `compliance_close` a second
time: that is a rework variant with an undeclared back-edge `compliance_close → payment`. If `payment` completes twice
with no other step completing in between (a posted payout returned before settlement ran), the pair is an undeclared
self-loop `payment → payment`.

### Rendering

`PathsCanvas` is a server component with no client JavaScript. It reuses the charter diagram's geometry
(`computeCharterLayout`, `roundedPath`, `GEOMETRY`), so a step sits where it sits on the Process Charter page; the
charter canvas itself is not modified. Undeclared arcs run through the node-free margins and gutters, so they never
cross a step card. A pair that names a step the charter does not have cannot be drawn and appears only in the text
table. Shares go through the shared `ShareText`: "k of n" always, and a percentage only from 30 cases.

## What it cannot tell you

- **This is not process discovery.** The order of steps is fixed by the orchestrator. Finding that the graph matches
  the charter is the expected conformance result, not an insight about how work "really" flows.
- **"Declared" ignores edge guards.** A pair is declared when the charter has an edge between the two steps. The page
  does not evaluate the guard (`decision = denied`, for example), so an approved claim whose payment was skipped still
  shows a declared order. Guard and control violations are the job of conformance checking on the claim page.
- **Small samples.** With the five demo claims every variant holds one or two claims. Shares are printed as "k of n";
  a percentage appears only at n ≥ 30. "Most common path" is a count, not a recommendation, and the page never
  describes a path as the right one.
- **Cycle time is clock-dependent.** Timestamps come from the injected clock. A run that finishes inside one clock tick
  shows as `< 1 s`, and in the Proving Cohort waiting times are scripted. Automated processing time is not measured
  here at all (see the Dwell and Rework Assay).
- **Rework means repeated completion.** Retries after a failed attempt, and waits at the gate, are not counted as
  rework on this page.
- **Degraded cases** (rebuilt from `run.trace`, see the Trace Register) have no start events and may be attributed
  less precisely; they still fall into exactly one variant.
- **Synthetic cohort.** When the banner is shown, reviewer decisions, delays and payout reversals are authored. The
  variants then demonstrate the measurement; they are not findings about a real operation.
- **Positioning.** Variants and directly-follows graphs are standard process-mining techniques, applied here to agent
  runs. They are not presented as a mirror of any vendor product feature.

## Tests

`tests/insights/paths.test.ts` uses crafted event logs: straight-through and human-gate claims never share a variant;
a denial shows `payment~` and the declared denied edge; one and three information requests give one variant; an
unanswered request marks the open case; a payout reversal gives a rework variant with an undeclared back-edge, a
re-issue before settlement gives an undeclared self-loop, and a single retried failure is not rework; every case is in
exactly one variant and counts sum to `caseCount`; a reopened claim does not rejoin finished runs; the median is by
nearest rank over closed cases only; undeclared pairs are returned with `declared: false`. The five demo scenarios are
then played through the real pipeline: two variants before any review, five after the scripted reviews, every observed
pair declared. The demo section's output is checked for counts, no percentage and no judgmental wording.

`tests/insights/paths.page.test.ts` renders `/insights` to static markup over a seeded store: the captioned variant
table, the diagram's text equivalent, the non-colour cues for flows never taken and for undeclared orders (after a real
payout reversal), the honesty copy, the synthetic banner when the facade reports a cohort, a degraded claim with a
hostile id, and the 30-case rule for percentages.

## API

Rows for the endpoint summary:

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | [`/api/insights/paths`](#get-apiinsightspaths) | open | Worked Paths: variants and directly-follows counts against the active charter |

### GET /api/insights/paths

Execution variants and directly-follows counts computed from the Trace Register and set-compared with the active
charter's edges. Shares are returned as counts (`cases` of `caseCount`); a caller should add a percentage only from 30
cases. `cohort` is the Proving Cohort status, so a client can label synthetic data.

**200** `{ "charterVersion": string, "cohort": CohortStatus, "register": { cases, events, closedCases, ledgerBackedCases, degradedCases, synthetic: { hits, n }, charterVersions, firstAt?, lastAt? }, "paths": PathsReport }`,
where `PathsReport` is `{ caseCount, closedCaseCount, variants: PathVariant[], edges: FlowEdge[], untraversed: { from, to }[] }`
([types](../../src/core/types.ts)).

```bash
curl -s "$BASE/api/insights/paths" | jq '.paths | {caseCount, variants: [.variants[] | {key, cases, declared}], undeclared: [.edges[] | select(.declared | not)]}'
```

## Source confidence

- Process discovery (directly-follows graph and variants): **primary_source**. In a code-orchestrated run the graph
  mostly mirrors the charter; the page says this is a conformance result, not a discovery.
- Positioning as a complement to process mining and task mining: **press_or_analyst**. Worked Paths is a
  process-mining capability over Meridian's own governed record, not a vendor-product feature.
