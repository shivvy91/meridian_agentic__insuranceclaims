# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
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
