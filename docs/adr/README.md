# Architecture Decision Records

These records explain why Meridian is built the way it is. They follow the [MADR](https://adr.github.io/madr/) structure:
*Status · Context · Decision · Consequences (positive / negative) · Alternatives considered · Code references*.

Each record names the files, exports and tests that implement the decision, so it can be checked against the code. Any figure quoted
in a record comes from running the repository (`npm run demo`, `npx vitest run`) and says so. Records state their limitations
openly. Several of the "Negative" sections describe what the POC does **not** do.

| # | Decision | Status | Core code |
|---|---|---|---|
| [0001](0001-code-orchestrated-workflow.md) | A code-orchestrated workflow (one structured call per AI step), not an autonomous agent loop, for a regulated process | Accepted | `src/core/orchestrator.ts`, `src/agents/registry.ts` |
| [0002](0002-structured-outputs-code-owns-the-numbers.md) | Structured outputs, with code owning every number: the LLM supplies judgment, extraction and prose; coverage, payout, deadline and routing math is deterministic | Accepted | `src/core/llm.ts`, `src/agents/verification/rules.ts`, `src/agents/assayer/grading.ts` |
| [0003](0003-deterministic-simulation-for-every-llm-task.md) | A deterministic simulation for every LLM task: offline runs, safe fallback, audited fallback reasons | Accepted | `src/core/llm.ts`, each agent's `simulate` |
| [0004](0004-hash-chained-audit-ledger.md) | A SHA-256 hash-chained, append-only audit ledger with PII minimization | Accepted | `src/core/ledger.ts` |
| [0005](0005-governed-process-charter-and-calibration-log.md) | A governed Process Charter, conformance replay, six-dimension grading (the Assayer), and the Calibration Log feedback loop | Accepted | `src/agents/assayer/` |
| [0006](0006-human-in-the-loop-gate.md) | A human-in-the-loop gate with defense-in-depth straight-through blockers | Accepted | `src/core/hitl.ts` |
| [0007](0007-mock-by-default-integrations.md) | Mock-by-default integrations with an explicit live opt-in (`MERIDIAN_LIVE_INTEGRATIONS`) | Accepted | `src/core/config.ts`, `src/integrations/` |
| [0008](0008-salesforce-fsc-describe-driven-mapping.md) | Describe-driven Salesforce FSC field mapping and external-id upserts | Accepted | `src/integrations/salesforce/`, `src/agents/crm/` |
| [0009](0009-stripe-global-payouts-idempotency-webhooks.md) | Stripe Global Payouts v2 with idempotency keys and monotonic webhook state transitions | Accepted | `src/agents/payment/`, `src/integrations/stripe/`, `src/core/runtime.ts` |
| [0010](0010-regulatory-profiles-with-verification-flags.md) | Regulatory profiles with verification flags (`model_text` vs `needs_legal_review`) | Accepted | `src/core/regulatory.ts` |
| [0011](0011-model-configuration-effort-refusal-fallback.md) | Model configuration via `ANTHROPIC_MODEL` or Models-API discovery, explicit effort, server-side refusal fallback | Accepted | `src/core/llm.ts` |
| [0012](0012-nextjs-vercel-cron-json-store.md) | Next.js on Vercel with Cron, the JSON document store, and the production migration path | Accepted (store is temporary) | `src/core/db.ts`, `vercel.json` |
| [0013](0013-insights-as-derived-read-models.md) | Process Insights are derived read models over the claim store and the ledger: computed on read, ordered by ledger sequence, never authoritative | Accepted | `src/insights/`, `src/insights/event-log.ts` |
| [0014](0014-synthetic-proving-cohort.md) | A seeded, synthetic Proving Cohort played through the real pipeline, with its reviewer behaviour and planted effects disclosed | Accepted | `src/insights/cohort/`, `scripts/cohort.ts` |
| [0015](0015-sourcebook-grounded-drafting.md) | The Sourcebook: one drafting task with a rule-based simulation, verified in code, that can only propose a declared control a person accepts | Accepted | `src/insights/sourcebook/` |
| [0016](0016-public-showcase-snapshot.md) | A deploy-time showcase snapshot hydrates each empty Vercel instance once, behind a read-only notice for anonymous production visitors | Accepted | `scripts/build-showcase.ts`, `src/core/showcase.ts` |

## How the decisions fit together

```mermaid
flowchart TD
  A0001[0001 Code-orchestrated workflow] --> A0002[0002 Code owns the numbers]
  A0002 --> A0003[0003 Simulation per LLM task]
  A0011[0011 Model config, effort, refusal fallback] --> A0003
  A0001 --> A0005[0005 Process Charter, grading, Calibration Log]
  A0005 --> A0006[0006 Human-in-the-loop gate]
  A0002 --> A0006
  A0001 --> A0004[0004 Hash-chained ledger]
  A0010[0010 Regulatory profiles] --> A0004
  A0007[0007 Mock-by-default integrations] --> A0008[0008 Salesforce FSC mapping]
  A0007 --> A0009[0009 Stripe Global Payouts]
  A0006 --> A0009
  A0012[0012 Next.js, Vercel, JSON store] --> A0004
  A0012 --> A0007
  A0004 --> A0013[0013 Insights as derived read models]
  A0005 --> A0013
  A0013 --> A0014[0014 Synthetic Proving Cohort]
  A0007 --> A0014
  A0005 --> A0015[0015 Sourcebook grounded drafting]
  A0002 --> A0015
  A0003 --> A0015
  A0012 --> A0016[0016 Public showcase snapshot]
  A0014 --> A0016
```

## Writing a new ADR

Copy the section structure of any record above. Number it next in sequence, keep one decision per file, and link to the code that
implements it. Add the record to this table. A superseded record stays in place, with its status changed to *Superseded by NNNN*.
