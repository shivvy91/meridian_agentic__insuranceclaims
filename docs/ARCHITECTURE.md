# Meridian — Architecture

## 1. What problem the POC demonstrates

A first-notice-of-loss (FNOL) arrives. Seven specialised agents, one human gate, and a governance agent take it from
intake to a paid (or properly denied) claim — while proving, at every step, that the work followed a governed process and the
timeliness rules of the NAIC Unfair Property/Casualty Claims Settlement Practices Model Regulation (MDL-902).

Process-intelligence tools (UiPath Cartographer, for example) popularized governing work against a documented model of how a
process should run. Meridian applies a related idea to AI-agent runs with its own design and vocabulary: a versioned **Process
Charter** is both the *specification* of how claims should be handled and the *yardstick* every execution is graded against by the
**Assayer** agent, and human corrections are recorded in a **Calibration Log** that proposes **charter amendments** for a governance
reviewer. Meridian is an independent, original implementation with no shared code, APIs or branding.

## 2. Component view

```mermaid
flowchart LR
  subgraph Channels
    WEB[Web form] --> API
    EMAIL[Email / phone / agent] --> API
  end
  API[/Next.js route handlers/] --> SVC[MeridianService]
  UI[Dashboard · server components] --> SVC
  CRON[Vercel Cron] --> SWEEP[/api/cron/sla-sweep/] --> SVC
  STRIPEWH[Stripe webhook] --> WH[/api/webhooks/stripe/] --> SVC

  SVC --> ORCH[Orchestrator<br/>executes Process Charter]
  ORCH --> STEPS{{Step handlers}}
  STEPS --> A1[Submission agent · AI]
  STEPS --> A2[Verification agent · AI]
  STEPS --> A3[Assayer agent · governance]
  STEPS --> HITL[Human review gate]
  STEPS --> A4[Communications agent · AI]
  STEPS --> A5[Stripe payment agent]
  STEPS --> A6[Salesforce FSC agent]
  STEPS --> A7[Compliance agent]
  SVC --> A8[Vercel ops agent]

  A1 & A2 & A3 & A4 --> LLM[(Claude · structured outputs<br/>or deterministic simulation)]
  A5 --> STRIPE[(Stripe Global Payouts v2)]
  A6 --> SF[(Salesforce FSC)]
  A4 --> MAIL[(Resend / local outbox)]
  A8 --> VERCEL[(Vercel REST API)]

  ORCH & STEPS --> LEDGER[(Hash-chained audit ledger)]
  ORCH --> DB[(Document store)]
```

## 3. The Process Charter (default v1.0.0)

```mermaid
flowchart LR
  intake[Intake<br/><small>Submission agent</small>] --> crm_open[Open FSC records<br/><small>Salesforce agent</small>]
  crm_open --> acknowledge[Acknowledge §6A/§6D<br/><small>Comms agent</small>]
  acknowledge --> verify[Verify coverage & fraud<br/><small>Verification agent</small>]
  verify --> grade[Grade & route<br/><small>Assayer</small>]
  grade --> human_review[Human review gate]
  human_review --> decision_notice[Written decision §7A<br/><small>Comms agent</small>]
  decision_notice -- approved --> payment[Disburse<br/><small>Stripe agent</small>]
  decision_notice -- denied --> crm_settle
  payment --> crm_settle[Settle FSC records<br/><small>Salesforce agent</small>]
  crm_settle --> compliance_close[Attest & final grade §4<br/><small>Compliance + Assayer</small>]
```

Each node carries **controls** (preconditions, SLAs, four-eyes, evidence, segregation of duties) with regulatory references.
The orchestrator records an execution **trace**; the Assayer replays it against the charter (token-replay-style conformance),
scores six weighted dimensions, and decides routing:

| Dimension | Weight | Signal |
|---|---|---|
| Conformance | 25% | missing / out-of-order / repeated steps, control violations |
| Decision quality | 20% | recommendation consistency with coverage facts & fraud signals |
| Timeliness | 15% | step durations vs targets, MDL-902 clocks |
| Data quality | 15% | FNOL completeness, extraction confidence |
| Compliance | 15% | acknowledgment, decision clock, denial citation |
| Explainability | 10% | rationale specificity, cited provisions |

**Straight-through** only when: routing mode is risk-based, the recommendation is approve, payout ≤ limit ($5,000 default),
score ≥ 85, fraud score ≤ 0.25, no critical deviation, and no missing FNOL information. Everything else goes to a human.

## 4. Human-in-the-loop and the Calibration Log

Reviewers can **approve**, **adjust** (change the amount), **deny** (a specific policy provision is mandatory — §7A), or
**request information** (sends an itemised request; the claim stays open). On a third-party claim the gate refuses approve and
adjust (`THIRD_PARTY_PAYMENT_REFUSAL`): only the insured's first-party coverage is modelled, and it does not pay a third party
([ADR 0006](adr/0006-human-in-the-loop-gate.md)). Every final decision is compared with the agent
recommendation. Disagreements (direction change or > 5% payout delta) become **Charter amendments**, merged by reason code across
claims, which a governance lead can accept (the charter version bumps and the change is logged) or reject.

## 5. Compliance & audit trail

- **Clocks**: `ack_15d` (§6A, from notification), `decision_21d` (§7A, from complete proofs of loss), `status_45d` (§7B, recurring every
  45 days from notification while undecided). Regulatory profiles select calendar vs business-day counting per state (model default:
  calendar days). Non-model profiles are flagged `needs_legal_review`.
- **Ledger**: every step, LLM call, email, payment, CRM write and human decision is an append-only event whose SHA-256 hash commits
  to the previous event, so editing, deleting or reordering an event breaks the chain. The head (seq + hash) is persisted on every
  append to detect truncation of the newest events, and each claim attestation records the head it saw, which `verifyLedger()`
  cross-checks. The chain is unkeyed: someone with write access to every store could recompute it, so production would anchor the head
  hash in WORM storage or an external timestamping service. Event details are PII-minimised on write.
- **Attestation**: the compliance agent closes each claim with findings, the ledger head hash, and the final Assayer grade.
- **Audit pack**: `/api/claims/:id/audit-pack` exports an examiner-ready timeline + chain proof (§4 file and record documentation).
- **Sweep**: Vercel Cron calls `/api/cron/sla-sweep` daily; it sends due §7B status letters and records breaches.

## 6. AI usage

AI agents call Claude through the Anthropic TypeScript SDK with **structured outputs** (`client.beta.messages.parse` + Zod schemas),
explicit **effort** per task, prompt-cached system prompts, and **server-side refusal fallback** enabled by default. The model is taken
from `ANTHROPIC_MODEL` or discovered from the Models API (newest Opus-family model). Code owns every number that matters — coverage
math, payouts, deadlines, routing thresholds; the model contributes extraction, judgment, rationale, and correspondence. Every agent
ships a deterministic **simulation** of its LLM task, so the system runs offline and falls back safely (and audibly — the fallback reason
is recorded in the ledger) on refusals, timeouts, or schema failures.

This is a code-orchestrated workflow (the Messages API with structured outputs) rather than open-ended autonomous agents, because the
claim process is regulated and must be deterministic, replayable, and gradeable.

Outside the claim pipeline there is one more LLM task, `charter.draft_from_source` (the Sourcebook, §9). It drafts findings from a
pasted document, has a rule-based simulation like every other task, and its output is verified in code before a person sees it.

## 7. Integration adapters

