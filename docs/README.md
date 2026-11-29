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
| [adr/](adr/README.md) | **Architecture Decision Records 0001–0012.** Why the workflow is code-orchestrated; why code owns the numbers; simulation fallbacks; the hash-chained ledger; the Process Charter and Calibration Log; the human gate; mock-by-default integrations; Salesforce FSC mapping; Stripe idempotency and webhooks; regulatory profiles; model configuration; the hosting and store choice |
| [agents/](agents/README.md) | **Agent cards**, one per agent (intake, verification, assayer, comms, payment, crm, compliance, ops): owned steps, inputs and outputs (with type links), LLM task and effort, fallback, guardrails, failure modes, human oversight points, metrics, code map, tests |
| [DATA_MODEL.md](DATA_MODEL.md) | `ClaimRecord` anatomy with a trimmed real example from `npm run demo`; claim and step state machines; the audit event schema and hash-chain formula; the SLA clock lifecycle; the Salesforce FSC object mapping (field names unverified against a live org) |
| [API.md](API.md) | Every route under `src/app/api`: method, path, auth (admin guard and CSRF check, signed session cookie, cron secret, Stripe signature), request schemas, response shapes, error codes, example `curl` |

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

## Code layout (for orientation)

```
src/core/          contracts (types.ts, agent.ts, integrations.ts), orchestrator, HITL gate, ledger, LLM client,
                   regulatory engine, runtime/service facade, guardrails, telemetry
src/agents/        intake · verification · assayer · comms · compliance · payment · crm · ops
src/integrations/  stripe · salesforce · email · vercel  (mock + live adapters)
src/app/           Next.js dashboard pages + JSON API (api/), cron and webhook routes
src/data/          synthetic policies and demo scenarios
scripts/           demo, sla-sweep, verify-ledger, eval
tests/             unit, integration, end-to-end, UI, red-team and eval tests
```
