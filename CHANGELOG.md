# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

#### Audit of the live showcase
A page-by-page audit of the deployed read-only showcase, as a visitor sees it, found figures that were wrong or did not
say what they counted, refusals that did not explain themselves, a read that wrote to the ledger, and a cohort that
denied claims before the duty it cited could lapse. Each code fix has a regression test; the full suite was 2,467 tests
in 104 files when the audit closed (2,541 in 107 after the code review below).
- **§7B-extended decision clocks no longer read as overdue.** A §7A decision clock that a timely §7B "more time" notice
  had extended was still judged by its 21-day date outside the engine: the home headline, `/review`, the `/claims` SLA
  column and the claim file showed it as "Overdue by N days", and the ops check listed it as past due. `nextDeadline`
  (`src/lib/claims-view.ts`), the review-queue order (`src/core/runtime.ts`) and `slaBacklogCheck` now skip an open
  extended decision clock while the extension holds (a lapsed one counts again; see the code review below), so its
  45-day status-letter clock is the next deadline, as in the compliance evaluation. The claim file reads "Extended by
  §7B notice on <date> · 45-day status letters govern", and a decision made after the 21-day date under the extension
  reads "Met · extended by §7B notice on <date>". A breached clock still counts. The Assayer's roster monogram is AS
  (was CG).
- **Home and AI Ops figures say what they count.** Straight-through has one definition on both pages: the decided
  claims the straight-through policy decided, out of all decided claims (`straightThroughOfDecided`), shown with its
  counts ("19 of 47 decided claims" on the cohort, "—" when nothing is decided). AI Ops used to show a share of routed
  claims. `DashboardMetrics` gains `straightThroughClaims` and `decidedClaims`, and `AiQualitySummary` gains
  `quality.decided`. The Offline evaluation card names the split the gate scores (dev), says its case count spans all
  splits (with a per-split breakdown) and says which split the failing cases are in (all 3 are holdout cases in the
  shipped report). The home feed is titled Latest activity, and cohort events on a simulated clock ahead of the wall
  clock show their date instead of "just now" (`ActivityFeed` gains an `absolute` prop). The ledger tile formats its
  event count with a thousands separator. The review callout says who the queued claims are waiting on ("4 claims
  waiting for a human decision · 19 waiting on information from the claimant" on the cohort, where it read "23 claims
  waiting for a human decision"; `queueTitle` in `src/lib/claims-view.ts`), and the Claims tile hint splits "with a
  reviewer" from "awaiting the claimant".
- **`/regulatory` states the routing limits in force.** Its four-eyes row printed the operator setting ($5,000) while the
  showcase routes under Process Charter v1.1.0 ($2,500). It now prints the stricter of the two for each threshold and,
  where they differ, names the charter version and the operator setting. The `/insights` banner labels its routing as
  the operator setting used while seeding. The `/charter` conformance heatmap counts handler attempts, so its columns
  read Attempts and Per attempt. The Version Cohorts caveat says the two cohorts can differ in claim mix.
- **A refused action explains itself, and an anonymous read never writes.** `callApi` (`src/lib/api-client.ts`) words
  the admin guard's 401 (an admin session is needed) and its 503 `admin_token_not_configured` (by the `reason` it now
  carries: read-only for `production`; set `MERIDIAN_ADMIN_TOKEN` and sign in for `live_integrations`, which a local run
  with live integrations gets) for the person at the button; the API's JSON, codes and headers are otherwise unchanged.
  On a production deployment, `GET /api/ops/check` with no stored report answers `{ report: null, fresh: false }`
  instead of running a check that stored a report and appended an `ops.check` event; outside production it still runs a
  first one. The `/integrations` empty states are true on the showcase, and the mock Vercel adapter's deployment list is
  labelled simulated. The read-only notice names the simulated clock's "today", and `/audit` says that cohort events
  carry the simulated clock, one tick a day at 12:00 UTC, so their order is the ledger sequence. Page titles read Review
  Queue and Audit Ledger, "Assayer" is capitalised where it names the agent, the meta description no longer reads "a
  assayer" (Open Graph tags added), and the notice's fallback repository link uses the repository's current name.
- **A re-issued payment says it replaces the returned one.** After the bank returned a posted payout and it was
  re-issued, the claimant got a second "Payment sent" letter that never mentioned the return. The re-issued payout's
  letter is now titled "Payment re-sent" and names the returned payment's reference and return date, saying this payment
  replaces it. Letters with no returned earlier payout are unchanged.
- **Information requests ask for the proof of loss they list.** A letter that listed a signed, sworn proof of loss for a
  claim that already counted one on file also said "We have your signed proof of loss on file. Thank you — no action
  needed." It now lists the form as wanted whenever the letter asks for it.
