# ADR 0002 — Structured outputs, and code owns the numbers

- **Status:** Accepted
- **Applies to:** Meridian v0.1.0 (proof of concept)
- **Related:** [ADR 0001](0001-code-orchestrated-workflow.md) · [ADR 0003](0003-deterministic-simulation-for-every-llm-task.md) · [ADR 0011](0011-model-configuration-effort-refusal-fallback.md)

## Context

The numbers that matter in a claim are the payable amount, the limit and deductible arithmetic, the regulatory deadlines, and the
routing thresholds. Each has one right answer that follows from the policy and the facts. A language model is good at reading a
messy first notice of loss, weighing ambiguous evidence, and writing a clear rationale or letter. It is not a reliable calculator,
and its output must not be able to push a claim past a control.

## Decision

1. **Every model call returns a schema-validated object.** `ctx.llm.generate({ agent, task, system, prompt, schema, simulate, effort })`
   (contract in [`src/core/agent.ts`](../../src/core/agent.ts)) sends a Zod schema through `client.beta.messages.parse` with
   `betaZodOutputFormat(schema)` ([`src/core/llm.ts`](../../src/core/llm.ts)). The parsed output is then checked again with
   `schema.safeParse`. The schemas use only object, string, number, boolean, enum and array, with every field required, and express
   "none" as `""`, `0` or `[]` (the rule is in the `LlmRequest.schema` doc comment).
2. **The model supplies judgment, extraction and prose. Code computes every amount, date and threshold, and clamps whatever the model returns.**

| Agent | The model supplies | Code computes or enforces |
|---|---|---|
| Intake ([`src/agents/intake`](../../src/agents/intake)) | Extraction of claimant, loss type, date, items, amount, gaps, summary, confidence (`IntakeExtractionSchema`) | Structured form fields win over the model, and the model wins over the regex extraction (`buildIntakeResult`). Amounts are kept only when positive, and capped at $100M. Item amounts are reallocated in whole cents so they sum to the claimed total. Model-suggested gaps that repeat the deterministic checklist are dropped, and at most 3 are kept (`filterAdditionalGaps`). The model's confidence is averaged with a rules heuristic. |
| Verification ([`src/agents/verification`](../../src/agents/verification)) | Recommendation, rationale, extra risk indicators, exclusion concerns, confidence (`VerificationJudgmentSchema`) | The rules engine (`evaluateClaim` in `rules.ts`) checks the policy period, the matching coverage, exclusions, documents and fraud signals, and computes the payable amount in `computePayout` / `payoutBreakdown`. The intended rule is payout = min(loss − deductible, limit), floored at 0, with a coverage's special sub-limit applied where one exists. The function is the source of truth. `finalRecommendation` lets the model only move the result toward caution (approve → investigate). A model "deny" on a claim the rules find covered becomes "investigate". Extra indicators cannot reuse a rule-owned code and are capped at 5. An exclusion concern counts only if it quotes a provision on this policy verbatim, and then becomes a medium `POSSIBLE_EXCLUSION` signal, never a denial. Confidence is clamped to [rules − 0.20, rules + 0.10]. |
| Assayer ([`src/agents/assayer`](../../src/agents/assayer)) | Claim-file narrative, recommendations, and optional point deductions (`GradingNarrativeSchema`) | All six dimension scores and the routing decision come from rules (`computeRuleGrade`). The model may only **deduct** 0–15 points from `decision_quality` and `explainability` (`clampDeduction`). Routing is recomputed after deductions, so the model can send a claim to a person but never past a control. |
| Communications ([`src/agents/comms`](../../src/agents/comms)) | One opening paragraph per letter (`LetterOpeningSchema`) | Templates build every regulatory element: dates, amounts, provisions, forms, deadlines ([`templates.ts`](../../src/agents/comms/templates.ts)). The prompt replaces dollar amounts with `[amount]` and fences claimant-derived text as untrusted (`wrapUntrusted`). `screenOpening` rejects any opening that contains an amount, a day count, a year, a claim number, a link, markup, a greeting or "as an AI", or that falls outside 20–600 characters. It also applies the shared outbound screen (`screenModelText` in [`src/core/guardrails.ts`](../../src/core/guardrails.ts)). A rejected opening is replaced by the template opening. |

