<div align="center">

<img src="src/app/icon.svg" width="72" height="72" alt="Meridian logo" />

# Meridian

**Agentic insurance-claims adjudication — AI agents executing a governed process, graded on every run, with humans in the loop and a tamper-evident audit trail.**

[![Live demo](https://img.shields.io/badge/live_demo-read--only_showcase-000000?logo=vercel)](https://meridian-agentic-insuranceclaims.vercel.app)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)
![Next.js](https://img.shields.io/badge/Next.js-16-000000?logo=nextdotjs)
![Claude API](https://img.shields.io/badge/Claude_API-structured_outputs-d97757)
![Tests](https://img.shields.io/badge/tests-2%2C541_passing-2ea44f)
![Evals](https://img.shields.io/badge/evals-55_labeled_cases%2C_CI--gated-2ea44f)
![Red team](https://img.shields.io/badge/red--team-264_attacks_%26_abuse_tests-8250df)
![License](https://img.shields.io/badge/license-MIT-blue)

<img src="docs/media/walkthrough.gif" width="880" alt="Walkthrough: load demo claims, review queue, Process Charter overlay, human adjusts a payout, Stripe payout and letters, the Process Charter, verified audit ledger" />

<sub>Proof of concept · synthetic data · not legal advice. Independent project, not affiliated with or endorsed by UiPath, Salesforce, Stripe, Vercel, the NAIC or Anthropic. Concepts, names, code and design are original.</sub>

</div>

---

## What it does

A first notice of loss arrives. Eight agents and a human gate take it to a paid — or properly denied — claim:

```mermaid
flowchart LR
  FNOL([FNOL]) --> I[Submission agent<br/><sub>AI · extract & resolve policy</sub>]
  I --> C1[Salesforce FSC agent<br/><sub>open system-of-record</sub>]
  C1 --> A[Comms agent<br/><sub>§6A/§6D acknowledgment</sub>]
  A --> V[Verification agent<br/><sub>AI · coverage, fraud, payout</sub>]
  V --> G{Assayer<br/><sub>grade & route</sub>}
  G -- straight-through --> D
  G -- needs a person --> H[[Human review<br/><sub>approve · adjust · deny · request info</sub>]]
  H --> D[Comms agent<br/><sub>§7A written decision</sub>]
  D -- approved --> P[Stripe agent<br/><sub>Global Payouts v2</sub>]
  D -- denied --> C2
  P --> C2[Salesforce FSC agent<br/><sub>settle records</sub>]
  C2 --> X[Compliance agent<br/><sub>attest · final grade</sub>]
  X --> L[(Hash-chained<br/>audit ledger)]
```

Every step is recorded in a SHA-256 hash-chained ledger. The **Assayer** replays each claim's execution trace
against a governed, versioned **Process Charter**, grades it on six dimensions, decides whether a human must review it, and
turns human corrections into **charter amendments** through a **Calibration Log**. A daily **Vercel Cron** sweep
enforces NAIC Model Regulation 902 timeliness (15-day acknowledgment, 21-day decision, 45-day status letters).

## Process Insights

**Process Insights** (`/insights`) applies standard process-mining measurements to the agents' own runs, read from the
hash-chained ledger: an event log, path variants, waiting time, rework and driver analysis. It also adds governance
tools: replaying past routing before anyone accepts a charter change, generating the procedure and BPMN from any
charter version, and drafting charter controls from pasted documents, with every quotation checked against the
document in code.

| Feature | What it shows |
|---|---|
| **Proving Cohort** | ~70 synthetic claims through the real pipeline with scripted reviewers; every planted effect listed in a banner |
| **Trace Register** | The ledger as an event log, one case per claim, exported as XES or JSON |
| **Worked Paths** | Path variants and traversal counts on the charter's flows, plus undeclared step orders |
| **Dwell and Rework Assay** | Waiting time per step, review-gate dwell, rework; Deviation Drivers one attribute at a time |
| **Proving Run** | Which straight-through claims a proposed threshold would have sent to a person, before anyone accepts it |
| **Charter Redline and Version Cohorts** | Diffs between charter versions tied to the person who accepted each change; claims per version side by side |
| **Charter Dossier** | Markdown procedure, BPMN 2.0 XML and canonical JSON generated from a charter version, with hashes |
| **Fineness Check, Hallmarks, Step Warrants** | 15 well-formedness checks (no score), provenance per control, who decides each step |
| **Sourcebook** | Findings drafted from a pasted document, each quotation verified in code; a person files one as an amendment |

```bash
npm run cohort     # resets the local store, seeds ~70 synthetic claims (about a minute), prints every insights section
npm run dev        # http://localhost:3000/insights
```

Six new pages and 20 new API routes. The cohort's reviewer behaviour is authored, so these views demonstrate the
measurements; they are not findings. Shares print as "k of n", with a percentage only from 30 claims. No source in
the research showed commercial process-intelligence tooling grading or conformance-checking individual agent runs,
which Meridian does on every claim. What this mirrors and what it does not, with source confidence:
[docs/insights](docs/insights/README.md).

<img src="docs/media/insights-walkthrough.gif" width="880" alt="Process Insights tour on the synthetic Proving Cohort: worked paths, dwell and rework, a what-if proving run at a $1,250 straight-through limit, the charter redline and version cohorts, the generated dossier, and Sourcebook findings with verified quotations" />

| Worked Paths | Proving Run |
|---|---|
| ![Worked Paths](docs/media/screenshots/insights-paths.jpg) | ![Proving Run](docs/media/screenshots/insights-proving.jpg) |
| **Sourcebook** | **Charter Dossier** |
| ![Sourcebook](docs/media/screenshots/insights-sourcebook.jpg) | ![Charter Dossier](docs/media/screenshots/insights-dossier.jpg) |
| **Dwell and Rework Assay** | **Charter Redline and Version Cohorts** |
| ![Dwell and Rework](docs/media/screenshots/insights-dwell.jpg) | ![Versions](docs/media/screenshots/insights-versions.jpg) |

## What this repo demonstrates

| Skill | Evidence |
|---|---|
| **Production LLM integration** | Anthropic SDK structured outputs with Zod schemas, explicit effort per task, prompt-cached system prompts, server-side refusal fallback, model from env/Models API (nothing hard-coded) — [`src/core/llm.ts`](src/core/llm.ts), [ADR 0011](docs/adr/0011-model-configuration-effort-refusal-fallback.md) |
| **Safe agent design** | "Code owns the numbers": the model supplies judgment and prose, never amounts — a fully compromised model still pays exactly the contract amount — [ADR 0002](docs/adr/0002-structured-outputs-code-owns-the-numbers.md), [`tests/redteam/`](tests/redteam) |
| **Evaluation discipline** | 55 labeled FNOL cases, CI-gated thresholds, baseline → eval-driven fixes → **blind challenge set** with honestly reported misses — [docs/EVALS.md](docs/EVALS.md) |
| **Adversarial testing** | Prompt injection through the real pipeline, malicious-model simulation, model-failure modes, XSS, PII, SOQL injection, webhook spoofing, injection through Sourcebook documents, escaping in BPMN and Markdown exports — [docs/SAFETY.md](docs/SAFETY.md) |
| **AI governance** | Governed Process Charter, conformance grading, human-in-the-loop with defense-in-depth routing, calibration log, attestation; mapped to the NAIC AI Model Bulletin — [docs/AI_GOVERNANCE.md](docs/AI_GOVERNANCE.md) |
| **Observability** | Every LLM call audited (mode, fallback reason, tokens, latency); AI Operations dashboard and per-claim AI trace — [`src/core/telemetry.ts`](src/core/telemetry.ts) |
| **Domain depth** | NAIC MDL-902 clocks with state profiles, §7A denial-citation control, HO-3 deductible order and special sub-limits, FSC data model, Stripe v2 outbound payments — [`src/core/regulatory.ts`](src/core/regulatory.ts) |
| **Process-mining analytics over agent traces** | An event log built from the hash-chained ledger (XES and JSON), path variants, waiting time, rework and driver analysis over the agents' runs, as derived read models that never write a claim; counts instead of percentages under 30 claims, synthetic data labelled on every page — [docs/insights](docs/insights/README.md), [`src/insights/event-log.ts`](src/insights/event-log.ts) |
| **Grounded extraction with code-side verification** | The Sourcebook drafts findings from a pasted document; code rejects any quotation not in the document and any number not in the quotation, takes a regulatory reference only from the registry (never from the model), and a finding can only become a declared control that a person files and another decision accepts — [docs/insights/sourcebook.md](docs/insights/sourcebook.md), [`tests/redteam/sourcebook-injection.test.ts`](tests/redteam/sourcebook-injection.test.ts) |
| **What-if replay before a governance change** | A Proving Run replays past routing under a proposed threshold, with a reproduction check, and acceptance cites it in the ledger; thresholds only tighten, and a stale amendment is refused at acceptance (409) — [docs/insights/proving-run.md](docs/insights/proving-run.md), [`src/insights/proving-run.ts`](src/insights/proving-run.ts) |
| **Engineering rigor** | Strict TypeScript, 2,541 tests in 107 files, idempotent steps, hash-chained ledger with truncation detection, signed admin sessions, CSRF defense, fail-closed production defaults, 16 ADRs |

## Screenshots

| Command Center | Claim file + Process Charter overlay |
|---|---|
| ![Command Center](docs/media/screenshots/command-center.jpg) | ![Charter overlay](docs/media/screenshots/charter-overlay.jpg) |
| **Human-in-the-loop review queue** | **Assayer — Calibration Log** |
| ![Review queue](docs/media/screenshots/review-queue.jpg) | ![Calibration Log](docs/media/screenshots/calibration-log.jpg) |
| **AI Operations** | **Hash-chained audit ledger** |
| ![AI Operations](docs/media/screenshots/ai-operations.jpg) | ![Audit ledger](docs/media/screenshots/audit-ledger.jpg) |
| **Regulatory controls (NAIC MDL-902)** | **Dark mode** |
| ![Regulatory](docs/media/screenshots/regulatory.jpg) | ![Dark mode](docs/media/screenshots/claim-file-dark.jpg) |

## Quick start — fully offline, no keys

```bash
npm install
npm run demo       # all 5 scenarios end to end, time-travelling the SLA clock, then the insights sections; verifies the ledger
npm run cohort     # Process Insights: resets the local store and seeds ~70 synthetic claims (about a minute)
npm run dev        # http://localhost:3000 → "Load demo claims"; Process Insights at /insights
npm test           # 2,541 unit, integration, e2e, insights and red-team tests
npm run eval       # score the agents on the 55-case golden dataset
```

With no credentials, the AI agents run deterministic rules engines that produce the same schemas, and every
integration runs against an in-process sandbox. Set `ANTHROPIC_API_KEY` and the same agents reason with Claude
(`npm run eval -- --mode=llm` scores that path). See [`.env.example`](.env.example).

### The demo scenarios

| Scenario | What happens |
|---|---|
| Rear-end collision, clean file | Straight-through → **$2,680 paid** ($3,180 − $500 deductible) → closed |
| Burst supply line (home) | $17,500 exceeds the $5,000 straight-through limit → human adjusts to **$16,200** (betterment removed) → paid → the Calibration Log proposes a new control |
| Jewelry theft eight days after inception | Fraud signals → investigate; $1,500 jewelry sub-limit → SIU requests documents (day 0) → §7B status letter (day 43) → **denial citing Duties After Loss** (day 61) |
| Hail on a lapsed auto policy | Not in force at loss → agents and human agree → **written denial citing the policy period** |
| Laptop theft, incomplete FNOL | Policy resolved by email; missing date and amount → human requests info → §7B status letter (day 43) |

## Evals: the honest version

| Stage | Cases | Passing every check | Straight-through false positives |
|---|---:|---:|---:|
| Baseline — harness lands, engines untouched | 47 | 33/47 (70%) | 3 |
| After eval-driven fixes (same cases — now contaminated) | 47 | 47/47 | 0 |
| **Blind challenge** — 8 cases written after the fixes, run once, untuned | 8 | **5/8** | 1 |

The blind set found a locale number-parsing bug ("$2.300" read as $2.30) and a polite social-engineering note that
evaded the injection detector — which still paid exactly the contractual $400, not the $9,000 it asked for.
Those misses are documented and deliberately left open so the next blind set can measure the fix. Details:
[docs/EVALS.md](docs/EVALS.md).

## Regulatory model (NAIC MDL-902)

| Requirement | Section | Control |
|---|---|---|
| Acknowledge notification of claim within 15 days | §6A | `ack_15d` clock; acknowledgment letter; a claim-file notation never counts as delivery |
| Forms, instructions, reasonable assistance | §6D | Acknowledgment links forms and lists the documents still needed |
| Accept/deny within 21 days of proofs of loss; written denial citing the provision | §7A | `decision_21d` clock; denial blocked without a provision (`CTRL-DENIAL-PROVISION`) |
| More time needed → reasons; letters every 45 days | §7B | Sweep sends the more-time notice before day 21 and status letters each 45-day cycle |
| Reconstructable claim file | §4 | Hash-chained ledger, attestation, audit-pack export |

The model counts calendar days; states adopt variants. Non-model profiles (DE, KY) are flagged **needs_legal_review**.

## Going live

**Live demo:** [meridian-agentic-insuranceclaims.vercel.app](https://meridian-agentic-insuranceclaims.vercel.app) (read-only, synthetic data, rebuilt on every push to `main`)

The Vercel deployment is a **read-only public showcase**: its build (`npm run vercel-build`) seeds the Proving Cohort and
some Sourcebook and Proving Run activity into a snapshot, and each fresh instance copies it into its empty store, so
every page, Process Insights included, is populated with synthetic data. Visitors without an admin session see a
read-only notice; the owner signs in with `MERIDIAN_ADMIN_TOKEN` to act. Set `CRON_SECRET` and `MERIDIAN_ADMIN_TOKEN`
in Production, and set Vercel Authentication to *Only Preview Deployments* so the production domain is public. Details: [docs/DEPLOY_VERCEL.md § 14](docs/DEPLOY_VERCEL.md#14-public-showcase)
and [ADR 0016](docs/adr/0016-public-showcase-snapshot.md).

Every integration defaults to mock. A live adapter is used only when its credentials are set **and** it is listed in
`MERIDIAN_LIVE_INTEGRATIONS`. Production deployments fail closed without `MERIDIAN_ADMIN_TOKEN`.

| System | What's implemented | Guide |
|---|---|---|
| Claude | Structured outputs, effort, prompt caching, refusal fallback, audited fallbacks | [ADR 0011](docs/adr/0011-model-configuration-effort-refusal-fallback.md) |
| Stripe | Global Payouts v2 outbound payments, idempotency keys, signed webhooks, re-issue on failure | [ADR 0009](docs/adr/0009-stripe-global-payouts-idempotency-webhooks.md) |
| Salesforce FSC | Client-credentials OAuth, describe-driven field mapping, external-id upserts, escaped SOQL | [ADR 0008](docs/adr/0008-salesforce-fsc-describe-driven-mapping.md) |
| Email | Resend with demo redirect; local outbox when mocked | [`.env.example`](.env.example) |
| Vercel | Deployments API, ops health checks, cron-authenticated daily SLA sweep | [docs/DEPLOY_VERCEL.md](docs/DEPLOY_VERCEL.md) |

## How this was built

Meridian is a deliberate exercise in **directing AI engineering**, and the commit history shows it:

1. **Architecture first.** The domain contracts, agent interfaces, orchestration model, audit ledger, regulatory engine
   and a module-by-module build spec were written before any module existed ([docs/BUILD_SPEC.md](docs/BUILD_SPEC.md)).
2. **Parallel build.** Nine AI coding agents (Claude Code) implemented modules simultaneously against those contracts,
   each owning disjoint paths and shipping its own tests.
3. **Independent review.** Three separate AI reviewers — correctness, security, insurance-domain — audited the result
   with reproducible scripts and found ~20 real defects (double-payment via duplicates, a $0 "approval" that was a
   disguised denial, a file notation counting as the §6A acknowledgment, the deductible applied in the wrong order,
   CSRF, ledger truncation, and more).
4. **Fix, measure, harden.** Every defect was fixed with a regression test; an eval harness and red-team suite were
   added and the engines improved against them, then re-tested on a blind set.
5. **Process Insights, the same way.** Seven packages were built in parallel against a shared contract pinned by a
   type-identity test, then reviewed for correctness and security. The correctness review found, among others, a
   stale threshold amendment that could loosen routing on acceptance; it is now refused with 409
   ([case study](docs/CASE_STUDY.md#process-insights-how-this-phase-went)).

Commits carry `Co-Authored-By: Claude` trailers. [AGENTS.md](AGENTS.md) is the operating manual the agents follow.

## Documentation

| | |
|---|---|
| [ARCHITECTURE](docs/ARCHITECTURE.md) | Components, Process Charter, grading, HITL, ledger |
| [ADRs](docs/adr/README.md) | 16 architecture decision records |
| [Process Insights](docs/insights/README.md) | The nine features, how to see them, what they do and do not mirror, and their limits |
| [Agent cards](docs/agents/README.md) | One card per agent: inputs, outputs, LLM use, guardrails, failure modes |
| [EVALS](docs/EVALS.md) | Dataset design, metrics, results, known gaps |
| [SAFETY](docs/SAFETY.md) | Threat model, controls, proving tests |
| [AI GOVERNANCE](docs/AI_GOVERNANCE.md) | NAIC AI Model Bulletin and MDL-902 control matrices, model risk lifecycle |
| [CASE STUDY](docs/CASE_STUDY.md) | The five claims, what was hard, what it does and doesn't prove, and how the Process Insights phase went |
| [DATA MODEL](docs/DATA_MODEL.md) · [API](docs/API.md) · [DEPLOY](docs/DEPLOY_VERCEL.md) | Reference |

## Project layout

```
src/core/          contracts, orchestrator, HITL gate, ledger, LLM client, guardrails, regulatory engine, telemetry
src/agents/        intake · verification · assayer · comms · compliance · payment · crm · ops
src/integrations/  stripe · salesforce · email · vercel   (mock + live adapters)
src/insights/      Process Insights: event log, paths, dwell, drivers, proving runs, redline, dossier, Sourcebook, cohort
src/app/           Next.js dashboard (16 pages), JSON API, cron, webhooks (44 API routes)
scripts/           demo · cohort · sla-sweep · verify-ledger · eval · demo-sections/ (the insights sections)
evals/             golden FNOL dataset, harness, thresholds, reports
tests/             unit · integration · e2e · insights · red-team
docs/              architecture, ADRs, agent cards, evals, safety, governance, case study, insights, API, deploy
```

## Known limitations

JSON document store (ephemeral on Vercel — production would use Postgres plus WORM anchoring for the ledger head) ·
no SSO/RBAC beyond an admin token · Salesforce field names validated at runtime, not against a real org · live
adapters tested only against fake HTTP · Stripe recipient onboarding out of scope · state regulatory profiles beyond
the model text need legal review · only first-party coverage is modelled, so a third-party claim can be denied or asked
for information but not approved or paid · the deterministic engines miss phrasing the eval documents · the Proving
Cohort is synthetic with scripted reviewers · BPMN and XES exports are structurally tested, not schema-validated.

## License

[MIT](LICENSE) · [Security policy](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Code of conduct](CODE_OF_CONDUCT.md)