- **New compliance finding `DENIAL_BEFORE_DUTY_LAPSED`** (warning, `CTRL-DENIAL-PROVISION`). It fires on a denial that
  rests on the Duties After Loss condition (reason code `DUTIES_AFTER_LOSS`, or a provision that names the condition)
  when no written request reached the claimant before it (a claim-file notation does not count), or when it came 60
  calendar days or fewer after the first request (the code review below counts from the request that named the sworn
  proof of loss and adds the Personal Auto Policy and third-party cases). It is a warning because the file cannot show
  whether another duty lapsed: like other warnings it takes 5 points off the final grade's compliance dimension and does
  not fail attestation. The hand-built suspicious-theft scenario (request on day 0, denial on day 61) raises none.
- **The Proving Cohort no longer denies for unmet duties.** A referral the scripted reviewer did not clear was denied
  under Duties After Loss, inside a cohort whose whole simulated span is shorter than the 60 days the condition gives
  the insured. It now gets an information request (reason code `DUTIES_AFTER_LOSS_REQUEST`) and waits, `info_requested`,
  while the daily sweep sends its §7B status letters; a cleared referral is approved as before. The generator's draws
  are unchanged, and every claim verification did not refer for investigation keeps its earlier outcome (pinned by a
  test). The banner counts decisions and information requests separately and lists the waiting referrals;
  `cohort.seeded` gains `awaitingInformation`. Seed 7 then gave (before in brackets; the code review below moves several
  of these): 49 scripted reviews, 29 decisions and 20 information requests (58 reviews, 11 requests); 11 denials (29, 18
  of them under Duties After Loss); 48 closed and 22 open claims, 18 of them waiting for requested information, the
  oldest request 45 days old (66 and 4); straight-through 19 of 48 decided claims (19 of 66); human–agent agreement 24
  of 29 (42 of 47); gate dwell median 3.0 days and 90th percentile 22.0 days over 29 decided waits (21.0 days over 47);
  Trace Register 1,300 events (1,453); 3,285 ledger events from `npm run cohort` and 3,280 in the showcase snapshot
  (3,592 and 3,587). No `DENIAL_BEFORE_DUTY_LAPSED` finding fires in the cohort.
- **Docs.** `SECURITY.md` and `CODE_OF_CONDUCT.md` no longer carry placeholder contact addresses: security reports go
  through GitHub's private vulnerability reporting, otherwise through the owner's GitHub profile, and conduct reports go
  to the owner the same way. The README documentation table counts 16 ADRs. `MERIDIAN_PUBLIC_BASE_URL` is marked reserved
  (parsed into the config, read by no code) in `docs/DEPLOY_VERCEL.md` and `.env.example`, and the README no longer
  recommends setting it. The cohort figures, the API reference, the agent cards and ADRs 0013, 0014 and 0016 now
  describe the behaviour above.

#### Independent code review of the audit fixes
An independent code review of the audit's fixes, by two reviewers, found a lapsed §7B extension still shown and graded
as valid, a duties check counting from the wrong letter, letters that contradicted verification about the proof of loss,
a refusal worded for the wrong reason, and a third-party claimant approved and paid under the insured's first-party
coverage. Each fix has a regression test; the full suite is 2,541 tests in 107 files, and `npm run eval:ci` passes.
- **A lapsed §7B extension reads as overdue everywhere.** The claim clock list, the claim's tone, the review-queue
  order, the home headline and the ops SLA check treated any decision clock with `extendedAt` as validly extended, while
  the compliance evaluation voids the extension once a status letter is missed or late (`DECISION_OVERDUE` /
  `DECISION_LATE`). `src/core/regulatory.ts` now exports the one judgment both sides use: `missedStatusCycles` (moved
  from the compliance evaluation), `extensionLapse`, `extensionHolds` and `runningClocks`. The claim file reads
  "Extension lapsed (status letter cycle N missed)" with its countdown, and a decision made after the due date under a
  lapsed extension reads "Decided N days after the due date · extension lapsed (…)" in the danger tone, not "Met ·
  extended"; the ops item notes the lapse. The Assayer judges it the same way (`clockOutstandingBreach`, the timeliness
  dimension): under a lapsed extension a pending clock past its 21-day date is a critical SLA breach (−40 timeliness)
  and a decision made after that date a warning (−25), each naming the missed cycle; a valid extension still reads "the
  45-day status-letter cadence governs". The cohort has no lapsed extension, and its grades are unchanged.