3. **Enforcement does not depend on the model complying.** Every guard above runs after `generate()` returns, so it works the same
   whether the output came from Claude or from the simulation ([ADR 0003](0003-deterministic-simulation-for-every-llm-task.md)).

## Consequences

**Positive**

- A model mistake cannot raise a payout, approve a claim the rules deny, lift a grade, or put a wrong deadline in a letter.
  The worst it can do is send the claim to a person.
- The money math is unit-tested directly (`computePayout` in [`tests/agents/verification.test.ts`](../../tests/agents/verification.test.ts)),
  and the guards are tested with stub LLM clients that return adversarial `llm`-mode output:
  - [`tests/agents/verification.test.ts`](../../tests/agents/verification.test.ts): "the model can escalate a clean claim to investigate, but cannot deny it or change the payout"; "a model 'approve' on the lapsed policy is still a deny with zero payout"
  - [`tests/agents/assayer.test.ts`](../../tests/agents/assayer.test.ts): "uses the model's narrative and clamps its deductions to 0..15 (it can never raise a score)"
  - [`tests/agents/intake.test.ts`](../../tests/agents/intake.test.ts): "keeps structured FNOL fields, sanitizes model output, and reallocates items to the claimed total"
  - [`tests/agents/comms.test.ts`](../../tests/agents/comms.test.ts): opening screening and `generatedBy` recording
- The simulation can produce exactly the same schema, which is what makes the offline mode possible ([ADR 0003](0003-deterministic-simulation-for-every-llm-task.md)).

**Negative**

- The rules are the ceiling. If they miss an exclusion phrased in an unusual way, the model can only raise a concern, not deny.
  The Calibration Log ([ADR 0005](0005-governed-process-charter-and-calibration-log.md)) is how such misses come back as proposed controls.
- The restricted schemas (no optional fields, unions or bounds) need mapping code from the `""`/`0`/`[]` sentinels to domain types.
- Duplicated logic: the verification prompt describes rules that also live in code. If the prompt and code drift apart, the output
  is still safe (code wins), but the rationale may read worse.

## Alternatives considered

| Option | Why not |
|---|---|
| Let the model compute payouts and deadlines, and verify afterwards | Every check would need a recomputation anyway, so the rules would exist twice and the model's number would never be trusted. |
| Free-text output parsed with regexes | Brittle, and impossible to validate or simulate with the same shape. |
| Tool calls for arithmetic (calculator tool) | Gives the model authority over which numbers to compute. Here the numbers are fully determined by the facts, so there is nothing for the model to choose. |

## Code references

- [`src/core/llm.ts`](../../src/core/llm.ts): `ClaudeLlm.generate` (`client.beta.messages.parse`, `betaZodOutputFormat`, `safeParse`)
- [`src/agents/verification/index.ts`](../../src/agents/verification/index.ts): `finalRecommendation`, `reconcileVerification`; [`rules.ts`](../../src/agents/verification/rules.ts): `evaluateClaim`, `computePayout`
- [`src/agents/assayer/grading.ts`](../../src/agents/assayer/grading.ts): `computeRuleGrade`, `clampDeduction`, `gradeClaim`
- [`src/agents/intake/index.ts`](../../src/agents/intake/index.ts): `buildIntakeResult`, `filterAdditionalGaps`
- [`src/agents/comms/prompt.ts`](../../src/agents/comms/prompt.ts): `screenOpening`, `buildOpeningPrompt`; [`src/core/guardrails.ts`](../../src/core/guardrails.ts): `wrapUntrusted`, `screenModelText`, `detectPromptInjection`
- The model-boundary threat model (prompt injection, outbound screening) is covered in [`docs/SAFETY.md`](../SAFETY.md)
