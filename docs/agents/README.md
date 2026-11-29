# Agent cards

One card per agent on the roster (`AGENT_ROSTER` in [`src/agents/registry.ts`](../../src/agents/registry.ts)). Each card has the same
sections:

- purpose and owned steps;
- inputs and outputs, with links to the TypeScript types;
- tools and integrations;
- LLM usage (task label, effort, schema) or "none", and the deterministic fallback;
- guardrails, failure modes and how each one surfaces;
- human oversight points, the metrics the agent influences, and its audit events;
- a code map and its tests.

| Agent | Id | Kind | Steps | LLM task (effort) | Card |
|---|---|---|---|---|---|
| Submission (intake) agent | `intake-agent` | AI | `intake` | `fnol.extract` (medium) | [intake.md](intake.md) |
| Verification agent | `verification-agent` | AI | `verify` | `claim.verify` (high) | [verification.md](verification.md) |
| Assayer agent | `assayer-agent` | Governance | `grade`, plus the final grade in `compliance_close` | `grade.pre_decision`, `grade.final` (high) | [assayer.md](assayer.md) |
| Communications agent | `comms-agent` | AI | `acknowledge`, `decision_notice`, plus every other letter via `sendCommunication` | `letter.opening.<kind>` (low) | [comms.md](comms.md) |
| Stripe payment agent | `payment-agent` | Integration | `payment` | none | [payment.md](payment.md) |
| Salesforce FSC agent | `crm-agent` | Integration | `crm_open`, `crm_settle` | none | [crm.md](crm.md) |
| Compliance agent | `compliance-agent` | Governance | `compliance_close` | none (it triggers `grade.final`) | [compliance.md](compliance.md) |
| Vercel ops agent | `ops-agent` | Integration | none (platform health, deploys, cron auth) | none | [ops.md](ops.md) |

The **human review gate** (`human_review`, owner `"human"`) is not an agent. It is described in
[ADR 0006](../adr/0006-human-in-the-loop-gate.md) and implemented in [`src/core/hitl.ts`](../../src/core/hitl.ts).

## How agents run

Every step handler implements `StepHandler` from [`src/core/agent.ts`](../../src/core/agent.ts) and receives an `AgentContext`. That
context holds a mutable draft of the claim, an injected clock (`now()`), config, the database, the LLM client, the integrations, the
ledger, the policy book, the active Process Charter, and an `audit()` function scoped to the claim, step and agent.

The orchestrator ([ADR 0001](../adr/0001-code-orchestrated-workflow.md)) persists the claim after every step and owns the step states
and trace. Handlers must be idempotent, because a failed step is retried from the top on the next `advance()`.

```mermaid
sequenceDiagram
  autonumber
  participant O as Orchestrator
  participant I as intake-agent
  participant C as crm-agent
  participant M as comms-agent
  participant V as verification-agent
  participant G as assayer-agent
  participant H as human_review gate
  participant P as payment-agent
  participant K as compliance-agent
  participant L as Audit ledger
  O->>I: intake (fnol.extract)
  O->>C: crm_open (Account, InsurancePolicy, Claim, Participant, Items)
  O->>M: acknowledge (§6A/§6D letter or claim-file notation)
  O->>V: verify (rules + claim.verify)
  O->>G: grade (pre-decision grade + routing)
  O->>H: human_review
  alt straight-through
    H-->>O: completed (decidedBy straight-through-policy)
  else needs a person
    H-->>O: waiting (awaiting_human), resumed by POST /api/claims/[id]/review
  end
  O->>M: decision_notice (§7A acceptance or denial citing the provision)
  O->>P: payment (approved and payable only; else skipped)
  O->>C: crm_settle (Claim status, ClaimCoverage, ClaimPaymentSummary)
  O->>K: compliance_close (findings, ledger verify, attestation, final grade)
  Note over O,L: every step writes step.started / step.<outcome>; agents add their own events
```

## Where the LLM sits

| Agent | Model contributes | Code decides |
|---|---|---|
| Intake | Extraction, summary, extra gaps, confidence | Form-field precedence, amount sanitizing and allocation, the gap checklist, policy resolution |
| Verification | Recommendation (only toward caution), rationale, extra indicators, exclusion concerns | In-force check, coverage, payout and reserve, exclusions, rule indicators, fraud score |
| Assayer | Narrative, recommendations, deductions of 0–15 points | Every dimension score, the letter grade, routing |
| Communications | A 2–3 sentence opening | Every regulatory element of every letter; the screening of the opening |

See [ADR 0002](../adr/0002-structured-outputs-code-owns-the-numbers.md) and [ADR 0003](../adr/0003-deterministic-simulation-for-every-llm-task.md).