- **`DENIAL_BEFORE_DUTY_LAPSED` counts from the request that named the proof of loss.** On HO-3/HO-4 the 60 days now run
  from the first delivered acknowledgment or information request whose itemized list named the signed, sworn proof of
  loss, not from the first request of any kind; the blank forms every letter links do not count. The Personal Auto
  Policy's duties condition fixes no period, and when no request named a proof of loss, or a signed one came with the
  claim, the 60-day duty does not apply: such a denial is always flagged for a reviewer to confirm, and the detail says
  whether `REASONABLE_TIME_DAYS` (30 days after the first written request, a Meridian control setting, not policy text)
  had run. A duties denial against a third-party claimant is always flagged: the insured's duties condition does not
  bind them. Severity stays warning, and the suspicious-theft scenario still raises none.
- **Cohort information requests no longer ask for a second proof of loss.** The scripted reviewer asked for "A signed,
  sworn proof of loss" on every referral it did not clear, so claimants who had sent one with their FNOL, or whose
  estimate and photos count as one, were asked again after the acknowledgment said it was on file. It now reads the
  claim file and asks for documents that support the amount instead; a letter that lists a proof of loss while one is on
  file asks for a new or corrected one and promises no fresh 21 days. A third-party claimant gets a liability request
  (reason code `THIRD_PARTY_INFO_REQUEST`): a written statement of how the accident happened and who was involved, plus
  intake's gaps or the damage documents not on file, never a proof of loss. The planted-effects line no longer justifies
  every waiting referral with the 60 days an insured has to send a proof of loss; it breaks them down from the claim
  files. Amount documents on a collision or water claim are no longer explained as proof that the claimant owned the
  items (`whyNeeded`).
- **Letters read the proof of loss as verification does.** Acknowledgments go out before verification, so about 30
  cohort claims whose repair estimate and photos count as proofs of loss were told to complete, sign and return a proof
  of loss and promised 21 days from its receipt, while verification started the §7A clock at the notice of loss. Every
  letter now applies verification's `proofOfLossComplete` (`proofOfLossBasis` in `templates.ts`): those claimants are
  told the estimate and photos serve as the proof of loss and get the 21 days from receiving them. A third-party
  claimant's acknowledgment and status letter no longer use first-party proof-of-loss wording or refer to "your policy";
  the acknowledgment gives what a claim against our insured needs instead. A homeowners or renters insured asked for a
  signed, sworn proof of loss is told the Duties After Loss condition's 60 days and the date they end, the same date in
  every letter and in the compliance check; Personal Auto Policy claimants and third parties are not.
- **A refused action is worded for why the token is required.** `callApi` worded every 503 `admin_token_not_configured`
  as a read-only deployment, which is false on a local run with live integrations and no `MERIDIAN_ADMIN_TOKEN`, where
  setting the token is the fix. The 503 body now carries `reason` (`adminTokenRequiredReason`): `production`, which wins
  when both apply, or `live_integrations`. The dashboard keeps the read-only wording for `production` and says to set
  `MERIDIAN_ADMIN_TOKEN` and sign in on Integrations & Ops for `live_integrations`. `POST /api/admin/session` with no
  token configured no longer says every action is allowed outside local POC mode: on a production deployment or with
  live integrations it answers that actions are refused and carries the same `reason`. The ops check no longer calls a
  local run with live integrations a deployment.
- **A third-party claimant is no longer paid under the insured's first-party coverage.** Verification referred a
  third-party claim but still recorded the insured's Collision arithmetic as the recommended payout ($3,400 − $500 =
  $2,900), the review gate accepted an approval of it, the payment agent paid the third party, and the Proving Cohort's
  scripted reviewer approved CLM-2026-000018 for $2,900 with an acceptance letter about "your deductible". The synthetic
  policies carry no liability coverage, so this proof of concept cannot settle a third-party liability claim.
  Verification now records $0 (payout and reserve) with the reason, keeping the insured's arithmetic in the breakdown
  for reference; the review gate refuses approve and adjust on a third-party claim (`THIRD_PARTY_PAYMENT_REFUSAL`; deny
  and request information stay allowed), and the review form disables both with the same message before submit; the
  Assayer reconciles $0 and flags a first-party amount on a third party's claim as payout math; and the cohort never
  clears such a referral. CLM-2026-000018, one of the three planted late reviews, now gets its information request after
  its decision due date: its decision clock stays breached and the claim waits, `info_requested`. SLA breaches stay 3 of
  70.