| Adapter | Mock (default) | Live (opt-in) |
|---|---|---|
| Stripe | In-process Global Payouts simulator (recipient, payout method, OutboundPayment lifecycle, idempotency) | `POST /v2/money_management/outbound_payments`, webhook signature verification |
| Salesforce FSC | In-process org with seeded InsurancePolicy records | OAuth client-credentials, sObject REST, describe-driven field mapping, escaped SOQL |
| Email | Local outbox (rendered in the UI) | Resend API, optional redirect-all for demos |
| Vercel | Simulated deployments | Vercel REST deployments API |

Live mode requires credentials **and** `MERIDIAN_LIVE_INTEGRATIONS=<name,…>`.

## 8. Known POC limitations

- Storage is a JSON document store (ephemeral `/tmp` on Vercel). Production: Postgres (claims, decisions) + an append-only/WORM store for the ledger.
- No user authentication beyond an optional admin bearer token. Production: SSO + role-based access (adjuster, SIU, governance, auditor).
- Salesforce field API names are best-effort and validated at runtime through `describe`; verify against your org's FSC configuration.
- Stripe recipient onboarding (v2 Accounts with recipient configuration + payout methods) is out of scope; a pre-onboarded sandbox recipient is used.
- Regulatory logic models MDL-902 as published; states adopt variants. Not legal advice.

## 9. Process Insights

Process Insights (navigation label; pages under `/insights`) measures the governed process from the records it already leaves: the
claim files and the hash-chained ledger. Nine features, each documented in [docs/insights/](insights/README.md): the Proving Cohort,
Trace Register, Worked Paths, Dwell and Rework Assay with Deviation Drivers, Proving Run, Charter Redline and Version Cohorts, Charter
Dossier, Fineness Check with Hallmarks and Step Warrants, and the Sourcebook. The decisions behind them are
[ADR 0013](adr/0013-insights-as-derived-read-models.md) (derived read models),
[ADR 0014](adr/0014-synthetic-proving-cohort.md) (the synthetic Proving Cohort) and
[ADR 0015](adr/0015-sourcebook-grounded-drafting.md) (Sourcebook drafting).

```mermaid
flowchart LR
  subgraph REC["Authoritative records"]
    LEDGER[("Audit ledger")]
    CLAIMS[("Claim store")]
    VERSIONS[("Charter versions<br/>active + version snapshots")]
    SOURCE[("Source document<br/>pasted text, SHA-256")]
  end

  LEDGER --> TR["Trace Register<br/>step rows, ordered by ledger seq"]
  CLAIMS --> TR
  TR --> WP["Worked Paths<br/>variants, directly-follows"]
  TR --> DW["Dwell and Rework Assay"]
  TR --> DD["Deviation Drivers"]

  CLAIMS --> PR["Proving Run<br/>routing replay, PRV-nnn"]
  VERSIONS --> PR
  PR --> IMP["Impact-study amendment<br/>AMD-WIF.*, proposed"]

  SOURCE --> DRAFT["Drafting task<br/>charter.draft_from_source<br/>model or rule-based simulation"]
  DRAFT --> VERIFY["Code-side verification<br/>quote in source, numbers in quote,<br/>registry refs, screen, bounds"]
  VERIFY --> FIND["Finding<br/>DRF-nnn / F-n"]
  FIND -->|"a person files"| SBA["Sourcebook amendment<br/>AMD-SRC.*, add_control, proposed"]

  IMP --> GATE{{"A person accepts<br/>resolveAmendment"}}
  SBA --> GATE
  GATE --> NEWV["New charter version<br/>minor bump + changelog"]
  NEWV --> VERSIONS
  VERSIONS --> RED["Charter Redline"]
  VERSIONS --> VC["Version Cohorts"]
  TR --> VC
  VERSIONS --> DOS["Charter Dossier · Fineness Check · Hallmarks · Step Warrants"]
```

