# ADR 0011 — Model configuration via `ANTHROPIC_MODEL` or Models-API discovery, explicit effort, server-side refusal fallback

- **Status:** Accepted
- **Applies to:** Meridian v0.1.0 (proof of concept)
- **Related:** [ADR 0002](0002-structured-outputs-code-owns-the-numbers.md) · [ADR 0003](0003-deterministic-simulation-for-every-llm-task.md)

## Context

The AI agents call Claude through the Anthropic TypeScript SDK (`@anthropic-ai/sdk`, declared as `^1.14.0` in `package.json`).
Three operational questions follow:

- **Which model?** A model id hard-coded in source goes stale, and it is a deployment decision, not a code decision.
- **How much reasoning per call?** Extraction, coverage judgment, grading and letter openings need different depth. The API's default
  effort also differs between models, so relying on it makes behavior depend on whichever model happens to be configured.
- **What happens on a refusal?** Insurance narratives can include injuries, theft and fraud indicators. A safety classifier may
  occasionally decline a legitimate request, and a refused call must not stall a regulated deadline.

## Decision

All of this lives in one module, [`src/core/llm.ts`](../../src/core/llm.ts). Agents only see the `LlmClient` interface from
[`src/core/agent.ts`](../../src/core/agent.ts).

1. **The model is configuration.**
   - `ANTHROPIC_MODEL`, when set, is used as is.
   - Otherwise `resolveModel()` lists the Models API (`client.models.list()`), picks the newest entry by `created_at` whose id contains
     `opus` (or the newest model overall if none does), and caches the result per process.
   - A failed discovery is not cached, so the next call retries. That call falls back to simulation with reason
     `model_discovery_failed:<tag>`.
   - **No model identifier appears anywhere in the source.** The resolved id is recorded on each `llm.generate` audit event (`detail.model`)
     and reported by `GET /api/integrations`.
2. **Effort is explicit per task.** It is sent as `output_config.effort` alongside the structured-output `format`:

| Task | Agent | `effort` | Why |
|---|---|---|---|
| `fnol.extract` | intake | `medium` | Extraction from one narrative; the rules backfill and clamp the result |
| `claim.verify` | verification | `high` | Coverage judgment and risk indicators; the most consequential judgment |
| `grade.pre_decision`, `grade.final` | assayer | `high` | Reviewing a whole run and deciding whether to deduct points |
| `letter.opening.<kind>` | comms | `low` (with `maxTokens: 1024`) | 2–3 sentences of tone; screened afterwards |

   `max_tokens` defaults to 16,000 per non-streaming request. Thinking is not configured explicitly; depth is steered through effort.
3. **Prompt caching on the stable system prompt.** Each call sends `system` as a single text block with
   `cache_control: { type: "ephemeral" }`. The rule in [`docs/BUILD_SPEC.md`](../BUILD_SPEC.md) § 0 is that system prompts are stable
   constants (`INTAKE_SYSTEM_PROMPT`, `VERIFICATION_SYSTEM_PROMPT`, `GRADING_SYSTEM_PROMPT`, `COMMS_SYSTEM_PROMPT`), with every claim
   fact in the per-call `prompt`. `usage.cache_read_input_tokens` is recorded as `usage.cacheReadTokens`.
4. **Server-side refusal fallback is on by default.**
   - Requests carry the beta `server-side-fallback-2026-07-01` with `fallbacks: "default"`, which lets the API re-run a declined request
     on a fallback model chosen by refusal category, inside the same call. `ANTHROPIC_SERVER_FALLBACK=false` turns it off.
   - If the platform or model rejects the parameter (a `BadRequestError` that mentions "fallback"), the client retries once without it
     and remembers that for the rest of the process.
   - `servedByFallbackModel` is derived from `usage.iterations` entries of type `fallback_message`.
   - A *final* `stop_reason: "refusal"` (the whole chain declined) falls back to the deterministic simulation, with reason
     `refusal:<stop_details.category>`. `stop_reason` is checked before the output is read.
5. **Client settings.** `new Anthropic({ timeout: 120_000, maxRetries: 2 })`: a 2-minute timeout per attempt, with the SDK's own
   retries before Meridian falls back.

## Consequences

**Positive**

- A model upgrade is an environment change. The audit trail records which model produced each output.
- Effort is a reviewable per-task decision, not a hidden default that changes with the model.
- Refusals degrade to the guarded deterministic path ([ADR 0003](0003-deterministic-simulation-for-every-llm-task.md)) and are audited
  with their category, so a claim never waits on a declined call.

**Negative**

- **Auto-discovery is non-deterministic over time.** A newly released model is picked up on the next process start, without review.
  For anything beyond a demo, set `ANTHROPIC_MODEL` explicitly.
- The `/opus/i` name match is a heuristic over model ids.
- `servedByFallbackModel` is computed but not written to the audit event. Only `model` (which reflects the response's model) is recorded.
- The prompt-cache benefit is unmeasured in this repo. Caching only applies above a model-dependent minimum prefix length, and none of
  the four system prompts has been checked against it.
- None of the `llm`-mode behavior has run against the live API inside this repo's tests: discovery, effort, caching, fallback.
  CI is simulated by design ([ADR 0003](0003-deterministic-simulation-for-every-llm-task.md)).

## Alternatives considered

| Option | Why not |
|---|---|
| Hard-code a model id | Goes stale, and puts a deployment decision in source. |
| Leave effort at the API default | The default differs between models, so behavior would change silently on a model change. |
| Client-side refusal retry on a second hard-coded model | Needs a maintained model list. Server-side `fallbacks: "default"` routes by refusal category instead. |
| Fail the step on refusal | Stalls a regulated deadline over a classifier decision that a deterministic path can cover. |

## Code references

- [`src/core/llm.ts`](../../src/core/llm.ts): `ClaudeLlm` (`resolveModel`, `generate`), `FALLBACK_BETA`, `createLlmClient`
- [`src/core/config.ts`](../../src/core/config.ts): `llm.model` (`ANTHROPIC_MODEL`), `llm.serverFallback` (`ANTHROPIC_SERVER_FALLBACK`), `llm.mode`
- Effort per task: [`src/agents/intake/index.ts`](../../src/agents/intake/index.ts), [`src/agents/verification/index.ts`](../../src/agents/verification/index.ts), [`src/agents/assayer/grading.ts`](../../src/agents/assayer/grading.ts), [`src/agents/comms/index.ts`](../../src/agents/comms/index.ts) (`writeOpening`)
- [`src/core/runtime.ts`](../../src/core/runtime.ts): `integrationStatus` (reports the resolved model, 2 s timeout)