- **Seed 7 now gives** (before in brackets): 28 decisions and 21 information requests (29, 20); 12 approved by a
  reviewer (13); 47 closed and 23 open claims (48, 22), 19 of them waiting for requested information (18): 15 homeowners
  or renters insureds, 6 of them asked for a sworn proof of loss, 2 Personal Auto Policy insureds and 2 third-party
  claimants (1); straight-through 19 of 47 decided claims (19 of 48); human–agent agreement 23 of 28 (24 of 29), with
  reviewer overrides 5 of 28 (5 of 29); total paid $125,320 over 36 payouts ($128,220 over 37); gate dwell median 2.0
  days and 90th percentile 21.0 days over 28 decided waits (3.0, 22.0 and 29); v1.0.0 reviewer agreement 11 of 14 (12 of
  15); Trace Register 1,292 events (1,300); 3,263 ledger events from `npm run cohort` (3,285) and 3,258 in the showcase
  snapshot (3,280). The proving runs, the version cohorts' straight-through counts, rework, SLA breaches and the dossier
  are unchanged.
- **Eval reports regenerated.** `evals/reports/latest.json` and `latest.md` were regenerated on the current engine.
  Apart from run dates and latencies, the only change is the `auto-third-party-claimant` observation's recommended
  payout, now $0.00 (was $2,900.00); its payout label is `null`, so no payout check scores it, and every metric and
  check result is unchanged: dev 29 of 29, all splits 52 of 55, the same three holdout misses. The latest-run table in
  `docs/EVALS.md` now matches the report's fraud-signal recall row (holdout 6 of 7, all 16 of 17; it read 6 of 6 and 16
  of 16).
- **Docs.** The compliance, verification, comms, assayer, payment, intake and ops agent cards, ADRs 0006, 0009, 0010,
  0012, 0013, 0014 and 0016, `docs/API.md`, `docs/ARCHITECTURE.md`, `docs/DATA_MODEL.md`, `docs/DEPLOY_VERCEL.md`,
  `docs/AI_GOVERNANCE.md`, `docs/CASE_STUDY.md`, `docs/EVALS.md`, the Proving Cohort doc and the README describe the
  behaviour and figures above.

#### Process Insights correctness review
- **Stale threshold amendments are refused at acceptance (409).** Two threshold amendments could each be a valid
  tightening when filed, for example a $5,000 limit lowered to $2,500 in one and to $1,000 in the other. Once the
  stricter one had been accepted, accepting the other still went through: it loosened the routing in force (from
  $1,000 back to $2,500) and wrote a changelog entry naming the wrong previous value. `resolveAmendment` now calls
  `assertThresholdStillTightens` against the charter as it stands. A stale amendment gets a `ConflictError` (409),
  nothing changes, and it stays proposed for a person to reject. This applies to every threshold amendment, whatever
  its origin. Regression test: `tests/insights/stale-threshold-amendment.test.ts`.

### Added

#### Process Insights (`src/insights/`, `/insights`)
Read models over the claim store, the audit ledger and the charter versions, plus three governance tools. Index:
[docs/insights/README.md](docs/insights/README.md). Only the Sourcebook adds an LLM task, and it has a deterministic
simulation like every other task.
- **Proving Cohort** (`src/insights/cohort/`): seeds about 70 synthetic FNOLs (the development-split evaluation inputs
  and the demo scenarios, two waves) through the real pipeline on a simulated clock, with scripted reviewers, a daily
  SLA sweep and one impact-study amendment accepted between the waves. Every planted effect (late reviews, payout
  reversals, claims left open, referrals waiting for requested information, betterment adjustments) is listed in a banner on every `/insights` page. Holdout cases
  are excluded by test, and seeding refuses to run while any integration is live.
- **Trace Register** (`event-log.ts`, `xes.ts`): the ledger as a process-mining event log, one case per claim, ordered
  by ledger sequence, downloadable as JSON or XES. The XES is structurally tested, not schema-validated.
- **Worked Paths** (`paths.ts`): path variants and the charter's flows with traversal counts, plus step orders the
  charter does not declare. Shares print as "k of n", with a percentage only from 30 claims.
- **Dwell and Rework Assay with Deviation Drivers** (`dwell.ts`, `drivers.ts`): waiting time per step, review-gate
  dwell (queue plus handling), self-loops, loops and rework; single-attribute rate differences with an
  anecdotal/indicative support label. Automated processing time is reported as not measured on a simulated clock.
- **Proving Run** (`proving-run.ts`, `proving-actions.ts`): replays past routing under a proposed amendment or an
  ad-hoc what-if on one of the three governed thresholds, with a reproduction check (baseline mismatches are excluded
  and counted). A what-if can be filed as a tighten-only `AMD-WIF.<KEY>-<nnn>` amendment, and acceptance cites the
  run in the ledger.
- **Charter Redline and Version Cohorts** (`redline.ts`, `version-cohorts.ts`, `versions.ts`): word-level diffs
  between charter versions, each change attributed to its accepted amendment and resolver; claims graded under each
  version side by side, with the verdict "insufficient data" below 30 claims a cohort.
- **Charter Dossier** (`dossier/`): a Markdown procedure, BPMN 2.0 XML and canonical JSON generated from a charter
  version with no model call, each carrying the canonical hash, plus an audited publication record holding the file
  hashes.
