# Meridian documentation

> **Proof of concept · synthetic data · not legal advice.** The insurer, its policies and every person in the data are fictitious.

Start with the [project README](../README.md) for the quick start (`npm run demo`). Then use this index to go deeper.

## Orientation

| Document | What it covers |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | The system in one page: component view, the default Process Charter, grading dimensions, human-in-the-loop and the Calibration Log, the compliance trail, AI usage, integration adapters, known POC limitations |
| [CASE_STUDY.md](CASE_STUDY.md) | The narrative: the problem, the design choices, what the demo shows, and the trade-offs, with figures from offline runs |
| [BUILD_SPEC.md](BUILD_SPEC.md) | The original module contracts and ownership map the POC was built against: step semantics, exported interfaces, demo expectations |

## Engineering reference

| Document | What it covers |
|---|---|
| [adr/](adr/README.md) | **Architecture Decision Records 0001–0016.** Why the workflow is code-orchestrated; why code owns the numbers; simulation fallbacks; the hash-chained ledger; the Process Charter and Calibration Log; the human gate; mock-by-default integrations; Salesforce FSC mapping; Stripe idempotency and webhooks; regulatory profiles; model configuration; the hosting and store choice; for Process Insights, 0013–0015 below; and the public showcase snapshot (0016) |
| [ADR 0013](adr/0013-insights-as-derived-read-models.md) | Process Insights as derived read models over the ledger |
| [ADR 0014](adr/0014-synthetic-proving-cohort.md) | The synthetic Proving Cohort and its limits |
| [ADR 0015](adr/0015-sourcebook-grounded-drafting.md) | The Sourcebook: grounded drafting with code-side verification |
| [ADR 0016](adr/0016-public-showcase-snapshot.md) | The public showcase: a deploy-time snapshot that hydrates each empty Vercel instance, the read-only notice, and the two clocks |
| [agents/](agents/README.md) | **Agent cards**, one per agent (intake, verification, assayer, comms, payment, crm, compliance, ops): owned steps, inputs and outputs (with type links), LLM task and effort, fallback, guardrails, failure modes, human oversight points, metrics, code map, tests |
| [DATA_MODEL.md](DATA_MODEL.md) | `ClaimRecord` anatomy with a trimmed real example from `npm run demo`; claim and step state machines; the audit event schema and hash-chain formula; the SLA clock lifecycle; the Salesforce FSC object mapping (field names unverified against a live org) |
| [API.md](API.md) | Every route under `src/app/api`: method, path, auth (admin guard and CSRF check, signed session cookie, cron secret, Stripe signature), request schemas, response shapes, error codes, example `curl` |

## Process Insights

| Document | What it covers |
|---|---|
| [insights/](insights/README.md) | **The index for Process Insights:** the nine features with their pages, how to see them (`npm run demo`, `npm run cohort`, `/insights`), what the capability set does and does not mirror in commercial process-intelligence tooling (with source confidence), and the limits that apply to all of it |
| [insights/proving-cohort.md](insights/proving-cohort.md) | The seeded synthetic history: inputs, scripted reviewers, planted effects, determinism, the banner |
| [insights/trace-register.md](insights/trace-register.md) · [insights/worked-paths.md](insights/worked-paths.md) | The event log built from the ledger (JSON and XES), path variants and the directly-follows overlay |
| [insights/dwell-and-rework.md](insights/dwell-and-rework.md) | Waiting time, review-gate dwell, rework, and the Deviation Drivers card |
| [insights/proving-run.md](insights/proving-run.md) | Replay of past routing against a proposed threshold change; impact-study amendments |
| [insights/charter-redline.md](insights/charter-redline.md) | Attributed diffs between charter versions, and Version Cohorts |
| [insights/charter-dossier.md](insights/charter-dossier.md) · [insights/fineness-and-hallmarks.md](insights/fineness-and-hallmarks.md) | Generated procedure, BPMN and canonical JSON; the Fineness Check, Hallmarks and Step Warrants |
| [insights/sourcebook.md](insights/sourcebook.md) | Drafting findings from pasted documents, the code-side verification rules, filing as a proposed amendment |

