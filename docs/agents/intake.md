# Agent card — Submission (intake) agent

| | |
|---|---|
| **Id** | `intake-agent` (roster name "Submission Agent", kind `ai`) |
| **Owned steps** | `intake` (first step of the Process Charter, lane *Intake*, target 5 min) |
| **Charter controls** | `CTRL-FNOL-DATED`: the notice is dated on receipt and every gap is recorded for the §6D instructions |
| **Code** | [`src/agents/intake/`](../../src/agents/intake) |

## Purpose

Turn a first notice of loss (FNOL), from any channel, into a structured, adjudication-ready `IntakeResult`. That means: who is
claiming, which policy applies, what happened, when and where, what was damaged, how much is claimed, and exactly which information
is still missing. The agent extracts and normalizes. It does **not** decide coverage, liability, payment or fraud. That is the
verification agent's job.

## Inputs

- `ctx.claim.submission`: [`FnolSubmission`](../../src/core/types.ts). It has already been validated by the claim factory
  (`fnolSubmissionSchema` in [`src/core/claim-factory.ts`](../../src/core/claim-factory.ts)): a non-empty narrative of at most 20k
  characters, an ISO `receivedAt` not in the future, integer-cent estimates.
- `ctx.policies`: the [`PolicyRepository`](../../src/core/agent.ts) over the synthetic policy book in [`src/data/policies.ts`](../../src/data/policies.ts).

## Outputs

- `ctx.claim.intake`: [`IntakeResult`](../../src/core/types.ts). Fields: `claimant` {name, email?, phone?, `role` insured | third_party},
  `policyNumber?`, `lineOfBusiness?`, `lossDate?`, `lossType`, `lossLocation?`, `summary`, `damagedItems[]` (`DamagedItem`),
  `estimatedLossCents`, `injuriesReported`, `policeReportNumber?`, `missingInformation[]`, `completenessScore` 0..1, `confidence` 0..1,
  `extractedAt`, `mode`. `role` is `third_party` when the FNOL names a claimant whose email and name do not match the resolved
  policyholder's (a phone match counts only with a near-matching name; `claimantRole`, `claimantMatchesHolder`). Downstream,
  verification records no first-party amount for a third party and the review gate refuses to approve one
  ([ADR 0006](../adr/0006-human-in-the-loop-gate.md)). A household member who files under their own name is treated the same
  way: a person can deny the claim or request information, not approve it.
- `ctx.claim.compliance`: re-pointed at the policy's state with `rebaseJurisdiction` once the policy is known
  ([ADR 0010](../adr/0010-regulatory-profiles-with-verification-flags.md)).

## How it works

1. `extractFnol` runs a deterministic first pass over the narrative and attachments ([`extract.ts`](../../src/agents/intake/extract.ts)).
2. `resolvePolicy` looks for the policy in this order: the number on the form, then a number quoted in the narrative, then the
   policyholder's email, then the policyholder's name.
3. One LLM call extracts the claim.
4. In `llm` mode, if the policy is still unresolved, `resolvePolicy` runs again with identifiers the model found.
5. `buildIntakeResult` merges the sources, with this precedence: **structured form fields > LLM extraction > deterministic extraction**.
6. `assessIntake` builds a checklist from the loss type. It always includes policy number, date of loss, amount, contact and a signed
   proof of loss. It adds photos and an estimate for physical damage, a police report for theft or vandalism, and proof of ownership
   for theft. Every unmet item becomes a claimant-facing request in `missingInformation`.

## LLM usage

| Task | Effort | System prompt | Output schema |
|---|---|---|---|
| `fnol.extract` | `medium` | `INTAKE_SYSTEM_PROMPT` | `IntakeExtractionSchema`, both in [`src/agents/intake/prompt.ts`](../../src/agents/intake/prompt.ts) |