- **Fineness Check, Hallmarks and Step Warrants** (`fineness.ts`, `hallmarks.ts`, `warrants.ts`,
  `control-coverage.ts`): 15 well-formedness checks shown individually (no score) that stamp the Dossier draft or
  final; a provenance line per control (origin, since-version, verifier, authority, replayed or declared-only); a
  derived decision mode per step, pinned by behaviour tests.
- **Sourcebook** (`sourcebook/`): pasted documents (no upload) drafted into findings by one audited LLM task,
  `charter.draft_from_source`, simulated by a labelled rule-based extractor. Code verifies every finding in both modes:
  the quotation must be in the document, every number in the statement must be in the quotation, a regulatory
  reference is attached only from the registry and never taken from the model, the text is screened, duplicates and
  bounds are checked, and prompt injection is detected. A
  person files a control finding as a proposed `AMD-SRC.<STEP>-<nnn>` amendment, and it can only ever add a declared
  control.
- **Pages:** `/insights`, `/insights/dwell`, `/insights/proving`, `/insights/versions`, `/insights/dossier`,
  `/insights/sourcebook`, a Process Insights link in the sidebar, and a proving-run block on every amendment on
  `/charter`.
- **Routes (20, every POST admin-guarded):** `GET /api/insights/{cohort,paths,event-log,dwell,drivers}`;
  `POST /api/demo/cohort`; `GET /api/charter/{versions,diff,export,fineness,hallmarks}`;
  `GET|POST /api/charter/proving-runs`; `POST /api/charter/amendments/[id]/proving-run`;
  `POST /api/charter/impact-amendments`; `POST /api/charter/dossier/publish`; `GET|POST /api/sourcebook/sources`;
  `POST /api/sourcebook/samples`; `POST /api/sourcebook/sources/[id]/draft`; `GET /api/sourcebook/drafts`;
  `POST /api/sourcebook/drafts/[id]/findings/[findingId]/file`.
- **Facade:** 15 `MeridianService` methods (cohort, proving runs, impact amendments, routing in force, charter
  versions, dossier publication, Sourcebook) that call into `src/insights` through `InsightDeps`.
- **Audit actions:** `cohort.seeded`, `charter.proving_run.completed`, `charter.amendment.proving_cited`,
  `charter.dossier.published`, `sourcebook.source.added` and `sourcebook.draft.completed`. Their details hold ids,
  hashes and counts only.
- **`npm run cohort`** (`scripts/cohort.ts`, flags `--seed`, `--waves`, `--sample`, `--no-sections`, `--export`):
  resets the data dir, seeds the cohort and prints every insights section. It exits 1 on any seeding error, failing
  section or broken ledger.
- **Demo sections** (`scripts/demo-sections/`): `npm run demo` now runs Sourcebook, Worked Paths, Dwell and Drivers,
  Proving Run (it files and accepts one impact-study amendment), Redline and Dossier over the demo history, then
  verifies the ledger again. `--no-insights` skips them and `--export=<dir>` writes the event log and dossier files.
- **Tests:** 1,269 tests in 43 files: `tests/insights/` (1,200 in 39 files, including a type-identity pin of the
  shared contract in `contract-types.test.ts`), `tests/e2e/insights.test.ts` (8) and three red-team files (61:
  `dossier-escaping`, `sourcebook-injection`, `insights-sourcebook-hardening`). The full suite was 2,402 tests in 97
  files at that point.
- **Docs:** one document per feature in `docs/insights/` and an index; ADRs 0013 (insights as derived read models
  over the ledger), 0014 (the synthetic Proving Cohort and its limits) and 0015 (the Sourcebook: grounded drafting
  with code-side verification).

#### Public showcase on Vercel (ADR 0016)
A production deployment is now a populated, read-only public showcase instead of an empty dashboard.
- **Deploy-time snapshot** (`scripts/build-showcase.ts`, `npm run vercel-build`, pinned in `vercel.json`): in a throwaway
  store, with the simulated LLM and mock integrations forced, it seeds the Proving Cohort, drafts both Sourcebook
  samples, files one control finding that is not a deadline, records a proving run on an open amendment and a
  measurable what-if on the straight-through limit, verifies the ledger, and writes the collection files plus a manifest
  (sizes, sha256, ledger head) to `showcase/` (gitignored). About a minute locally (about three on Vercel's build
  machine) and 10 MB; it exits 1, failing the deployment, on any seeding error or a ledger that does not verify.
  `npm run build` is unchanged.
