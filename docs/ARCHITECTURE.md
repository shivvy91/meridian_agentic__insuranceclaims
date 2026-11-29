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
**request information** (sends an itemised request; the claim stays open). Every final decision is compared with the agent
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
