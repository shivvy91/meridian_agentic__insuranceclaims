# Process Insights

> **Proof of concept · synthetic data · not legal advice.** The figures these views print come from offline runs on a
> simulated clock with scripted reviewers. They show that the measurements work. They are not findings about claims,
> adjusters or the agents.

Process Insights is a set of views over Meridian's own governed record: the claim files, the hash-chained audit
ledger, the Process Charter's versions, the amendments and the Calibration Log. It applies standard process-mining
measurements to the agents' runs (an event log, path variants, waiting time, rework). It also adds three governance
tools: a replay of past routing before anyone accepts a change, documents generated from a charter version, and a
Sourcebook that drafts findings from a pasted document and checks every quotation in code. The analytics are derived
read models and never write a claim. A charter changes only when a named person accepts an amendment through the
existing route.

## The nine features

| Feature | What it shows | Page | Doc |
|---|---|---|---|
| **Proving Cohort** | About 70 synthetic FNOLs run through the real pipeline with scripted reviewers, so the other views have more than five claims. A banner lists every planted effect | Banner on every `/insights` page; loader on `/insights`; `npm run cohort` | [proving-cohort.md](proving-cohort.md) |
| **Trace Register** | The audit ledger as an event log, one case per claim and one event per step-level ledger row, downloadable as XES or JSON | `/insights` (top strip) | [trace-register.md](trace-register.md) |
| **Worked Paths** | Path variants and the charter's flows with a traversal count on each, plus any step order the charter does not declare | `/insights` | [worked-paths.md](worked-paths.md) |
| **Dwell and Rework Assay**, with **Deviation Drivers** | Waiting time per step, review-gate dwell, self-loops and rework; then, one attribute at a time, where an outcome is over-represented | `/insights/dwell` | [dwell-and-rework.md](dwell-and-rework.md) |
| **Proving Run** | A replay of past routing under a proposed threshold change: which straight-through claims would have waited for a person | `/insights/proving`; each amendment on `/charter` | [proving-run.md](proving-run.md) |
| **Charter Redline** and **Version Cohorts** | A word-level diff between two charter versions, each change tied to its amendment and the person who accepted it; then the claims graded under each version side by side | `/insights/versions` | [charter-redline.md](charter-redline.md) |
| **Charter Dossier** | A Markdown procedure, a BPMN 2.0 XML diagram and canonical JSON generated from a charter version, with their hashes and an audited publication record | `/insights/dossier` | [charter-dossier.md](charter-dossier.md) |
| **Fineness Check**, **Hallmarks** and **Step Warrants** | 15 well-formedness checks shown one by one (no score), a provenance line per control, and who may decide each step as the code is wired today | `/insights/dossier` | [fineness-and-hallmarks.md](fineness-and-hallmarks.md) |
| **Sourcebook** | Findings drafted from a pasted document, each quotation verified against the text in code; a person files one as a proposed amendment, and another decision accepts it | `/insights/sourcebook` | [sourcebook.md](sourcebook.md) |

Only the Sourcebook adds an LLM task (`charter.draft_from_source`). Like every other task, it has a deterministic
simulation, here a rule-based extractor that the page labels as such. Everything else is computed in code from the
store and the ledger.

## How to see it

```bash
npm run demo                                    # the five demo claims, then every insights section over that history
MERIDIAN_DATA_DIR=$(mktemp -d) npm run cohort   # resets that store, seeds the ~70-claim Proving Cohort (about a minute),
                                                # then prints the cohort summary and every insights section
npm run dev                                     # http://localhost:3000/insights
```

- `npm run demo` resets its data directory unless you pass `--keep`. `--no-insights` skips the insights sections, and
  `--export=<dir>` writes the event log and the dossier files.
- `npm run cohort` accepts `-- --seed=7 --waves=2 --sample=N --no-sections --export=<dir>`. It exits 1 on a refused
  or failed seeding, any seeding error, a failing section or a ledger that does not verify.
- The pages read the store that `npm run dev` uses (`MERIDIAN_DATA_DIR`, default `.data/`). To see the cohort there,
  run `npm run cohort` against that directory, or use **Load the Proving Cohort** on `/insights`. The button is
  admin-only, works only while every integration is mock, wipes the store first, and can exceed a serverless time
  limit.
- Without a cohort, the same pages render over whatever claims are on file. Shares print as counts, with a
  small-sample note.