- **Hydration on first use** (`src/core/showcase.ts`, called by `getMeridian()`): copies the snapshot into an empty data
  dir before the store opens. It never overwrites data, checks every file against the manifest first, renames staged
  files into place, and uses an exclusive marker so concurrent cold starts copy once and a reset store stays empty.
  The copied ledger is the same chain and verifies. `MERIDIAN_SHOWCASE=off` opts out; `MERIDIAN_SHOWCASE_DIR` moves it.
  `next.config.ts` ships `showcase/**` with every server route.
- **Read-only notice** (`src/components/ShowcaseNotice.tsx`): on a production deployment, visitors without an admin
  session see that the site is a read-only demo on synthetic data, that actions need an admin session, and a link to
  the README quick start. Admin-session visitors do not see it.
- **Tests:** `tests/core/showcase.test.ts` (build output, hydration, never-overwrite, once per dir, opt-out, tampered
  snapshot, four concurrent cold starts, the cron sweep on a fresh and on an aged hydrated store, `getMeridian()` wiring),
  `tests/ui/showcase.smoke.test.ts` (notice visibility; every page renders over a hydrated store) and
  `tests/ui/display-clock.test.ts`: 31 tests at the time; the full suite was then 2,427 tests in 100 files.
- **Docs:** `docs/DEPLOY_VERCEL.md` § 14 "Public showcase", ADR 0016, README "Going live", `.env.example`.

### Changed
- **Synthetic dates read on the cohort's clock.** The Command Center, claims list, review queue and claim file measured
  every relative date from the wall clock, so forward-dated cohort claims read "received in 34 days" and "due in
  50 days". A synthetic claim, and its ledger events, now read against the cohort's simulated clock
  (`src/lib/display-clock.ts`, using `insightsAsOf`); a claim filed through the app still reads against the wall clock.
  `ActivityFeed` takes `nowFor(event)` instead of `now`.
- **Amendment origins.** `AmendmentSource` gains `impact_study` (Proving Run what-ifs) and `sourcebook` (filed
  findings), four members in all. The `/charter` amendment list labels each origin from a `Record`, so a new origin
  without a label is a compile error. Amendment ids with a dot segment (`AMD-WIF.…`, `AMD-SRC.…`) never match a
  reason code, so reviewer corrections cannot merge into them.
- **Amendment fields.** `CharterAmendment` gains optional `provingRunId` (the run that informed an impact-study
  amendment) and `provenance` (for a Sourcebook amendment: source id, title and SHA-256, drafting run, finding,
  quotation and character offsets).
- **Collections.** Three new store collections, `proving_runs`, `sources` and `drafting_runs`, all removed by
  `reset()`. `reset()` now iterates a `Record<CollectionName, true>`, so a future collection cannot be left out. The
  cohort marker is the `meta` document `cohort:current`.
- **Governance vocabulary.** The governance agent and its artifacts use an original vocabulary: the **Assayer** agent
  (`assayer-agent`, `src/agents/assayer/`), the governed **Process Charter**, the **Calibration Log** and **charter
  amendments** (`AMD-<CODE>-<nnn>`). Routes moved to `/charter`, `/api/charter`, `/api/charter/amendments/[id]` and
  `/api/calibration`; audit actions are `charter.amendment.*`, `charter.version.bumped` and `calibration.recorded`.
  `GET /api/charter` now returns `{ charter, amendments }`.
- **Umber design system.** The dashboard, claimant letters, app icon and social card use the Umber palette (umber and
  camel on white and pale slate, with a matching dark theme), Montserrat headings over Roboto text (self-hosted, SIL
  OFL 1.1), uppercase tracked UI labels, hairline rules instead of shadows, one 4px corner, and buttons that invert on
  hover. Status colours (success, warning, danger, info) are an app addition in the same earthy family.
- Screenshots, walkthrough GIF/MP4 and social preview regenerated in the new design.

## [0.1.0] - 2026-11-29

First public proof of concept: an agentic insurance-claims adjudication platform that runs end to end offline. The
LLM runs as a deterministic simulation and every integration uses an in-process mock. With credentials and an
explicit opt-in, the same code calls Claude and live Stripe, Salesforce, Resend and Vercel APIs.

### Added

#### Core runtime (`src/core/`)
- **Domain contracts** for policies, FNOL submissions, agent outputs, the Process Charter, grades, the Calibration Log,
  payments, CRM links, communications, compliance state, workflow runs and audit events (`types.ts`, `agent.ts`,
  `service.ts`). Money is integer cents and timestamps are ISO-8601.
- **Orchestrator** that executes the Process Charter step by step. It holds a per-claim mutex, persists after every step,
  records an execution trace and per-step state (attempts, mode, timings, summary, error), turns exceptions into
  retryable `failed` steps, and stops at the human gate.
- **Claim factory** with Zod-validated FNOL intake (narrative ≤ 20,000 characters, bounded estimates) and sequential
  `CLM-YYYY-NNNNNN` ids.
