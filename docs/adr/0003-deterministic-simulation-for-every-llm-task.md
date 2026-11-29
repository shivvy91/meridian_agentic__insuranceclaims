# ADR 0003 — A deterministic simulation for every LLM task

- **Status:** Accepted
- **Applies to:** Meridian v0.1.0 (proof of concept)
- **Related:** [ADR 0002](0002-structured-outputs-code-owns-the-numbers.md) · [ADR 0007](0007-mock-by-default-integrations.md) · [ADR 0011](0011-model-configuration-effort-refusal-fallback.md)

## Context

The POC has to run in three settings:

- in CI, with no API key and no network;
- in a demo, where it has to work every time;
- in production-like use, where the model can refuse, time out, hit `max_tokens`, or return output that fails validation.

An AI step that simply fails in any of these cases would make the claim run brittle. A silent fallback would be worse, because the
claim file could no longer say who made a decision.

## Decision

**Every model call carries its own deterministic fallback.** `LlmRequest.simulate` in [`src/core/agent.ts`](../../src/core/agent.ts)
is a rules engine that returns *the same schema* as the model. `generate()` runs it whenever the model's answer cannot be used,
and records why.

| Task label | Agent | Simulation |
|---|---|---|
| `fnol.extract` | intake | `simulateIntakeExtraction`: regex and keyword extraction in [`src/agents/intake/extract.ts`](../../src/agents/intake/extract.ts) (`extractFnol`: amounts, loss-type keywords, dates relative to `receivedAt`, police report numbers, injuries, items) |
| `claim.verify` | verification | `simulateJudgment`: the rules' recommendation and confidence, with a rationale built from the findings (`buildRuleRationale`) |
| `grade.pre_decision`, `grade.final` | assayer | `simulatedNarrative` / `simulatedRecommendations` with zero deductions |
| `letter.opening.<kind>` | comms | `templateOpening(kind, …)` from [`templates.ts`](../../src/agents/comms/templates.ts) |

**Fallback reasons** are set in [`src/core/llm.ts`](../../src/core/llm.ts), returned as `LlmResult.fallbackReason`, and written to
the ledger by each agent's `llm.generate` audit event:

| `fallbackReason` | When |
|---|---|
| `simulated_mode` | No key, or `MERIDIAN_LLM_MODE=simulated` (the `SimulatedLlm` client) |
| `model_discovery_failed:<tag>` | `ANTHROPIC_MODEL` is unset and the Models API lookup failed |
| `refusal:<category>` | Final `stop_reason: "refusal"`, after any server-side fallback ([ADR 0011](0011-model-configuration-effort-refusal-fallback.md)) |
| `max_tokens` | The output was truncated |
| `unparseable_output` | `parsed_output` was null |
| `schema_validation_failed` | `parsed_output` did not pass `schema.safeParse` |
| `api_error:<status \| network \| ErrorName>` | Any API or network error left after the SDK's own retries |

The result's `mode` (`"llm"` or `"simulated"`) is copied onto the agent's output (`IntakeResult.mode`, `VerificationResult.mode`,
`GradeReport.mode`, `CommunicationRecord.generatedBy`) and onto the step state. A reader can always tell which engine produced a
field.

## Consequences

**Positive**

- `npm run demo` and `npx vitest run` work fully offline. `tests/setup.ts` forces `MERIDIAN_LLM_MODE=simulated` and removes every key.
  In the demo's `audit.json`, all 32 `llm.generate` events carry `fallbackReason: "simulated_mode"`.
- A refusal or outage on one call costs that step its model judgment. It does not fail the claim. Under [ADR 0002](0002-structured-outputs-code-owns-the-numbers.md)
  the simulated answer stays within the same guards, so the fallback is never less safe than the model.
- The simulation makes a regression baseline: the five demo scenarios reach their expected paths with no model at all
  ([`tests/e2e/scenarios.test.ts`](../../tests/e2e/scenarios.test.ts)).

**Negative**

- Two implementations per task. The simulations are good enough for the scripted scenarios, but they are regex and keyword engines,
  and on narratives unlike the demos they will extract less than the model does.
- A quiet fallback can hide an outage. Each reason is recorded, and the fallback rate is computed from the ledger's `llm.generate`
  events by `summarizeLlmTelemetry` ([`src/core/telemetry.ts`](../../src/core/telemetry.ts)). It is served at `GET /api/ai/telemetry`
  and on the `/ai-ops` page, and offline-by-configuration calls are not counted as fallbacks there. Nothing *alerts* on a rising rate:
  someone has to look.
- The branches inside `ClaudeLlm.generate` (refusal, `max_tokens`, unparseable output, schema failure, API error, retry without the
  fallback parameter) **have no unit tests in this repo**. Agent tests inject stub `LlmClient`s, so they test how agents handle
  `llm`- and `simulated`-mode results, not the client's own branching.

## Alternatives considered

| Option | Why not |
|---|---|
| Fail the step when the model is unavailable | Every outage would create a backlog of failed claims, and CI would need a key. |
| Recorded fixtures ("cassettes") of real model responses for tests | Gives realistic outputs, but needs a key to refresh, drifts as models change, and is no help in production when the model is down. |
| Retry until the model answers | Unbounded latency, and a refusal is not a transient error. |

## Code references

- [`src/core/llm.ts`](../../src/core/llm.ts): `SimulatedLlm`, `ClaudeLlm.generate`, `simulateWith`, `errorTag`, `createLlmClient`
- [`src/core/config.ts`](../../src/core/config.ts): `llm.mode` resolution (`MERIDIAN_LLM_MODE`, `ANTHROPIC_API_KEY`)
- [`src/core/telemetry.ts`](../../src/core/telemetry.ts): `classifyFallbackReason`, `summarizeLlmTelemetry`; [`src/app/api/ai/telemetry/route.ts`](../../src/app/api/ai/telemetry/route.ts)
- Simulations: [`src/agents/intake/index.ts`](../../src/agents/intake/index.ts) `simulateIntakeExtraction`; [`src/agents/verification/index.ts`](../../src/agents/verification/index.ts) `simulateJudgment`; [`src/agents/assayer/grading.ts`](../../src/agents/assayer/grading.ts) `simulatedNarrative`; [`src/agents/comms/templates.ts`](../../src/agents/comms/templates.ts) `templateOpening`
- Tests: [`tests/agents/intake.test.ts`](../../tests/agents/intake.test.ts) and [`tests/agents/comms.test.ts`](../../tests/agents/comms.test.ts) assert `fallbackReason: "simulated_mode"` on the audited call