## AI quality, safety and governance

| Document | What it covers |
|---|---|
| [EVALS.md](EVALS.md) | The evaluation harness (`npm run eval`, `npm run eval:ci`): golden FNOL cases scored stage by stage against expected adjuster outcomes, and the CI thresholds |
| [SAFETY.md](SAFETY.md) | The threat model at the model boundary (prompt injection in, unsafe prose out, money-moving controls), the red-team test suite, and residual risks |
| [AI_GOVERNANCE.md](AI_GOVERNANCE.md) | How the mechanisms in this repository map to the expectations of an insurer's AI governance program (secondary-source summaries; not a compliance claim) |

## Operations

| Document | What it covers |
|---|---|
| [DEPLOY_VERCEL.md](DEPLOY_VERCEL.md) | A step-by-step Vercel deploy: env vars, the daily cron and `CRON_SECRET`, the admin token, the Stripe webhook endpoint, the `/tmp` ephemerality caveat and the production store swap, the ops agent's gated deploys, troubleshooting |
| [`.env.example`](../.env.example) | Every configuration variable, with defaults. Everything is optional, and with nothing set the POC runs fully offline |

## Suggested reading paths

- **Ten minutes:** [README](../README.md) → [ARCHITECTURE.md](ARCHITECTURE.md) → [ADR 0002](adr/0002-structured-outputs-code-owns-the-numbers.md)
  (code owns the numbers) → [ADR 0006](adr/0006-human-in-the-loop-gate.md) (the human gate).
- **Reviewing AI risk:** [SAFETY.md](SAFETY.md) → [ADR 0003](adr/0003-deterministic-simulation-for-every-llm-task.md) →
  [agents/verification.md](agents/verification.md) → [EVALS.md](EVALS.md).
- **Auditing the compliance trail:** [ADR 0004](adr/0004-hash-chained-audit-ledger.md) → [ADR 0010](adr/0010-regulatory-profiles-with-verification-flags.md) →
  [DATA_MODEL.md §5–6](DATA_MODEL.md#5-audit-event-schema-and-hash-chain) → [agents/compliance.md](agents/compliance.md).
- **Integrating with it:** [API.md](API.md) → [DATA_MODEL.md](DATA_MODEL.md) → [ADR 0007](adr/0007-mock-by-default-integrations.md) → [DEPLOY_VERCEL.md](DEPLOY_VERCEL.md).
- **Process Insights:** [insights/README.md](insights/README.md) → [insights/proving-run.md](insights/proving-run.md) →
  [insights/sourcebook.md](insights/sourcebook.md) → [ADR 0013](adr/0013-insights-as-derived-read-models.md) → [ADR 0014](adr/0014-synthetic-proving-cohort.md) → [ADR 0015](adr/0015-sourcebook-grounded-drafting.md).

## Code layout (for orientation)

```
src/core/          contracts (types.ts, agent.ts, integrations.ts), orchestrator, HITL gate, ledger, LLM client,
                   regulatory engine, runtime/service facade, guardrails, telemetry
src/agents/        intake · verification · assayer · comms · compliance · payment · crm · ops
src/integrations/  stripe · salesforce · email · vercel  (mock + live adapters)
src/insights/      Process Insights: event log, paths, dwell, drivers, proving runs, redline, dossier, Sourcebook, cohort
src/app/           Next.js dashboard pages (incl. /insights) + JSON API (api/), cron and webhook routes
src/data/          synthetic policies and demo scenarios
scripts/           demo, cohort, sla-sweep, verify-ledger, eval; demo-sections/ (the insights sections)
tests/             unit, integration, end-to-end, UI, red-team, eval and insights tests
```
