<div align="center">

<img src="src/app/icon.svg" width="72" height="72" alt="Meridian logo" />

# Meridian

**Agentic insurance-claims adjudication — AI agents executing a governed process, graded on every run, with humans in the loop and a tamper-evident audit trail.**

![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)
![Next.js](https://img.shields.io/badge/Next.js-16-000000?logo=nextdotjs)
![Claude API](https://img.shields.io/badge/Claude_API-structured_outputs-d97757)
![Tests](https://img.shields.io/badge/tests-1%2C128_passing-2ea44f)
![Evals](https://img.shields.io/badge/evals-55_labeled_cases%2C_CI--gated-2ea44f)
![Red team](https://img.shields.io/badge/red--team-203_attacks_%26_abuse_tests-8250df)
![License](https://img.shields.io/badge/license-MIT-blue)

<img src="docs/media/walkthrough.gif" width="880" alt="Walkthrough: load demo claims, review queue, Process Charter overlay, human adjusts a payout, Stripe payout, assayer calibration log, verified audit ledger" />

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

## What this repo demonstrates

| Skill | Evidence |
|---|---|
| **Production LLM integration** | Anthropic SDK structured outputs with Zod schemas, explicit effort per task, prompt-cached system prompts, server-side refusal fallback, model from env/Models API (nothing hard-coded) — [`src/core/llm.ts`](src/core/llm.ts), [ADR 0011](docs/adr/0011-model-configuration-effort-refusal-fallback.md) |
| **Safe agent design** | "Code owns the numbers": the model supplies judgment and prose, never amounts — a fully compromised model still pays exactly the contract amount — [ADR 0002](docs/adr/0002-structured-outputs-code-owns-the-numbers.md), [`tests/redteam/`](tests/redteam) |
| **Evaluation discipline** | 55 labeled FNOL cases, CI-gated thresholds, baseline → eval-driven fixes → **blind challenge set** with honestly reported misses — [docs/EVALS.md](docs/EVALS.md) |
| **Adversarial testing** | Prompt injection through the real pipeline, malicious-model simulation, model-failure modes, XSS, PII, SOQL injection, webhook spoofing — [docs/SAFETY.md](docs/SAFETY.md) |
| **AI governance** | Governed Process Charter, conformance grading, human-in-the-loop with defense-in-depth routing, calibration log, attestation; mapped to the NAIC AI Model Bulletin — [docs/AI_GOVERNANCE.md](docs/AI_GOVERNANCE.md) |
| **Observability** | Every LLM call audited (mode, fallback reason, tokens, latency); AI Operations dashboard and per-claim AI trace — [`src/core/telemetry.ts`](src/core/telemetry.ts) |
| **Domain depth** | NAIC MDL-902 clocks with state profiles, §7A denial-citation control, HO-3 deductible order and special sub-limits, FSC data model, Stripe v2 outbound payments — [`src/core/regulatory.ts`](src/core/regulatory.ts) |
| **Engineering rigor** | Strict TypeScript, 1,128 tests, idempotent steps, hash-chained ledger with truncation detection, signed admin sessions, CSRF defense, fail-closed production defaults, 12 ADRs |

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
npm run demo       # all 5 scenarios end to end, time-travelling the SLA clock; verifies the ledger
npm run dev        # http://localhost:3000 → "Load demo claims"
npm test           # 1,128 unit, integration, e2e and red-team tests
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

Commits carry `Co-Authored-By: Claude` trailers. [AGENTS.md](AGENTS.md) is the operating manual the agents follow.

## Documentation

| | |
|---|---|
| [ARCHITECTURE](docs/ARCHITECTURE.md) | Components, Process Charter, grading, HITL, ledger |
| [ADRs](docs/adr/README.md) | 12 architecture decision records |
| [Agent cards](docs/agents/README.md) | One card per agent: inputs, outputs, LLM use, guardrails, failure modes |
| [EVALS](docs/EVALS.md) | Dataset design, metrics, results, known gaps |
| [SAFETY](docs/SAFETY.md) | Threat model, controls, proving tests |
| [AI GOVERNANCE](docs/AI_GOVERNANCE.md) | NAIC AI Model Bulletin and MDL-902 control matrices, model risk lifecycle |
| [CASE STUDY](docs/CASE_STUDY.md) | The five claims, what was hard, what it does and doesn't prove |
| [DATA MODEL](docs/DATA_MODEL.md) · [API](docs/API.md) · [DEPLOY](docs/DEPLOY_VERCEL.md) | Reference |

## Project layout

```
src/core/          contracts, orchestrator, HITL gate, ledger, LLM client, guardrails, regulatory engine, telemetry
src/agents/        intake · verification · assayer · comms · compliance · payment · crm · ops
src/integrations/  stripe · salesforce · email · vercel   (mock + live adapters)
src/app/           Next.js dashboard, JSON API, cron, webhooks
evals/             golden FNOL dataset, harness, thresholds, reports
tests/             unit · integration · e2e · red-team
docs/              architecture, ADRs, agent cards, evals, safety, governance, case study, API, deploy
```

## Known limitations

JSON document store (ephemeral on Vercel — production would use Postgres plus WORM anchoring for the ledger head) ·
no SSO/RBAC beyond an admin token · Salesforce field names validated at runtime, not against a real org · live
adapters tested only against fake HTTP · Stripe recipient onboarding out of scope · state regulatory profiles beyond
the model text need legal review · the deterministic engines miss phrasing the eval documents.

## License

[MIT](LICENSE) · [Security policy](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Code of conduct](CODE_OF_CONDUCT.md)
