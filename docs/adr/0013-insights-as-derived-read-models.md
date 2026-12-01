# ADR 0013 — Process Insights are derived read models over the claim store and the ledger

- **Status:** Accepted
- **Applies to:** Meridian v0.1.0 (proof of concept), Process Insights
- **Related:** [ADR 0004](0004-hash-chained-audit-ledger.md) · [ADR 0005](0005-governed-process-charter-and-calibration-log.md) · [ADR 0012](0012-nextjs-vercel-cron-json-store.md) · [ADR 0014](0014-synthetic-proving-cohort.md) · [ARCHITECTURE.md § 9](../ARCHITECTURE.md#9-process-insights) · [docs/insights/](../insights/README.md)

## Context

The Assayer grades each claim against the Process Charter, and the Calibration Log turns reviewer corrections into amendments
([ADR 0005](0005-governed-process-charter-and-calibration-log.md)). That is per claim. A governance lead also needs to see the
process as a whole:

- which paths claims actually take, and where they leave the charter;
- where claims wait, which steps repeat, and which kinds of claim are over-represented among overrides, breaches and rework;
- what a proposed threshold change would have done to the claims already decided;
- what changed between two charter versions, who accepted each change, and how the claims graded under each compare;
- the charter as documents a person can adopt, and a check that it is well-formed.

Everything these views need is already recorded. The claim file holds the grades (with the charter version applied), the
routing, the review and the decision. The hash-chained ledger ([ADR 0004](0004-hash-chained-audit-ledger.md)) holds every step
start, completion, wait, skip, failure, reopening and information request, in a total order (`seq`). The `charters` collection
keeps every published version as a snapshot.

Two facts about that record shape the design. The orchestrator runs on an injected clock, so in the demo and in tests many events
share a timestamp and automated steps record 0 ms; only the ledger sequence orders events reliably. And `run.trace` alone is not
enough: an information-request loop reaches only the ledger (`review.info_requested`), never the trace.

## Decision

1. **Every insight is a read model derived on request, never stored and never authoritative.** The Trace Register, Worked Paths,
   the Dwell and Rework Assay, Deviation Drivers, the Charter Redline, Version Cohorts, the Charter Dossier, the Fineness Check,
   Hallmarks and Step Warrants are pure functions of claims, ledger events and charter snapshots
   ([`src/insights/`](../../src/insights)). Each route or page reads the store (`listClaims`, `listAudit`, `getCharter`,
   `getCharterVersion`, …) and calls the function. When a view and the ledger disagree, the ledger is right.
2. **The event log is built from the ledger and ordered by ledger sequence only.** `buildEventLog` maps one step-level ledger row
   to one `TraceEvent` (`step.started` → start, `step.completed` → complete, `step.waiting` → suspend, `step.skipped` → skip,
   `step.failed` → fail, `step.reopened` → reopen, `review.info_requested` → info_request), one case per claim, sorted by `seq`.
   Timestamps are used for differences, never for order. A claim with no step rows in the ledger is rebuilt from `run.trace`,
   flagged `ledgerBacked: false` and listed in `degradedCaseIds`, never merged silently.
3. **Every other view starts from that log or from the snapshots.** Paths, dwell, drivers and version cohorts read the log; the
   redline, dossier, fineness and hallmarks read the charter versions and the amendments; the Proving Run reads the claims and the
   snapshot of the version each claim was graded under.
4. **The few writes are explicit, separate and audited.** A proving run (`proving_runs`), a Sourcebook document or drafting run
   (`sources`, `drafting_runs`), a proposed amendment (impact study or Sourcebook), the `charter.dossier.published` event and the
   cohort seeder. None of them changes a claim. None of them changes the charter: it changes only when a person accepts an
   amendment through `resolveAmendment`, as before.
5. **Module rules keep the read models honest.** Modules under `src/insights` never import `@/core/runtime`, the
   `@/agents/assayer` barrel or `@/agents/registry` (the runtime imports them); they receive `InsightDeps`
   ([`src/insights/deps.ts`](../../src/insights/deps.ts)) as an argument. Pure functions read no clock: anything that evaluates
   open regulatory clocks takes an explicit `asOf` (Deviation Drivers; the route passes the latest of the server clock, the cohort's
   simulated end and the last ledger event). Writers use `deps.now()` and pass `ts` on every append.
6. **Rates are counts.** Shares are `{ hits, n }`; a percentage is printed only from n = 30 (`MIN_RATE_N`), a driver row with fewer
   than 5 claims on a side is anecdotal, and Version Cohorts say `insufficient_data` below 30 graded claims per version.
7. **Exchange formats are generated, not stored.** The Trace Register exports as XES; the Dossier generates Markdown, BPMN 2.0 XML
   and canonical JSON from a charter version. The same store gives the same bytes.

## Consequences

**Positive**

- One source of truth. A view cannot drift from the record it describes, because it is recomputed from that record; there is no
  second copy to reconcile, back-fill or migrate.
- Ledger integrity carries over. The event log inherits the hash chain's ordering, and `verifyLedger()` still covers everything
  the views are built from.
- Views can be added or corrected without a data migration. When the correctness review found that the register summary listed
  charter versions in text order (1.10.0 before 1.2.0) and that dwell pooled a frozen clock's 0 ms with live durations, the fixes
  applied to all existing history at once.
- The functions are pure, so they are tested on hand-built logs without a store. The correctness review also compared paths and
  dwell with naive reference implementations over 400 random logs (a one-off check, not part of the test suite).

**Negative**

- **Every view is recomputed on every request.** A route reads the whole claim collection and the whole ledger, then builds the
  log. That is O(claims + events) per request, fine at demo volume and wrong for a production book of business.
- **Seeding is quadratic, which caps the synthetic cohort near 70 claims.** Every ledger append reads and sorts the whole audit
  collection to find the head and then rewrites the whole `audit.json` file ([ADR 0012](0012-nextjs-vercel-cron-json-store.md)).
  `npm run cohort` (the 70-claim Proving Cohort, then every insights section) ends with 3,285 ledger events, and seeding took 49.4
  seconds on 2026-12-01; a larger cohort grows roughly with the square of its size, and the API route may exceed a serverless time
  limit ([ADR 0014](0014-synthetic-proving-cohort.md)).
  This was not "fixed" inside the ledger as part of this work.
- A code-orchestrated run differs only by retries, skips, reopenings and gate loops, so Worked Paths mostly mirrors the charter:
  it is a conformance result, not a discovery.
- On the injected clock automated step durations are 0 ms, so processing time is reported as not measured, and the review gate's
  dwell is queue plus handling (reviewer pick-up time is not recorded).
- XES and BPMN are checked structurally by tests, not validated against the official schemas (no XML parser dependency).

## Alternatives considered

| Option | Why not |
|---|---|
| A separate analytics store (an event table or a cube) fed from the ledger | A second copy that can disagree with the ledger, needs a feed, a back-fill and migrations, and is a new dependency in a POC that must run offline from a clone. At this volume recomputing is fast enough; in production the ledger would move to Postgres ([ADR 0012](0012-nextjs-vercel-cron-json-store.md)) and the same functions could run over indexed queries or materialized views |
| Build the event log from `run.trace` | The trace records only how each step attempt ended. Information-request loops and reopenings are in the ledger only, so the trace yields too few path shapes |
| Order events by timestamp | Timestamps tie on the injected clock; ledger `seq` is total and tamper-evident |
| Store each computed view (paths, dwell, drivers) when a claim closes | Stale as soon as a definition is corrected, and wrong for claims that are still open; it would also make the views look authoritative |
| Read the wall clock inside the analytics | Demo and cohort history is dated after the wall clock, so open clocks would be misreported; `asOf` is explicit instead |

## Code references

- [`src/insights/event-log.ts`](../../src/insights/event-log.ts): `buildEventLog`, `summarizeEventLog`, `LIFECYCLE_BY_ACTION`; [`src/insights/xes.ts`](../../src/insights/xes.ts): `toXes`
- [`src/insights/paths.ts`](../../src/insights/paths.ts): `computePaths`; [`src/insights/dwell.ts`](../../src/insights/dwell.ts): `computeDwell`, `dwellCaveats`; [`src/insights/drivers.ts`](../../src/insights/drivers.ts): `analyseDrivers`, `driversAsOf`
- [`src/insights/redline.ts`](../../src/insights/redline.ts): `diffCharters`; [`src/insights/version-cohorts.ts`](../../src/insights/version-cohorts.ts): `compareVersionCohorts`; [`src/insights/versions.ts`](../../src/insights/versions.ts): `listCharterVersions`, `compareVersions`
- [`src/insights/dossier/`](../../src/insights/dossier), [`src/insights/fineness.ts`](../../src/insights/fineness.ts), [`src/insights/hallmarks.ts`](../../src/insights/hallmarks.ts), [`src/insights/warrants.ts`](../../src/insights/warrants.ts)
- [`src/insights/deps.ts`](../../src/insights/deps.ts): `InsightDeps`; [`src/insights/format.ts`](../../src/insights/format.ts): `formatShare`, `MIN_RATE_N`, `insightsAsOf`
- [`src/core/ledger.ts`](../../src/core/ledger.ts): `append`, `head` (the per-append cost); [`src/core/db.ts`](../../src/core/db.ts): `CollectionName`
- Routes: [`src/app/api/insights/`](../../src/app/api/insights), [`src/app/api/charter/`](../../src/app/api/charter) ([API.md](../API.md#process-insights))
- Tests: `tests/insights/event-log.test.ts`, `tests/insights/paths.test.ts`, `tests/insights/dwell.test.ts`, `tests/insights/drivers.test.ts`, `tests/insights/review-correctness.analytics.test.ts`, [`tests/e2e/insights.test.ts`](../../tests/e2e/insights.test.ts)