| Page | Features |
|---|---|
| `/insights` | Trace Register, Worked Paths, the Proving Cohort loader |
| `/insights/dwell` | Dwell and Rework Assay, Deviation Drivers |
| `/insights/proving` | Proving Run (what-if form, run history, filing as an impact-study amendment); the proving run per amendment is on `/charter` |
| `/insights/versions` | Charter Redline, Version Cohorts |
| `/insights/dossier` | Charter Dossier, Fineness Check, Hallmarks, Step Warrants |
| `/insights/sourcebook` | Sourcebook |

The 20 API routes (5 under `/api/insights`, 9 new under `/api/charter`, 5 under `/api/sourcebook` and
`POST /api/demo/cohort`) are documented in the "API" section of each feature doc and in [API.md](../API.md). Every
POST is admin-guarded like the existing mutating routes.

## What this does and does not mirror

The table compares Meridian with what a research sweep found about commercial process-intelligence tooling and the
process-mining field. The **Sources** column says how strongly the sources support that the capability exists. It
does not say whether the capability works well anywhere.

- **Documented by a vendor:** product documentation describes it. Where the vendor itself calls the feature preview
  or roadmap, the row says so.
- **Press or analysts:** reported by trade press or analysts, not found in product documentation.
- **Vendor claim only:** announced in a launch blog or an executive post, with no documentation and no description
  of how it works.
- **General industry practice:** established in the process-mining literature or an open standard, not tied to one
  product.

The research behind this table was read as **search-result excerpts, not full pages**, because direct fetches were
blocked. Nothing in it should be quoted verbatim, and a source should be re-checked before anyone cites it.

**No source showed commercial tooling grading or conformance-checking individual agent runs.** Meridian does both on
every claim. The Assayer replays each run against the charter and grades it, and that predates Process Insights. It is
Meridian's own design, not a mirror of a vendor feature.

### Knowledge capture and design-time documents

| Capability | Sources | Meridian |
|---|---|---|
| Building the process model from several kinds of source (procedures, transcripts, diagrams, recordings) | Documented by a vendor (one sweep); press or analysts (another) | **Partial.** The Sourcebook takes pasted text only. There is no file upload, no recording and no parsing of PDF, Word or diagram files |
| Capturing process knowledge from text into a model | General industry practice | **Partial.** Text yields drafted findings with verified quotations. A finding reaches the charter only as an amendment a person accepts; the model is never edited from text directly |
| Conversational discovery interview that produces a confirmed current-state model | Documented by a vendor (one sweep); press or analysts (another) | **Not built.** There is no interview agent |
| Narrated screen recording as process evidence | Documented by a vendor | **Not built** |
| Routing open questions to teammates, who accept or reject answers | Documented by a vendor | **Not built.** The Sourcebook records open questions as findings, but nothing routes them to people |
| Structured process model: steps, roles, systems, rules, exceptions, metrics | Documented by a vendor | **Has it.** Charter steps, lanes, agents, controls and conditional flows. The Dossier renders them as a procedure with a code-catalogued exception-path section |
| Future-state design with an automation mode per step | Documented by a vendor | **Partial.** Step Warrants derive a mode per step from today's wiring and pin it with a behaviour test. There is no to-be designer |
| Staged design workflow with mandatory confirmation gates | Documented by a vendor | **Not built.** The only confirmation gate is a person accepting or rejecting an amendment |
| Readiness and document-quality checklist | Documented by a vendor | **Has it.** The Fineness Check runs 15 checks and shows each one, never a score. It stamps the Dossier draft or final |
| Design documents generated from the confirmed model | Documented by a vendor | **Has it.** The Charter Dossier: a Markdown procedure and canonical JSON. The header says the charter, not the file, is the source |
| Publishing and export, including a BPMN diagram | Documented by a vendor | **Partial.** Download routes and an audited publication record carrying file hashes. There is no external repository |
| Hand-off to coding agents that build the orchestrated case | Press or analysts | **Not built.** The files are machine-readable, but nothing builds from them |
| Designing around existing automations | Documented by a vendor | **Not built.** Not applicable to a single-process proof of concept |
| Prebuilt, expert-attested process library with benchmarks | Documented by a vendor (existence only; contents thinly sourced) | **Not built.** It would mean inventing library content and benchmarks |

### Governance of the process model