**What is derived and what is written.** The Trace Register, Worked Paths, the Dwell and Rework Assay, Deviation Drivers, the
Redline, Version Cohorts, the Dossier, the Fineness Check, Hallmarks and Step Warrants are computed on every request from the claim
store, the ledger and the charter snapshots. They are never stored and never authoritative: when a view and the ledger disagree, the
ledger is right. Events are ordered by ledger sequence, never by timestamp, because the injected clock makes many timestamps equal.
The only writes are a proving run (`proving_runs`), a Sourcebook source or drafting run (`sources`, `drafting_runs`), a proposed
amendment (impact study or Sourcebook), the `charter.dossier.published` event and the cohort seeder, and each is audited. None of
them changes a claim, and none changes the charter: the charter changes only when a person accepts an amendment through the same
`resolveAmendment` path as before, which now also refuses a stale threshold amendment (409, [ADR 0005](adr/0005-governed-process-charter-and-calibration-log.md)).

**Module rules.**

- Logic lives in [`src/insights/`](../src/insights). Its modules never import `@/core/runtime`, the `@/agents/assayer` barrel or
  `@/agents/registry`; they import assayer functions from their own files (`charter.ts`, `grading.ts`, `overlay.ts`). The runtime
  imports them, so the reverse import would be a cycle. A grep of `src/insights` finds no such import.
- Modules that read or write the store receive `InsightDeps` ([`src/insights/deps.ts`](../src/insights/deps.ts)) as an argument:
  `{ db, ledger, config, now, policies, llm, spawn }`, built by the runtime (`insightDeps()`; `insightDepsOf(service)` for scripts
  and tests). `spawn` gives the cohort seeder a sibling service on the same database and ledger with its own clock and config.
- Computations are pure functions of claims, ledger events and charters, with no clock and no I/O. Anything that evaluates open
  regulatory clocks takes an explicit `asOf` (Deviation Drivers; the route passes the latest of the server clock, the cohort's
  simulated end and the last ledger event), because cohort and demo history is dated after the wall clock. Writers use `deps.now()`
  and pass `ts` on every ledger append. No module in `src/insights` calls `new Date()` for "now".
- Rates are counts (`Share`) and are printed "k of n", with a percentage only from 30 (`formatShare`); driver rows with fewer than 5
  claims on a side are labelled anecdotal.

**Where things live.**

| Layer | Location |
|---|---|
| Pages (server components) | [`src/app/insights/`](../src/app/insights): `/insights` (Worked Paths and the register summary), `/insights/dwell`, `/insights/proving`, `/insights/versions`, `/insights/dossier`, `/insights/sourcebook`. The `/charter` page also shows each proposed amendment's latest proving run |
| Components | [`src/components/insights/`](../src/components/insights), including the shared frame (`InsightsNav`, `SyntheticBanner`) |
| Routes | `/api/insights/*` (read models and the cohort marker), `/api/charter/*` (proving runs, impact amendments, versions, diff, export, publish, fineness, hallmarks), `/api/sourcebook/*`, `/api/demo/cohort`. See [API.md](API.md) |
| Terminal | `npm run cohort` ([`scripts/cohort.ts`](../scripts/cohort.ts)) seeds the cohort into a store, then prints its summary and the insights sections; `npm run demo` prints the insights sections over the five demo claims. Both use [`scripts/demo-sections/`](../scripts/demo-sections) |
| Tests | `tests/insights/`, `tests/redteam/sourcebook-injection.test.ts`, `tests/redteam/dossier-escaping.test.ts`, `tests/redteam/insights-sourcebook-hardening.test.ts`, `tests/e2e/insights.test.ts` |

**Limits that carry over.** A code-orchestrated run can differ only by retries, skips, reopenings and gate loops, so Worked Paths is
mostly a conformance result, not a discovery. Automated step durations are 0 ms on a frozen clock and are reported as not measured.
Every view is recomputed per request, and every ledger append rewrites the audit file, which caps the synthetic cohort near 70
claims ([ADR 0013](adr/0013-insights-as-derived-read-models.md)). XES and BPMN are checked structurally by tests, not against the
official schemas.