- **Human-in-the-loop gate:**
  - Reviewers can approve, adjust (within the matched coverage limit), deny (a policy provision is required, per
    MDL-902 §7A) or request information.
  - The gate re-checks the straight-through limits independently of the grade (defense in depth).
  - Routing mode `always_human` disables straight-through entirely.
- **LLM client for Claude:**
  - Structured outputs (`beta.messages.parse` with Zod schemas, plus a second validation pass).
  - Explicit effort per task and prompt-cached system prompts.
  - Server-side refusal fallback, on by default.
  - Model taken from `ANTHROPIC_MODEL`, or discovered via the Models API.
  - A simulated mode, and audited fallback reasons (refusal, max tokens, unparseable or invalid output, API error,
    model discovery failure).
- **Regulatory engine** for NAIC MDL-902:
  - Profiles: the model text by default, plus illustrative Delaware and Kentucky business-day profiles flagged
    `needs_legal_review`.
  - Calendar and business-day counting.
  - Clocks: `ack_15d` (§6A), `decision_21d` (§7A, opened at complete proofs of loss), and a recurring `status_45d`
    (§7B).
  - Jurisdiction rebasing once intake resolves the policy.
- **Audit ledger:** append-only and SHA-256 hash-chained over canonical JSON, with `verify()` detecting edits,
  deletions and reordering. Appends are serialized, there is one ledger per database, and details are PII-minimized
  on write.
- **Runtime and service facade:**
  - Claims lifecycle, review queue sorted by SLA urgency, and governance views.
  - An SLA sweep that sends due §7B status letters and records breaches.
  - Payout webhook application with monotonic status transitions.
  - Integration status that reports missing env names, never values.
  - Dashboard metrics: straight-through rate, average grade, human–agent agreement, SLA met rate, total paid and
    ledger integrity.
- JSON document store (local `.data/`, or `/tmp` on Vercel) and a synthetic policy repository.

#### Agents (`src/agents/`)
- **Submission (intake) agent:** structured extraction from FNOL narratives. It resolves the policy by number,
  holder email or name, normalizes loss types and lists concrete missing information.
- **Verification agent:** deterministic coverage rules (in force at the date of loss, coverage by peril, exclusions,
  limit and deductible math) and document checks. Its fraud and duplicate signals include early loss after inception,
  theft without a police report, claim frequency, no forced entry, high value without receipts, amount mismatch and
  duplicate open claims. The LLM supplies judgment and rationale but can only escalate approve → investigate.
- **Assayer agent:**
  - The governed **Process Charter** v1.0.0: 10 steps, 10 edges and 15 controls with MDL-902 references.
  - Token-replay-style conformance checking.
  - Six-dimension weighted grading (A–F), where the LLM may only deduct up to 15 points, and routing.
  - The **Calibration Log**, which compares human and agent decisions.
  - **Charter amendments**, merged by reason code. When a human accepts one, the charter gets a minor version bump, a
    changelog entry and audit events, and routing in force becomes the stricter of config and map.
  - Charter overlays and the conformance heatmap.
- **Communications agent:** plain-language letter templates for acknowledgment (§6A/§6D), information request,
  §7B status update, acceptance and denial (§7A, quoting the provision relied on) and payment confirmation. An
  optional LLM-written opening is screened in code. When there is no email on file, a dated claim-file notation is
  recorded instead.
- **Compliance agent:** pure MDL-902 control evaluation with findings mapped to charter controls, ledger verification,
  per-claim attestation (head hash, event count, pass/fail), final grade, and an examiner-ready audit pack
  (`meridian.audit-pack/v1`, with letter fingerprints instead of bodies).
- **Stripe payment agent:** disburses approved claims on Stripe Global Payouts (v2 Outbound Payments) with the
  idempotency key `<claimId>:payout:v1`, then polls status and sends a payment confirmation.
- **Salesforce FSC agent:** idempotent external-id upserts of Account, InsurancePolicy, Claim, ClaimParticipant,
  ClaimItem, ClaimCoverage and ClaimPaymentSummary, using describe-driven field mapping that drops and reports
  unknown fields.
- **Vercel ops agent:** platform health checks (ledger, data dir, integration and LLM modes, SLA backlog, stuck
  claims, environment sanity), preview and production deployments (production is gated on a recent passing ops
  check) and the scheduled compliance sweep.
- Agent roster and step registry (`src/agents/registry.ts`).

#### Integrations (`src/integrations/`)
- **Stripe:** an in-process Global Payouts simulator (recipient, payout method, OutboundPayment lifecycle,
  idempotent replay, deterministic failure hook), and a live adapter for `/v2/money_management/outbound_payments`.