| Capability | Sources | Meridian |
|---|---|---|
| Decision record of human-versus-agent judgment calls | Documented by a vendor, as preview or roadmap; also press or analysts | **Has it.** The Calibration Log and the hash-chained ledger. Every grade records the charter version applied, and the Trace Register exports the record as an event log |
| Human corrections fed back as proposed changes that an owner approves or rejects | Documented by a vendor, as preview or roadmap; also press or analysts | **Has it.** Charter amendments. A Proving Run adds replay evidence before the decision and is cited in the ledger at acceptance |
| Replay of past cases against a proposed change | Vendor claim only | **Has it, for routing only.** The Proving Run says which claims would have waited for a person, not what that person would have decided |
| Human approval gate with a named owner, where the AI drafts and never approves | Press or analysts | **Has it.** Accepting an amendment requires a named person. The Sourcebook adds a second human step, filing, before that |
| Per-fact provenance and verifier | Vendor claim only | **Has it.** Hallmarks give each control's origin, since-version, verifier, authority and evidence count, and never invent a verifier. A Sourcebook amendment carries the document hash, drafting run, finding, quotation and character offsets |
| Versioned, owned process model with named rule owners | Documented by a vendor | **Partial.** Versions, a changelog and the person who accepted each amendment. Baseline controls show as unattested, and there is no owner field per rule |
| Version history with restore, with documents kept consistent with the model | Press or analysts | **Partial.** The version list, the Redline, and documents regenerated from any version. There is no restore: a rollback would be a new amendment |
| Machine-checkable business rules with owner and version | Press or analysts | **Partial.** 9 of the 15 baseline controls are replayed by the conformance check. Every control is labelled replayed or declared-only |
| Rule induction from repeated human exceptions | Press or analysts (a single outlet) | **Partial.** Repeated corrections with one reason code merge into one amendment with an evidence count. The proposed change comes from a fixed template per reason code; it is not learned |
| Explicit agent authority boundary (with a business ontology) | Vendor claim only | **Partial.** The human gate and code-owned numbers are the boundary, and Step Warrants label it per step. There is no ontology layer |
| Human-in-the-loop production with a bar on consequential agent actions | Press or analysts | **Has it.** Risk-based routing to the human gate. Payment cannot run without a recorded decision |
| Runtime policy checks and guardrails for agents | Documented by a vendor (availability unclear) | **Has it, inside each claim.** Conformance replay, clamped model deductions and the routing gate. Known gap: an unreadable active charter is silently replaced by the default. The Fineness Check detects an at-rest edit, but the pipeline does not fail closed |
| Centrally enforced agent governance, redaction and data controls | Documented by a vendor | **Partial analogue.** The admin guard, untrusted-text fencing, ledger detail sanitisation and mock-by-default integrations. This is not a policy administration layer |
| Governance inherited from the platform | Documented by a vendor | **Not applicable.** It is platform packaging |
| Continuous model maintenance from runtime insight | Vendor claim only | **Partial.** Version Cohorts set behaviour before and after a version beside the proving-run prediction. Nothing maintains the model automatically |
| Governed approval, publication and versioning of process models | General industry practice | **Has it.** Acceptance publishes the next minor version with a changelog entry, and the Fineness Check runs on the hypothetical charter before acceptance |
| Process model repair from observed behaviour | General industry practice | **Has it, human-approved only.** Amendments are the repair path. Nothing repairs the model automatically, by design |

### Process mining and agent operations

