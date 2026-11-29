# ADR 0001 — A code-orchestrated workflow, not an autonomous agent loop

- **Status:** Accepted
- **Applies to:** Meridian v0.1.0 (proof of concept)
- **Related:** [ADR 0002](0002-structured-outputs-code-owns-the-numbers.md) · [ADR 0005](0005-governed-process-charter-and-calibration-log.md) · [ADR 0006](0006-human-in-the-loop-gate.md)

## Context

A first-party property/casualty claim is a regulated process. Under the NAIC Unfair Property/Casualty Claims Settlement
Practices Model Regulation (MDL-902, as summarized in [`src/core/regulatory.ts`](../../src/core/regulatory.ts)), the
insurer must acknowledge the claim within 15 days (§6A), give the claimant forms and instructions (§6D), accept or deny in
writing within 21 days of proofs of loss and cite the specific provision in any denial (§7A), send a letter with reasons every
45 days while the claim is still open (§7B), and keep a claim file from which the events and their dates can be reconstructed (§4).

These rules lead to four requirements for the system:

1. **Determinism and replay.** The same claim must take the same path, and an examiner must be able to see why.
2. **Gradeability.** Every run should be comparable against one declared process (see [ADR 0005](0005-governed-process-charter-and-calibration-log.md)).
3. **Bounded authority.** A language model may help with extraction, judgment and prose, but it must not decide what happens
   next, move money, or write to a system of record.
4. **Offline testability.** CI must run with no keys and no network.

An autonomous agent loop, in which the model chooses tools and the next action, meets none of these without a lot of scaffolding
around it.

## Decision

The process is a fixed sequence of **step handlers** executed by plain TypeScript. Each AI step calls the model **once**, through a
Messages API request with a structured-output schema. The model never chooses a tool or the next step.

- `STEP_ORDER` in [`src/agents/registry.ts`](../../src/agents/registry.ts) is the execution order:
  `intake → crm_open → acknowledge → verify → grade → human_review → decision_notice → payment → crm_settle → compliance_close`.
  `STEP_HANDLERS` maps each `StepId` to the `StepHandler` that owns it. Every step decides for itself whether it applies; for example,
  `payment` returns `skipped` on a denial.
- `Orchestrator.advance(claimId)` in [`src/core/orchestrator.ts`](../../src/core/orchestrator.ts) walks `STEP_ORDER` from the first
  step that is neither `completed` nor `skipped`, and stops on `waiting` (the human gate, or a payout awaiting settlement) or `failed`.
- **The handler works on a copy.** It gets a `structuredClone` of the claim as `ctx.claim`. After it returns, the orchestrator puts
  back `id`, `createdAt` and `run` (step states and the execution trace) from its own copy. A step therefore cannot rewrite the
  conformance trace.
- **The claim is persisted after every step.** Every attempt writes `step.started` and then `step.completed`, `step.waiting`,
  `step.skipped` or `step.failed` to the hash-chained ledger ([ADR 0004](0004-hash-chained-audit-ledger.md)).
- **Failures halt the run.** An exception becomes a `failed` step with a single-line message of at most 500 characters and no stack
  trace (`errorMessage` in [`src/core/errors.ts`](../../src/core/errors.ts)). The next `advance()` retries from the failed step;
  completed steps are not re-run, so every handler is written to be idempotent.
- **One writer per claim.** A per-claim FIFO mutex (`KeyedMutex`, one lock table per `Database`) serializes concurrent `advance()`
  calls, human reviews, SLA sweeps and payout webhooks on the same claim.
- **Waiting is not rework.** A waiting step that is polled again keeps its attempt count and adds no trace entry, so the assayer
  does not count polls as rework.
- **A runaway guard.** One `advance()` may run at most `STEP_ORDER.length × 2` steps. Beyond that the run halts with `run.halted`
  instead of hanging.

Branching is code: straight-through or human review (`humanReviewStep` in [`src/core/hitl.ts`](../../src/core/hitl.ts)), payment
or skip (`paymentEligibility` in [`src/agents/payment/index.ts`](../../src/agents/payment/index.ts)). The edges and conditions
on the Process Charter describe the process for conformance checking. The orchestrator does not interpret them.

## Consequences

**Positive**

- The execution trace is an ordered list of step outcomes, and the assayer replays it against the charter
  (`checkConformance` in [`src/agents/assayer/conformance.ts`](../../src/agents/assayer/conformance.ts)).
- Every model call is a separate, audited event (`llm.generate`, with task, model, fallback reason, usage and latency). In one
  `npm run demo` run there were 32 such events across the five scenarios, counted from the demo's `audit.json`.
- Cost and latency have a fixed upper bound: one call per AI step, plus one opening paragraph per letter.
- The orchestrator can be tested in isolation with scripted handlers (`scriptedHandlers` in
  [`tests/core/fakes.ts`](../../tests/core/fakes.ts); [`tests/core/orchestrator.test.ts`](../../tests/core/orchestrator.test.ts)).
  The tests cover ordering, persistence after every step, trace ownership, retry from the failed step, concurrency, and the closed-claim no-op.

**Negative**

- The model cannot find a better path through an unusual claim. A new step needs code, a charter node, and a registry entry.
- The order is linear. Conditional edges (`decision = approved` / `decision = denied`) are enforced by handlers skipping
  themselves, not by a graph engine. `CANONICAL_STEP_ORDER` in [`src/agents/assayer/charter.ts`](../../src/agents/assayer/charter.ts)
  copies `STEP_ORDER` to avoid an import cycle, and a test in [`tests/agents/assayer.test.ts`](../../tests/agents/assayer.test.ts)
  checks that the two stay equal.
- An accepted charter change ([ADR 0005](0005-governed-process-charter-and-calibration-log.md)) adds a control or tightens a threshold.
  It cannot add executable behavior.
- The mutex is in-process. Several server instances would need a distributed lock ([ADR 0012](0012-nextjs-vercel-cron-json-store.md)).

## Alternatives considered

| Option | Why not |
|---|---|
| Autonomous agent loop with tools (the model picks the next action) | The path is not deterministic, so the run cannot be replayed or graded against a declared process. The model would hold authority over money and systems of record. Cost and latency have no fixed bound. |
| A general workflow engine (BPMN, durable execution) | Durable retries and timers would be useful, but the POC only needs a linear run with one human wait. The engine would add infrastructure and still need the same per-step contracts. This is the natural production step if the step count or timers grow. |
| One "mega-prompt" per claim | The model would do the arithmetic, and the result would be hard to audit. One failure would lose the whole run instead of one step. |

## Code references

- [`src/core/orchestrator.ts`](../../src/core/orchestrator.ts): `Orchestrator`, `KeyedMutex`, `buildAgentContext`, `normalizeOutcome`, `statusOnResume`
- [`src/agents/registry.ts`](../../src/agents/registry.ts): `STEP_ORDER`, `STEP_HANDLERS`, `AGENT_ROSTER`
- [`src/core/agent.ts`](../../src/core/agent.ts): `StepHandler`, `StepOutcome`, `AgentContext`
- Tests: [`tests/core/orchestrator.test.ts`](../../tests/core/orchestrator.test.ts), [`tests/e2e/scenarios.test.ts`](../../tests/e2e/scenarios.test.ts)