- **Salesforce:** an in-process FSC org seeded from the sample policies, and a live adapter (OAuth client
  credentials, sObject REST, describe cache, SOQL builder).
- **Email:** a local outbox, and a Resend adapter with a redirect-all safety switch.
- **Vercel:** simulated deployments, and the live REST deployments API.

#### Dashboard and API (`src/app/`)
- Pages:
  - Command Center (KPIs, agent roster, activity feed).
  - Claims list and FNOL form.
  - Claim file (step rail, charter overlay, intake, verification, grades, human review, letters, payment, FSC records,
    compliance, audit events, audit-pack download).
  - Human review queue.
  - Assayer (Process Charter, conformance heatmap, Calibration Log, proposals, changelog).
  - Audit ledger.
  - Integrations & Ops.
  - Regulatory controls.
- **AI Operations page** (`/ai-ops`) and `GET /api/ai/telemetry`. LLM telemetry is computed from the ledger's
  `llm.generate` events (`src/core/telemetry.ts`): mode mix, fallback rate by category, latency percentiles and token
  usage per agent and task, an optional cost estimate when prices are configured, and AI-quality signals.
- JSON API covering claims, review, audit pack, review queue, audit and verification, map and proposals, decisions,
  communications, integrations, metrics, AI telemetry, admin session, SLA sweep, demo seed/reset, ops
  check/deploy/deployments, the Vercel Cron endpoint and the Stripe webhook.
- `vercel.json` with a daily cron (`0 13 * * *`) for `/api/cron/sla-sweep`.

#### Tooling
- `npm run demo`: five scenarios end to end with scripted human reviews, a time-travel §7B sweep and ledger
  verification. It exits non-zero on a ledger failure or a missed path.
- `npm run sla:sweep` (with `--as-of` time travel) and `npm run ledger:verify`.
- Synthetic data: 5 sample policies (auto, homeowners, renters; TX, CO, FL, KY, DE) and 5 demo scenarios.
- Vitest suite: unit, integration and end-to-end tests over every scenario, including ledger tamper detection, plus
  an adversarial red-team suite (`tests/redteam/`).
- Evaluation harness: a labeled synthetic FNOL dataset (`evals/datasets/fnol-golden.ts`) and scoring library
  (`evals/lib/`), run with `npm run eval`. `npm run eval:ci` gates on thresholds, and `npm run check` runs typecheck,
  tests and the eval gate together.
- CI workflow (Node 22): `npm ci`, typecheck, test and build, fully offline.

### Security
- **Mock-by-default integrations.** A live adapter requires both its credentials and an explicit opt-in via
  `MERIDIAN_LIVE_INTEGRATIONS`.
- **Prompt-injection guardrails** (`src/core/guardrails.ts`). Claimant text is fenced as untrusted data in LLM
  prompts. A deterministic high-severity `PROMPT_INJECTION_ATTEMPT` signal forces human review. Model-written letter
  text passes an outbound screen.
- **Model authority limited in code.** Payouts, coverage, deadlines and routing are deterministic. Model output is
  schema-validated and clamped. No denial without a human-cited provision. Straight-through only for low-value,
  clean claims.
- **Tamper-evident, PII-minimized audit ledger:** emails masked, free-text and bank fields redacted, strings capped.
- **Admin token guard** for mutating routes (bearer or cookie, timing-safe comparison).
- **Cron endpoint auth** with `CRON_SECRET` (constant-time comparison; production fails closed without a secret).
- **Stripe webhooks:** HMAC-SHA256 signature verification with timestamp tolerance; rejected while live without a
  secret. Payout status can only move forward.
- **Injection and XSS:** SOQL string-literal escaping and identifier validation. HTML-escaped letter templates,
  rendered in sandboxed iframes (`sandbox=""`).
- **Secret redaction** in live-adapter error messages. Request bodies capped at 256 KB.

### Docs
- `README.md`: quick start, agent crew, demo scenarios, going live, regulatory model.
- `docs/ARCHITECTURE.md`: component view, Process Charter, HITL and Calibration Log, compliance, AI usage, integration
  adapters, known limitations.
- `docs/BUILD_SPEC.md`: the module contracts the system was built against.
- `docs/adr/`: twelve architecture decision records (MADR) with an index.
- `docs/DEPLOY_VERCEL.md`: deployment guide.
- `docs/AI_GOVERNANCE.md`: mapping to an insurer's AI governance program (NAIC AI Model Bulletin themes,
  an MDL-902 controls matrix, and the model risk lifecycle).
- `docs/CASE_STUDY.md`: case study with real numbers from the demo run.
- `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, issue and pull request templates, Dependabot configuration.

[Unreleased]: #unreleased
[0.1.0]: #010---2026-11-29