| Capability | Sources | Meridian |
|---|---|---|
| Process-intelligence tooling positioned as a complement to process and task mining | Press or analysts | **Has it.** The Trace Register, Worked Paths and the Dwell and Rework Assay are standard process-mining techniques over the same governed record |
| Event log capture and exchange (XES) | General industry practice (open standard) | **Has it.** The Trace Register as JSON and XES, structurally tested but not validated against the schema |
| Process mining applied to AI-agent execution traces | General industry practice (weakest of the set: the main paper is vendor-authored) | **Has it.** Events come from the agents' step rows in the ledger, with resource and execution mode on each |
| Process discovery: directly-follows graph and variants | General industry practice | **Has it.** Worked Paths. Because the steps are orchestrated in code, the graph mostly mirrors the charter, and the page calls that a conformance result rather than a discovery |
| Conformance checking | General industry practice | **Has it** (it predates Process Insights). Replay against the charter, the heatmap and the per-claim overlay |
| Performance, cycle-time and bottleneck analysis | General industry practice | **Partial.** Waiting time is measured. Automated processing time is not measured on a simulated clock, and at the gate queue time cannot be separated from handling time |
| Rework and loop detection | General industry practice | **Has it.** Self-loops, loops and rework claims per step |
| Driver analysis | General industry practice | **Partial.** Single-attribute rate differences with support labels. There is no significance test, and a row is never called a cause |
| What-if simulation and impact analysis | General industry practice | **Partial.** A routing replay for the three governed thresholds. It is not a discrete-event simulation and has no resource or arrival model |
| Process model interchange in BPMN 2.0 XML | General industry practice (open standard) | **Has it, with limits.** Lanes, service and user tasks, one exclusive gateway, annotations and diagram coordinates. The diagram is descriptive, not executable, and structurally tested rather than schema-validated |
| Concept drift detection (the process changing over time) | General industry practice | **Partial.** Version Cohorts compare two charter-version cohorts. There is no change-point test, and below 30 claims a cohort the verdict is "insufficient data" |
| Provenance vocabulary for derived knowledge (W3C PROV) | General industry practice (no source links it to process models) | **Partial.** Hallmarks borrow the vocabulary in documentation only; nothing is serialised |
| Agent evaluation metrics and post-deployment monitoring | General industry practice | **Has it** (it predates Process Insights). Six-dimension grading, the AI Operations page and the CI-gated eval set |
| Decision logic as DMN tables, and decision mining | General industry practice | **Not built.** The routing rules are printed as a plain table in the Dossier |
| Object-centric event data (OCEL 2.0) | General industry practice (not ratified by a formal standards body) | **Not built.** One case id per claim is enough here |
| Predictive monitoring of running cases | General industry practice | **Not built.** 70 synthetic cases cannot honestly support a prediction |
| Standard telemetry schema for agent runs (OpenTelemetry generative-AI conventions) | General industry practice (conventions still in development) | **Not built.** There is no collector, and XES is the single exchange format |
| Organizational mining (handover of work) | General industry practice | **Not built.** Agents in a fixed order give a trivial handover graph |

## Why it is built this way

- [ADR 0013](../adr/0013-insights-as-derived-read-models.md): insights are derived read models over the ledger.
- [ADR 0014](../adr/0014-synthetic-proving-cohort.md): the synthetic Proving Cohort and its limits.
- [ADR 0015](../adr/0015-sourcebook-grounded-drafting.md): the Sourcebook, grounded drafting with code-side verification.

## Limits that apply to all of it

- **A synthetic cohort with authored reviewer behaviour.** The Proving Cohort replays development-split evaluation
  inputs and the demo scenarios. Reviewer decisions, delays, late reviews, payout reversals and the open claims are
  scripted and listed in the banner. Wave B repeats wave A's inputs, so a before-and-after comparison agrees with a
  proving-run prediction by construction. Holdout evaluation cases are excluded by test.
- **Counts, not percentages, under 30.** Shares print as "k of n", and a percentage appears only from 30 claims.
  Driver rows with fewer than 5 claims on a side are "anecdotal". A version comparison needs 30 graded claims in each
  cohort, and below that it reports "insufficient data".
- **BPMN and XES are structurally tested, not schema-validated.** There is no XML parser among the dependencies, and
  the schema host was not reachable. Open a file in a modeler or a mining tool before calling it interoperable.
- **Declared-only controls.** 6 of the 15 baseline controls, and every control added by an amendment, have no
  evaluator. Accepting an `add_control` amendment, including one from the Sourcebook, changes the document, not the
  checks. "Declared-only" means no conformance evaluator reports a deviation against the control; some of these
  controls describe behaviour the code does implement, such as the payout arithmetic and the idempotency key.
- **Replay is of routing, not of human decisions.** A Proving Run says which claims would have waited for a person,
  not what the person would have decided. It reads today's claim file and assumes the operator routing config has
  not changed since grading. Claims whose stored routing does not reproduce are excluded and counted as baseline
  mismatches.
- **Stale threshold amendments are refused.** Governed thresholds only tighten, and acceptance re-checks that against
  the charter in force. If a stricter value has been accepted since an amendment was filed, accepting it is refused
  with 409, and the amendment stays proposed for a person to reject.