The per-call prompt (`buildIntakePrompt`) is compact JSON of the FNOL and a summary of the matched policy. Claimant-written values
(narrative, name, policy number, location, attachment names and descriptions) are fenced with `wrapUntrusted`, and the system prompt
ends with `UNTRUSTED_CONTENT_POLICY` ([`src/core/guardrails.ts`](../../src/core/guardrails.ts)).

## Deterministic fallback

`simulateIntakeExtraction` returns the same schema from `extractFnol`. It parses money mentions, classifies the loss type by keyword,
resolves relative dates against `receivedAt`, and extracts police report numbers, injury mentions (with negation), and items with
categories. Used in simulated mode and on every LLM fallback ([ADR 0003](../adr/0003-deterministic-simulation-for-every-llm-task.md)).

## Guardrails and controls

- Form fields always win over the model.
- Amounts are kept only when positive, are rounded to whole cents, and are capped at $100M (`sanitizeCents`).
- Item amounts are reallocated in whole cents so they always sum to the claimed total (`allocateCents`).
- Model "additional gaps" that repeat the deterministic checklist are dropped, and at most 3 are kept (`filterAdditionalGaps`).
- In `llm` mode, the model's confidence is averaged with a rules heuristic (`heuristicConfidence`), so an over-confident extraction
  cannot skip review. The model's summary is trimmed to 600 characters.
- Low completeness is allowed. The claim continues, and the human gate requests the information.

## Failure modes and how they surface

| Situation | Surfaces as |
|---|---|
| No policy matched | Not a failure: `policy.unresolved` audit event, a "Policy number…" request in `missingInformation`, and the jurisdiction stays `UNKNOWN` (finding `JURISDICTION_UNRESOLVED` at close) |
| Policy found by email or name only | A "please confirm the policy number" gap; the method is recorded on `policy.resolved` |
| LLM refusal, error or invalid output | `llm.generate` with `mode: "simulated"` and a `fallbackReason`; the step still completes |
| Unexpected exception | Step `failed` (bounded message), claim `failed`; `advance()` retries |

## Human oversight points

Any non-empty `missingInformation` blocks straight-through processing. It is a routing reason in the grade and a blocker in the gate
([ADR 0006](../adr/0006-human-in-the-loop-gate.md)). The reviewer typically answers with `request_info`.

## Metrics it influences

- The assayer's **data quality** dimension (completeness, extraction confidence) and the intake agent score.
- Routing ("Intake missing: …") and therefore the **straight-through rate**.
- The acknowledgment letter's list of documents needed (§6D).

## Audit events

`llm.generate` (task `fnol.extract`), `policy.resolved` / `policy.unresolved`, `compliance.jurisdiction.resolved` (when the state
changes), `intake.extracted` (counts and scores only, never the narrative). Plus the orchestrator's `step.*` events.

## Code map

| File | Role |
|---|---|
| [`index.ts`](../../src/agents/intake/index.ts) | `intakeStep`, `resolvePolicy`, `assessIntake`, `buildIntakeResult`, `simulateIntakeExtraction`, `filterAdditionalGaps` |
| [`extract.ts`](../../src/agents/intake/extract.ts) | Deterministic extraction: `extractFnol`, `extractLossAmount`, `extractLossDate`, `classifyLossType`, `allocateCents`, `LOSS_TYPES`, `ITEM_CATEGORIES` |
| [`prompt.ts`](../../src/agents/intake/prompt.ts) | `INTAKE_SYSTEM_PROMPT`, `IntakeExtractionSchema`, `buildIntakePrompt` |
| [`format.ts`](../../src/agents/intake/format.ts) | `formatUsd` |

## Tests

[`tests/agents/intake.test.ts`](../../tests/agents/intake.test.ts): extraction rules, policy resolution, gap checklist, all five demo
scenarios, audit evidence, determinism, and `llm`-mode merging and sanitization with a stub client. End to end:
[`tests/e2e/scenarios.test.ts`](../../tests/e2e/scenarios.test.ts).
