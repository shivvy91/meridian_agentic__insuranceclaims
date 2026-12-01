# AI governance: how Meridian fits an insurer's AI program

> **Proof of concept · not legal advice · not a compliance certification.** This document maps public regulatory
> *expectations* to mechanisms that exist in this repository and the evidence they produce. It does not claim that
> Meridian, or any insurer using it, complies with any law, regulation or bulletin. Regulatory summaries below come
> from secondary sources (law-firm and NAIC summaries) unless stated otherwise. The primary NAIC texts could not be
> retrieved from the environment this was written in. Confirm every point with counsel and with the current text
> adopted in each state. The insurer, people and policies in the code are fictitious.

**Contents**

1. [Scope: what counts as "the AI system" here](#1-scope-what-counts-as-the-ai-system-here)
2. [Regulatory context](#2-regulatory-context)
3. [Decision authority: what the model can and cannot do](#3-decision-authority-what-the-model-can-and-cannot-do)
4. [AIS Program control matrix](#4-ais-program-control-matrix)
5. [NAIC MDL-902 claims-handling controls matrix](#5-naic-mdl-902-claims-handling-controls-matrix)
6. [Model risk management lifecycle](#6-model-risk-management-lifecycle)
7. [Evidence an examiner could pull today](#7-evidence-an-examiner-could-pull-today)
8. [Gap summary](#8-gap-summary)
9. [Sources](#9-sources)

---

## 1. Scope: what counts as "the AI system" here

Meridian adjudicates first-party property and casualty claims. Claims handling is a regulated insurance practice, and
Meridian's AI components support consequential decisions in it: whether a claim is paid, how much, and who decides.
For governance purposes, *the AI system* is the whole pipeline, not just the model calls:

| Layer | What it is | Where |
|---|---|---|
| Orchestration | Executes the governed Process Charter step by step; persists after every step; per-claim mutex | [`src/core/orchestrator.ts`](../src/core/orchestrator.ts) |
| LLM-assisted agents (4) | Submission (intake), Verification, Communications (roster kind `ai`), and the Assayer (roster kind `governance`, which uses the LLM for its grading narrative and, outside the claim pipeline, for Sourcebook drafting). Each calls Claude through one client with structured outputs, and each has a deterministic simulation that produces the same schema | [`src/agents/registry.ts`](../src/agents/registry.ts) (`AGENT_ROSTER`), [`src/core/llm.ts`](../src/core/llm.ts), [`src/insights/sourcebook/`](../src/insights/sourcebook) |
| Integration agents (3) | Stripe payouts, Salesforce FSC, Vercel ops. Mock by default; live only on explicit opt-in | [`src/integrations/`](../src/integrations), [`src/core/config.ts`](../src/core/config.ts) |
| Governance agents | Assayer: Process Charter, conformance, grading, routing, Calibration Log. Compliance agent: MDL-902 clocks, attestation, audit pack | [`src/agents/assayer/`](../src/agents/assayer), [`src/agents/compliance/`](../src/agents/compliance) |
| Human gate | Approve / adjust / deny (provision required) / request information | [`src/core/hitl.ts`](../src/core/hitl.ts) |
| Evidence | SHA-256 hash-chained audit ledger, calibration log, versioned Process Charter | [`src/core/ledger.ts`](../src/core/ledger.ts), [`src/agents/assayer/`](../src/agents/assayer) |

The five LLM tasks, as recorded in the ledger's `llm.generate` events:

| Task label | Agent | Effort | Output schema | Model's contribution |
|---|---|---|---|---|
| `fnol.extract` | intake-agent | medium | [`src/agents/intake/prompt.ts`](../src/agents/intake/prompt.ts) | Extraction from the FNOL narrative. Structured FNOL fields win over extraction |
| `claim.verify` | verification-agent | high | [`src/agents/verification/prompt.ts`](../src/agents/verification/prompt.ts) | Judgment, rationale, extra risk signals. Coverage and payout math are computed in code |
| `grade.pre_decision`, `grade.final` | assayer-agent (`grade.final` runs inside `compliance_close`, so its ledger actor is compliance-agent) | high | [`src/agents/assayer/prompt.ts`](../src/agents/assayer/prompt.ts) | Claim-file narrative and recommendations. May only *deduct* points |
| `letter.opening.<kind>` | comms-agent | low | [`src/agents/comms/prompt.ts`](../src/agents/comms/prompt.ts) | One opening paragraph, screened in code. The regulatory skeleton of every letter is a code template |
| `charter.draft_from_source` | assayer-agent (no claim; run on request from the Sourcebook) | medium | [`src/insights/sourcebook/prompt.ts`](../src/insights/sourcebook/prompt.ts) | Drafted findings from one pasted document: a kind, a step, a one-sentence statement and the sentence it rests on. Verified in code; a finding can become only a *proposed, declared* control, filed and accepted by people. See [§3.1](#31-the-sourcebook-drafting-task) |

## 2. Regulatory context

### 2.1 NAIC Model Bulletin: *Use of Artificial Intelligence Systems by Insurers*

What the secondary sources report:

- **Adopted December 4, 2023** by the NAIC membership, at its Fall National Meeting
  ([NAIC newsroom](https://content.naic.org/article/naic-members-approve-model-bulletin-use-ai-insurers);
  [Sullivan & Cromwell summary](https://www.sullcrom.com/SullivanCromwell/_Assets/PDFs/Memos/NAIC-Model-Bulletin-Use-AI-Insurers.pdf)).
- **It is guidance, not a model law.** It takes effect only when a state insurance department issues its own version,
  so the wording and effect vary by state ([Holland & Knight](https://www.hklaw.com/en/insights/publications/2025/05/the-implications-and-scope-of-the-naic-model-bulletin);
  [Quarles](https://www.quarles.com/newsroom/publications/nearly-half-of-states-have-now-adopted-naic-model-bulletin-on-insurers-use-of-ai)).
- **A written AIS Program is expected.** Insurers are expected to develop, implement and maintain a written program for the
  responsible use of AI systems that make or support decisions in regulated insurance practices. Summaries describe the
  program as covering **governance**, **risk management and internal controls**, and **third-party AI systems and data**.
  Its scope is meant to be proportionate to the insurer's use of AI and the risk that use poses
  ([Holland & Knight](https://www.hklaw.com/en/insights/publications/2025/05/the-implications-and-scope-of-the-naic-model-bulletin);
  [Quarles](https://www.quarles.com/newsroom/publications/nearly-half-of-states-have-now-adopted-naic-model-bulletin-on-insurers-use-of-ai);
  [Sullivan & Cromwell](https://www.sullcrom.com/SullivanCromwell/_Assets/PDFs/Memos/NAIC-Model-Bulletin-Use-AI-Insurers.pdf)).
- **Regulators can ask for documentation.** As summarized by Sullivan & Cromwell, the bulletin's "Regulatory Oversight
  and Examination Considerations" section lists the information and documentation a regulator may request about an
  insurer's development, use and oversight of AI systems. Holland & Knight's takeaway is that insurers should be ready
  to produce that documentation.
- **Vendors stay the insurer's responsibility.** As summarized by Holland & Knight, the bulletin places no direct
  requirements on third-party vendors. Insurers remain responsible for diligence on, and contracts with, the AI and data
  vendors they rely on.
- **Adoption.** The NAIC keeps an adoption map, *Implementation of NAIC Model Bulletin: Use of Artificial Intelligence
  Systems by Insurers*, with a status date of May 1, 2026
  ([NAIC map](https://content.naic.org/sites/default/files/legal-adoption-map-ai-model-bulletin.pdf)). Secondary
  summaries put formal adoption around that date at about two dozen jurisdictions, some adopting it with modifications.
  Quarles counted 24 states as of March 2025, and Mayer Brown's April 2026 recap reports 24 states plus D.C.
  ([Mayer Brown](https://www.mayerbrown.com/en/insights/publications/2026/04/us-naic-spring-2026-national-meeting-highlights-innovation-cybersecurity-and-technology-h-committee-update)).
  Check the NAIC map for current status.

The matrix in §4 uses the three program areas named above as its spine. The rows beneath them describe common
expectations of a model-risk program in plain terms: inventory, validation, monitoring, oversight, documentation and
fairness. They are not quotations from the bulletin.

### 2.2 NAIC MDL-902: *Unfair Property/Casualty Claims Settlement Practices Model Regulation*

MDL-902 supplies the timeliness and documentation rules Meridian enforces in code. The section facts in §5 are taken
verbatim from the header of [`src/core/regulatory.ts`](../src/core/regulatory.ts), which cites the model text
(<https://content.naic.org/sites/default/files/model-law-902.pdf>). MDL-902 is also a model: each state adopts its own
version. See the state-variation caveat in §5.

## 3. Decision authority: what the model can and cannot do

A governance reviewer's first question is where model output can change an outcome. In Meridian the answer is narrow
by construction, and each limit is enforced in code. The rationale is recorded in ADRs
[0002](adr/0002-structured-outputs-code-owns-the-numbers.md) (code owns the numbers),
[0006](adr/0006-human-in-the-loop-gate.md) (human-in-the-loop gate) and
[0011](adr/0011-model-configuration-effort-refusal-fallback.md) (model configuration and refusal fallback).

| Decision | Who decides | Bound enforced in code |
|---|---|---|
| Payable amount | Code: `min(max(0, loss − deductible), limit)`, with special sub-limits | Model output never feeds the payout. A reviewer may adjust it, but only up to the matched coverage limit (`assertWithinCoverage`, [`src/core/hitl.ts`](../src/core/hitl.ts)). A third-party claimant is owed nothing under the insured's first-party coverage: verification records $0, and the gate refuses to approve or adjust a third-party claim (`THIRD_PARTY_PAYMENT_REFUSAL`); the reviewer denies or requests information |
| Recommendation (approve / deny / investigate) | Coverage rules | `finalRecommendation` ([`src/agents/verification/index.ts`](../src/agents/verification/index.ts)): a rules `deny` or `investigate` is final. The model can only escalate `approve` to `investigate`. It can never produce a denial or an approval on its own |
| Risk signals and fraud score | Rules | Model-proposed signals are sanitized and appended, so they can only raise the score |
| Routing (straight-through vs human) | Assayer rules, then re-checked by the gate | Straight-through requires: recommendation approve, payout ≤ $5,000, grade ≥ 85, fraud ≤ 0.25, no critical deviation, no missing information. `straightThroughBlockers` re-checks the hard limits independently ([`src/core/hitl.ts`](../src/core/hitl.ts)). `MERIDIAN_ROUTING_MODE=always_human` turns straight-through off entirely |
| Grade | Six-dimension rules engine | The model may deduct 0–15 points from `decision_quality` and `explainability` only (`clampDeduction`, [`src/agents/assayer/grading.ts`](../src/agents/assayer/grading.ts)). A negative "deduction" is clamped to 0 |
| Denial | A human, always | A denial requires a provision (Zod schema in `src/core/hitl.ts`). The decision-notice step fails on any denial without one (`CTRL-DENIAL-PROVISION`) |
| Letter content | Code templates | The model writes only an opening paragraph. `screenOpening` ([`src/agents/comms/prompt.ts`](../src/agents/comms/prompt.ts)) rejects amounts, deadlines, identifiers, links, markup and overlong text, and falls back to the template |
| Process Charter changes | A human governance lead | Proposals come from three places: the Calibration Log (automatically, from reviewer corrections), an impact study a person files from a proving run, and a Sourcebook finding a person files. Only `resolveAmendment` (a person) applies one ([`src/agents/assayer/charter.ts`](../src/agents/assayer/charter.ts)). A threshold change only ever tightens: filing refuses a value that does not tighten the routing in force, and acceptance checks again against the charter as it stands, refusing a stale amendment with 409 (`assertThresholdStillTightens`) |
| Drafting from documents (Sourcebook) | The model drafts; code verifies; one person files and a person accepts | The model's findings are text only. Code checks every one (§3.1), and the only change a finding can become is a proposed `add_control`: a declared control with no evaluator. No code path turns a finding into an `adjust_threshold` ([`src/insights/sourcebook/index.ts`](../src/insights/sourcebook/index.ts)) |

Straight-through processing can only **approve** low-value, clean claims. No claim is ever denied without a person.

### 3.1 The Sourcebook drafting task

`charter.draft_from_source` is the one LLM task added by Process Insights, and the only one that does not run inside a claim. A
person pastes a document (a procedure, interview notes, a policy memo, a regulation excerpt) and asks for a draft; the task returns
findings, each a `control`, `exception_path` or `open_question` with a charter step, a one-sentence statement and the sentence of the
document it rests on. Design record: [ADR 0015](adr/0015-sourcebook-grounded-drafting.md); feature doc:
[docs/insights/sourcebook.md](insights/sourcebook.md).

| | |
|---|---|
| **May** | Read the fenced document, the charter's step ids and labels, and the existing controls; draft at most 25 findings, each quoting the sentence it rests on |
| **May not** | Supply a regulatory reference, propose a threshold, payout, limit, score or grade, file anything, or change the charter. The system prompt says so, and code makes it impossible: the output schema has no field for any of it |
| **Input handling** | The document and its title are untrusted. Both are fenced with `wrapUntrusted`, the system prompt ends with `UNTRUSTED_CONTENT_POLICY`, and `detectPromptInjection` screens title and text. A flagged document is drafted all the same: the run is marked `injectionSuspected`, a note says so, and the flag is repeated in the description of any amendment filed from it |
| **Output schema** | `{ findings: { kind, step, statement, quote, controlKind }[] }` with `z.object`, `z.array`, `z.enum` and `z.string` only, every field required (`"none"` stands for not applicable) ([`prompt.ts`](../src/insights/sourcebook/prompt.ts)) |
| **Deterministic simulation** | A rule-based extractor ([`extract.ts`](../src/insights/sourcebook/extract.ts)): it splits the text into sentences with offsets, keeps those that read like an obligation (must, shall, never, only after, within N days, requires sign-off), a conditional (if, unless, except when) or an open question, maps each to a step with a lexicon built from the charter plus a fixed synonym table, and picks a control kind by pattern. It does not paraphrase. It is recall-limited, and every run made this way is labelled `simulated (rule-based extractor)` |
| **Verification in code** | Identical for the model and the extractor ([`verify.ts`](../src/insights/sourcebook/verify.ts)). In order, an entry is rejected when: the quotation is not in the stored document (whitespace and invisible characters ignored), is under 8 characters, or is over 600 once widened to its sentence (`quote_not_found`); the statement is empty, over 300 characters, or fails `screenModelText` (`unsafe_text`); a number in the statement is not in the quotation (`ungrounded_number`); the statement names a law, regulation, regulator or numbered provision and its quotation names none of that kind (`unsafe_text`); a control names no real step (`invalid_step`); it repeats a finding of the same kind and step already kept (`duplicate_in_run`); 25 are already kept, or it is past the 200th entry (`over_limit`). A kept quotation is stored as the document's own characters with its offsets |
| **Derived, never drafted** | `regulatoryRef` is attached only when the quotation itself cites a section of the model regulation that is an entry of the registry in [`src/core/regulatory.ts`](../src/core/regulatory.ts). A control whose wording is near-identical to an existing control on the same step (token-set Jaccard ≥ 0.6) is marked `already_covered` |
| **What a finding can become** | Only a **proposed** `add_control` amendment (`AMD-SRC.<STEP>-<nnn>`, origin `sourcebook`), filed by a named person through a separate request. Filing re-checks the document's hash, the quotation's offsets and the statement. A person must then accept it, and an accepted control is declared only: nothing evaluates it until someone writes an evaluator |
| **Audit** | `llm.generate` (task, model, fallback reason, usage, latency), `sourcebook.draft.completed` (counts by status, kind and rejection reason, the injection flag and categories), and on filing `charter.amendment.created` (ids and the source hash). No document text, quotation or statement enters the ledger |

A verified quotation proves that the sentence is in the document. It does not prove that the document is right, current, or the
insurer's policy: that is what the person filing and the person accepting are for.

## 4. AIS Program control matrix

Columns: the governance expectation (paraphrased, see §2.1), the Meridian mechanism (file paths), the evidence artifact
it leaves behind, and the gap that production would close. "When present" marks documentation that is being written
in parallel and may not exist in every checkout.

### 4.1 Governance

| Expectation | Meridian mechanism | Evidence artifact | Gap / what production adds |
|---|---|---|---|
| Written program, roles, accountability | This document. Every agent has a declared owner, steps, tools and live-switch env vars in `AGENT_ROSTER` ([`src/agents/registry.ts`](../src/agents/registry.ts)). Every ledger event carries an `actor` (agent, human handle, or system) | Agent cards ([`docs/agents/`](agents/README.md), when present); ADRs ([`docs/adr/`](adr/README.md)); `actor` on every audit event | No governance committee, charter, RACI or board reporting; that is organizational work. Reviewer identity is a free-text handle with no SSO. Production adds SSO with roles (adjuster, SIU, governance, auditor) and a named model-risk owner |
| Inventory of AI systems | `AGENT_ROSTER` (8 agents, kind `ai` / `integration` / `governance`). `integrationStatus()` reports each system's mode and missing env names, never values ([`src/core/runtime.ts`](../src/core/runtime.ts)) | Command Center roster (`/`), `GET /api/integrations`, agent cards | No model registry. In LLM mode the model id is recorded per call (`llm.generate.detail.model`), but no approval record links a model version to a validation result |
| Policies on where AI may decide | Decision-authority limits in §3, enforced in code. Routing mode `always_human` as a kill switch ([`src/core/config.ts`](../src/core/config.ts)) | `review.straight_through` events record every automated approval with its reasons | The thresholds ($5,000, 85, 0.25) are POC defaults, not calibrated on loss data |
| Change control over the process the AI executes | Governed Process Charter, versioned. A human accepts an amendment → `applyCharterChange` → minor version bump, changelog entry, `charter.amendment.resolved` and `charter.version.bumped` events. Routing in force is the *stricter* of operator config and the governed charter (`effectiveRouting`, [`src/agents/assayer/charter.ts`](../src/agents/assayer/charter.ts)). Prior versions are retained (`getCharterVersion`). **Before the decision:** a **Proving Run** replays the stored claims' routing against the proposed change and records which straight-through claims it would have sent to a person ([`src/insights/proving-run.ts`](../src/insights/proving-run.ts)); the acceptance cites that run in the ledger. The **Fineness Check** is shown for the charter as it would read after the change, on `/charter` and `/insights/proving`. **At the decision:** a threshold amendment overtaken by a stricter accepted one is refused as stale (409) and stays proposed for a person to reject. **After:** the Charter Redline attributes every difference between two versions to the accepted amendment and resolver behind it, and the Charter Dossier regenerates the procedure, BPMN and canonical JSON from any version, with a `charter.dossier.published` event when a person adopts them | `/charter` changelog; ledger events `charter.proving_run.completed`, `charter.amendment.proving_cited`, `charter.dossier.published`; `GET /api/charter/diff` (`unattributed` should be empty). In a run on a copy of the demo data, accepting the betterment amendment (`AMD-BETTERMENT_REMOVED-001`) moved the charter from **1.0.0 to 1.1.0** and added `CTRL-BETTERMENT-CHECK` to `verify`. See §7 | An accepted `add_control` amendment is declarative: the new control appears on the charter, but conformance only checks controls that code implements; the Hallmarks label each control replayed or declared-only. A proving run replays routing, not what a reviewer would have decided, and only the three governed thresholds are measurable. The Fineness Check informs the decision and does not block it. System prompts are versioned only in git |

### 4.2 Risk management and internal controls

| Expectation | Meridian mechanism | Evidence artifact | Gap / what production adds |
|---|---|---|---|
| Controls over AI outputs | "Code owns the numbers" (§3). Structured outputs validated against Zod schemas, with a second `safeParse` after the SDK parse ([`src/core/llm.ts`](../src/core/llm.ts)). Numeric model output is clamped. The Process Charter declares 15 controls (`CTRL-*`). Token-replay conformance ([`src/agents/assayer/conformance.ts`](../src/agents/assayer/conformance.ts)) and compliance evaluation ([`src/agents/compliance/evaluate.ts`](../src/agents/compliance/evaluate.ts)) check the ones code implements, including denial provision, payment after decision, four-eyes, acknowledgment, the MDL-902 clocks and file reconstructability | `verification.completed` records both `recommendation` and `rulesRecommendation`. `grading.completed` holds dimension scores and deviations. A blocked control writes `control.violation`. Comms `llm.generate` events record `openingAccepted` in LLM mode | The Sourcebook's drafted findings are verified in code before anyone sees them (§3.1). Prompt-injection guardrails ([`src/core/guardrails.ts`](../src/core/guardrails.ts)): claimant text, and Sourcebook documents, are fenced as untrusted data in LLM prompts (`wrapUntrusted`). Verification raises a deterministic high-severity `PROMPT_INJECTION_ATTEMPT` signal, so such claims always reach a person. Model-written letter text passes an outbound screen (`screenModelText`). The adversarial suite is in `tests/redteam/`, and the threat model in [`docs/SAFETY.md`](SAFETY.md) (when present). Heuristic detection is not complete detection; the authority limits in §3 are the real backstop |
| Validation before use | Vitest suite (unit, integration, end-to-end over all 5 demo scenarios, ledger tamper tests). Eval harness: `npm run eval`, with `npm run eval:ci` gating against `evals/thresholds.json`. `npm run check` = typecheck + tests + eval gate. CI ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)) runs typecheck, tests and build offline | CI logs; `evals/reports/latest.md` and [`docs/EVALS.md`](EVALS.md) (when present) | CI exercises the **deterministic simulation**, not Claude. The LLM path is scored only when someone runs the eval with `ANTHROPIC_API_KEY`. There is no independent validation function separate from the builders |
| Monitoring in production | Every LLM call is audited with task, model, fallback reason, token usage and latency. Dashboard metrics include straight-through rate, average grade, **human–agent agreement rate**, SLA met rate and open clocks (`computeMetrics`, [`src/core/metrics.ts`](../src/core/metrics.ts)). The conformance heatmap aggregates deviations per step (`aggregateConformance`). The ops check covers ledger integrity, SLA backlog and stuck claims ([`src/agents/ops/checks.ts`](../src/agents/ops/checks.ts)). AI telemetry summaries are computed from the ledger, not from in-process counters: mode mix, fallback rate by category, latency percentiles, token usage, a cost estimate when prices are configured, and AI-quality signals ([`src/core/telemetry.ts`](../src/core/telemetry.ts)) | `GET /api/metrics`, `GET /api/ai/telemetry`, the AI Operations page (`/ai-ops`), `/charter` heatmap, `ops.check` events, `llm.generate` events | No time series, alerting or drift statistics. `servedByFallbackModel` is returned by the LLM client but not yet written to the audit event |
| Process monitoring from the record (Process Insights) | Read models computed from the claim store and the ledger on every request, never stored ([ADR 0013](adr/0013-insights-as-derived-read-models.md)): the Trace Register (an event log, exportable as XES), Worked Paths (variants against the charter's edges), the Dwell and Rework Assay (waits, the review gate's dwell, rework per step), Deviation Drivers (single-attribute count comparisons for overrides, SLA breaches, rework and routing to a person), and Version Cohorts (the claims graded under two charter versions side by side, next to the proving-run prediction). The **Fineness Check** re-checks the active charter on every read: structure, controls, provenance, and integrity (the active document equals its version snapshot, the changelog is continuous, each accepted amendment has its `charter.version.bumped` event) | `/insights` pages; `GET /api/insights/*`, `GET /api/charter/fineness`; the Dossier's draft or final stamp | Counts, not rates, below 30 claims; driver rows are labelled anecdotal below 5 a side and carry no significance test; Version Cohorts report `insufficient_data` below 30 graded claims per version and run no change-point test. The integrity checks detect an at-rest edit of the active charter but do not make the pipeline fail closed. Nothing alerts. The seeded Proving Cohort that makes these views legible is synthetic and its reviewer behaviour is authored ([ADR 0014](adr/0014-synthetic-proving-cohort.md)) |
| Safe failure | Every LLM task falls back to its simulation. The reason is recorded (`simulated_mode`, `model_discovery_failed:*`, `refusal:<category>`, `max_tokens`, `unparseable_output`, `schema_validation_failed`, `api_error:<status>`). Server-side refusal fallback is on by default. The orchestrator turns exceptions into a `failed` step, retryable through `advance()` | `llm.generate.detail.fallbackReason`; `step.failed` events | No incident runbook or paging. A silent shift from `llm` to `simulated` mode should alert |
| Human oversight | HITL gate with four-eyes above the straight-through limit (`CTRL-FOUR-EYES-HIGH-VALUE`), review queue sorted by SLA urgency (`/review`). Every final human decision is compared with the agent recommendation in the Calibration Log ([`src/agents/assayer/calibration-log.ts`](../src/agents/assayer/calibration-log.ts)). A disagreement (direction change, or a payout delta over 5%) becomes a Charter amendment | `review.decided` and `calibration.recorded` events; `FOUR_EYES_HUMAN_APPROVAL` finding; `/charter` Calibration Log table | No QA sampling of straight-through claims, and no mitigation of automation bias (for example, hiding the agent recommendation on a sample of reviews) |
| Explainability | The verification rationale states the coverage, limit, deductible and arithmetic. Routing reasons are specific strings. The grade carries findings per dimension. Denial letters quote the provision relied on and the facts relied on | Claim file (`/claims/[id]`); audit pack; letters on file | Rationales are written for adjusters and examiners. Consumer-facing explanation is limited to the regulatory letters |
| Data minimization and privacy | The ledger sanitizes every `detail` on append (`sanitizeDetail`, [`src/core/ledger.ts`](../src/core/ledger.ts)): emails masked (`d***@example.com`), free-text keys (`narrative`, `bodyHtml`, `bodyText`, `prompt`, `system`, bank fields) replaced with `[redacted]`, strings capped at 400 characters. The audit pack exports letter **fingerprints** (SHA-256 of bodies), not bodies ([`src/agents/compliance/audit-pack.ts`](../src/agents/compliance/audit-pack.ts)). Live API keys are redacted from error messages. All data is synthetic | `tests/core/ledger.test.ts` ("minimizes PII on append"); audit-pack `communications[]` | The JSON document store is unencrypted, with no retention schedule and no data-subject request process. In LLM mode, claim facts are sent to the model provider under that provider's terms |
| Fairness and unfair discrimination | No protected-class attribute (race, religion, sex, age and so on) is collected or used as an input. The claimant name is used only to confirm the claimant is the named insured (a document check). The risk state selects the regulatory clock profile. Coverage, payout and routing rules use policy terms, amounts, dates, documents and claim history | Rules in [`src/agents/verification/rules.ts`](../src/agents/verification/rules.ts); [`src/core/types.ts`](../src/core/types.ts) (`FnolSubmission`, `Policy`) | Location and narrative text can act as proxies. In LLM mode the model reads the narrative and may escalate `approve` to `investigate`. Production adds disparate-impact testing on escalation, denial and adjustment rates, a proxy-variable review, and monitoring of escalation rates by segment. No state-specific statute is cited here |

### 4.3 Third-party AI systems and data

| Expectation | Meridian mechanism | Evidence artifact | Gap / what production adds |
|---|---|---|---|
| Diligence over third-party models | One LLM client ([`src/core/llm.ts`](../src/core/llm.ts)) behind the `LlmClient` interface, so every agent goes through the same validation, fallback and audit path. The model comes from `ANTHROPIC_MODEL`; if that is unset, it is discovered via the Models API (newest Opus-family model) | `llm.generate.detail.model` on every call (LLM mode) | **Pin `ANTHROPIC_MODEL` in production.** Auto-discovery means a model change can happen without a change ticket, which is fine for a demo and wrong for a governed deployment. Vendor due diligence and contract terms (data use, retention, audit rights) are organizational |
| Third-party data and systems | Mock-by-default integrations. A live adapter runs only when its credentials are present **and** its name is listed in `MERIDIAN_LIVE_INTEGRATIONS` ([`src/core/config.ts`](../src/core/config.ts)). The Salesforce adapter validates field names at runtime through `describe` and reports dropped fields ([`src/integrations/salesforce/`](../src/integrations/salesforce)) | `crm.warnings`; `droppedFields` in `crm.*` events; integration status page | Salesforce FSC field names are best-effort, not verified against a live org. No contract or SLA monitoring of vendors |

## 5. NAIC MDL-902 claims-handling controls matrix

The section facts below are reproduced from [`src/core/regulatory.ts`](../src/core/regulatory.ts) (`MDL_902` constants
and the header comment). Clock lengths come from the active `RegulatoryProfile`. The model profile `NAIC-MDL-902` is
15 / 15 / 21 / 45 days, counted as calendar days.

| Section | Requirement (as modeled) | Meridian mechanism | Evidence | Status |
|---|---|---|---|---|
| **§3** | "Days" means calendar days (model text) | `RegulatoryProfile.dayCounting` and `addRegulatoryDays`. The model profile counts calendar days; profiles can count business days | Clock labels such as "(15 days)" or "(15 business days)"; `compliance.jurisdiction.resolved` event | Enforced for the model profile. Business-day profiles skip Saturdays and Sundays only; holidays are not modeled |
| **§4** | File and record documentation: claim files must allow pertinent events and dates to be reconstructed | Append-only SHA-256 hash-chained ledger; claim file; compliance attestation (head hash and event count); audit pack export; `CTRL-FILE-RECONSTRUCTABLE` | `compliance.attested`; `FILE_RECONSTRUCTABLE` finding; `GET /api/claims/:id/audit-pack` (`chainProof`); `npm run ledger:verify` | Enforced. Production needs WORM storage; see §8 |
| **§6A** | Acknowledge notification of claim within 15 days, unless payment is made within that period. Non-written acknowledgments must be noted in the claim file and dated | `ack_15d` clock starts at `submission.receivedAt` (`initialClocks`). `acknowledgeStep` sends the letter. With no email on file it records a dated claim-file notation that written delivery is pending; the notation does **not** satisfy the clock and raises `WRITTEN_DELIVERY_PENDING` until staff acknowledge by phone or mail. The payment exception is evaluated (`ACK_EXCEPTION_PAYMENT`) | `email.sent` or `claim_file.notation` with ref `NAIC MDL-902 §6A`; `ACK_ON_TIME` finding | Enforced |
| **§6C** | Reply within 15 days to other pertinent communications that reasonably suggest a response is expected | `pertinentReplyDays` exists on every profile | — | **Modeled, not enforced.** The POC does not ingest inbound claimant correspondence, so no §6C clock runs (also stated on `/regulatory`) |
| **§6D** | Promptly provide necessary claim forms, instructions and reasonable assistance. Doing so within 15 days of notification constitutes compliance with §6A | The acknowledgment links the proof-of-loss form (a third-party claimant's says instead what a claim against our insured needs, with no proof of loss) and lists the documents still needed (from intake's `missingInformation`). Information requests itemize what is needed and why. `CTRL-FORMS-6D` | `FORMS_PROVIDED` finding; `info_request` letter refs §6D and §7B | Enforced |
| **§7A** | Within 21 days after receipt of properly executed proofs of loss, advise the first-party claimant of acceptance or denial. A denial must be in writing and reference the specific policy provision, condition or exclusion relied on, and the claim file must contain a copy | `markProofOfLoss` opens `decision_21d` when verification finds proofs of loss complete. The decision letter satisfies the clock. The review schema rejects a denial without `denialProvision`. `decisionNoticeStep` fails on a provision-less denial (`CTRL-DENIAL-PROVISION`). The denial template quotes the provision. The letter is stored in `claim.communications` | `DECISION_ON_TIME`, `DENIAL_CITES_PROVISION` findings; `compliance.proof_of_loss.received` event | Enforced. A decision made before proofs of loss are complete is recorded as `DECISION_BEFORE_PROOF_OF_LOSS` (info). A denial resting on the policy's duties condition is flagged `DENIAL_BEFORE_DUTY_LAPSED` (warning, `CTRL-DENIAL-PROVISION`) for a reviewer to confirm unless the file shows a duty with a period fixed by the policy lapsed (on HO-3/HO-4, more than 60 days after the first delivered request that named the sworn proof of loss, with none on file): with no written request delivered before it, 60 days or fewer after that request, under a duty with no fixed period (the Personal Auto Policy's, the other HO duties), where the detail applies `REASONABLE_TIME_DAYS` (30, a Meridian control setting, not policy text) and says whether it had run, and always against a third-party claimant, whom the insured's duties do not bind |
| **§7B** | If more time is needed, notify within 21 days of proofs of loss with reasons. While the investigation remains incomplete, send a letter with reasons 45 days from initial notification and every 45 days thereafter | `status_45d` clock armed at notification and re-armed each cycle (`rearmStatusClock`). The daily sweep (Vercel Cron `0 13 * * *` → `/api/cron/sla-sweep`) sends a status letter when a cycle is due within 3 days or overdue, and records breaches. The clock closes once a decision is communicated | `compliance.sla_sweep` events; `status_update` letters; `STATUS_LETTERS_ON_SCHEDULE`, `DECISION_EXTENDED` / `DECISION_OVERDUE` findings | 45-day cadence enforced. The 21-day "more time" notice is **sent automatically** by the sweep before the decision deadline when no decision exists; an information request or status letter inside the window also counts. A timely notice marks the decision clock `extendedAt`, so the 45-day cadence governs instead of a 21-day breach, but only while every status letter goes out on time: a missed or late one voids the extension (`extensionLapse` in [`src/core/regulatory.ts`](../src/core/regulatory.ts)), the 21-day date binds again (`DECISION_OVERDUE` / `DECISION_LATE`), and the claim file, review queue, ops check and Assayer grade all read it that way |

**State variation.** MDL-902 is a model regulation. Each state adopts its own version, with different day-counting,
deadlines and notice requirements. Meridian ships the model text as the default profile (`verification: "model_text"`)
plus two **illustrative** profiles, Delaware (`DE-18-902`) and Kentucky (`KY-806-KAR-12-095`). Both count business days
and are flagged `verification: "needs_legal_review"`. A claim handled under a non-model profile gets a
`PROFILE_NEEDS_LEGAL_REVIEW` finding. In the demo run of 2026-11-29, the Kentucky claim (CLM-2026-000004) received that finding, and its
acknowledgment fell due on 2026-12-18 (15 business days). The Texas, Colorado and Florida claims notified the same day
fell due on 2026-12-14 (15 calendar days). Holidays, state-specific notice wording, licensing and fraud-reporting
obligations are not modeled. Before production, each profile must be confirmed against the adopting state's current
regulation.

## 6. Model risk management lifecycle

```mermaid
flowchart LR
  INV["Inventory<br/>AGENT_ROSTER · agent cards"] --> VAL["Validate<br/>vitest · eval harness · red-team"]
  VAL --> CHG["Change control<br/>ADRs · CI · eval gate · charter versions<br/>proving runs · stale-amendment refusal"]
  CHG --> RUN["Operate<br/>code owns the numbers · HITL gate"]
  RUN --> MON["Monitor<br/>llm.generate telemetry · fallback reasons<br/>human–agent agreement · conformance<br/>Process Insights · Fineness Check"]
  MON --> FB["Feedback<br/>Calibration Log · impact studies · Sourcebook<br/>→ proposed charter amendments"]
  FB -->|human accepts| CHG
  MON -->|regression| VAL
```

**Inventory.** `AGENT_ROSTER` in [`src/agents/registry.ts`](../src/agents/registry.ts) is the single list of agents. It
records 8 entries: 3 of kind `ai`, 3 `integration` and 2 `governance`, plus the human gate as a charter node. Four of
them call the LLM (see §1). Agent cards in
[`docs/agents/`](agents/README.md) (when present) give inputs, outputs, LLM usage, fallback, guardrails and failure
modes for each agent. The LLM task inventory is in §1.

**Validation.** The test suite covers each agent, the orchestrator, the ledger (edits, deletions and rewritten-hash
tampering) and every demo scenario end to end. `npm run eval` scores the pipeline against a labeled dataset and
`npm run eval:ci` fails when a metric drops below `evals/thresholds.json`; see [`docs/EVALS.md`](EVALS.md) (when
present). The adversarial suite (`tests/redteam/`, when present) targets prompt injection, hostile model output, XSS
and PII leakage. An honest caveat: labels and rules were written by the same team, so results in simulated mode show
the deterministic engine behaves as designed. They do not show that Claude adjudicates well. That needs an LLM-mode
run and, in production, an independent validator.

**Monitoring.** Per call: `llm.generate` with `task`, `model`, `fallbackReason`, `usage` and `latencyMs`. Aggregated
from the ledger: mode mix, fallback rate, latency and token usage per agent and task (`summarizeLlmTelemetry`,
shown at `/ai-ops`). Per portfolio: `straightThroughRate` (`straightThroughClaims` of `decidedClaims`), `avgGradeScore`, `humanAgreementRate`, `slaMetRate` and
`openSlaClocks` from `computeMetrics`. Per step: deviations and durations from `aggregateConformance`. Operations: the ops check. The signal
to watch most closely is the human–agent agreement rate together with Calibration Log reason codes, because it measures
where the agents are wrong in the eyes of the people accountable for the decision. Process Insights adds views derived from
the same record (§4.2): the event log, paths against the charter, waiting time at the review gate, rework, single-attribute
driver counts, the claims graded under each charter version, and the Fineness Check of the active charter's integrity.

**Change control.** Process changes flow through Process Charter proposals that a human must accept. The result is
versioned and audited, and the routing in force is always the stricter of config and charter. A threshold proposal can be
replayed against the stored claims first (a Proving Run, cited in the ledger at acceptance), and an acceptance that would no
longer tighten routing, because a stricter amendment was accepted in the meantime, is refused as stale
([ADR 0005](adr/0005-governed-process-charter-and-calibration-log.md)). Code changes go through
pull requests, CI (typecheck, tests, build) and the eval gate (`npm run check`). Architectural decisions are recorded
as ADRs in [`docs/adr/`](adr/README.md). Production deploys through the ops agent require a passing ops
check from the last 60 minutes (`productionGate`, [`src/agents/ops/index.ts`](../src/agents/ops/index.ts)). In
production, pin the model and treat a model upgrade as a change: re-run the eval in LLM mode and compare it with the
previous report before switching.

**Human oversight and explainability.** People decide every denial and every claim above $5,000, every claim with
fraud, conformance or data-quality concerns, and every charter change, including every finding drafted from a document,
which a person must file and a person must accept. Each automated approval records why it qualified.
Each human decision records the reviewer, the provision cited, the reason code, and whether it agreed with the agents.

**Data minimization.** See §4.2. The claim file holds full content; the ledger holds minimized, hash-chained facts;
the audit pack holds metadata and fingerprints.

**Fairness.** See §4.2. Not using protected attributes is a starting point. It is not evidence of fair outcomes.
Production would add outcome testing.

## 7. Evidence an examiner could pull today

Every value below was produced by running this repository offline on 2026-11-29 (simulated LLM, mock integrations).
It is a **snapshot**: counts such as events, letters, proposals and the agreement rate shift as the demo scenarios
evolve, so rerun the commands for current values.
Commands were run with an isolated `MERIDIAN_DATA_DIR`.

| Evidence | Command / route | Actual result |
|---|---|---|
| End-to-end run of 5 claims | `npm run demo` | Snapshot: 4 claims closed and 1 `info_requested`. Paid $18,880.00 ($2,680.00 straight-through plus $16,200.00 after human adjustment). Straight-through 1 of 4 decided claims. SLA clocks 100% met. The summary table prints grades, agreement rate, letters and proposals for the current scenarios |
| Hash-chain integrity | `npm run ledger:verify` | `"ok": true, "count": 234`, head `0c02c7d32969…` |
| Tamper detection | Edit one stored event (`review.decided` payout 1,620,000 → 1,750,000 cents) on a copy, then `npm run ledger:verify` | `"ok": false, "brokenAtSeq": 82, "reason": "event content does not match its hash (tampered)"`, exit code 1 |
| Per-claim attestation | `compliance.attested` events | All 4 closed claims `passed: true`, 0 critical and 0 warning findings, 8 info findings each |
| Audit pack | `buildAuditPack` (what `GET /api/claims/:id/audit-pack` returns) | Format `meridian.audit-pack/v1`. CLM-2026-000002 has 54 timeline events, every per-event hash re-verified (`claimEventsHashValid: true`). Letters exported with masked recipients |
| Charter change control | Accept `AMD-BETTERMENT_REMOVED-001` on a copy (`resolveAmendment`) | Charter `1.0.0 → 1.1.0`. Changelog entry "Added control CTRL-BETTERMENT-CHECK to verify …". `verify` now lists `CTRL-POL-INFORCE, CTRL-PAYOUT-MATH, CTRL-BETTERMENT-CHECK`. Events `charter.amendment.resolved` and `charter.version.bumped` are appended and the ledger still verifies |
| LLM telemetry | `llm.generate` events | Snapshot: 32 calls across 10 task labels, all `mode: simulated`, `fallbackReason: simulated_mode` (no API key configured) |

Process Insights evidence, from `npm run cohort` on 2026-12-01 (simulated LLM, mock integrations).
The cohort is **synthetic**: its reviewer decisions, delays, late reviews and payout reversals are authored
([ADR 0014](adr/0014-synthetic-proving-cohort.md)), so these rows show the mechanisms working, not findings about claims.

| Evidence | Command / route | Actual result |
|---|---|---|
| Seeded history, ledger intact | `npm run cohort` | 70 synthetic claims, 49 scripted reviews (28 decisions, 21 information requests), 41 daily sweeps, 3 payout reversals; hash chain intact over 3,263 events. No claim is denied for unmet duties: the 19 referrals the script does not clear wait for the information requested (two of them third-party claimants, whose referral the script never clears) |
| Replay before a threshold change | Proving Run section of the same run (`POST /api/charter/proving-runs`) | `PRV-003`: lowering the straight-through limit from $2,500 to $1,250 would have sent 10 of 16 straight-through claims to a person (70 of 70 replayed, 0 baseline mismatches). Filed as `AMD-WIF.AUTO_APPROVE_LIMIT-002` and accepted by `governance.lead`: charter 1.1.0 → 1.2.0, and the acceptance cites `PRV-003` in a `charter.amendment.proving_cited` event |
| Stale threshold amendment refused | `npx vitest run tests/insights/stale-threshold-amendment.test.ts` | 3 tests pass: with $1,000 accepted, accepting a filed $2,500 tightening is a 409, the limit in force stays $1,000, the charter stays 1.1.0, and the stale amendment stays `proposed` and can be rejected |
| Every charter difference attributed | Redline v1.1.0 → v1.2.0 (`GET /api/charter/diff`) | 2 attributed changes (the threshold and its `CTRL-THRESHOLD-AUTO-APPROVE-LIMIT` control), 0 unattributed |
| Charter well-formed, publication recorded | Dossier section (`GET /api/charter/fineness`, `POST /api/charter/dossier/publish`) | Fineness Check: 15 checks, none fails, 3 warn (stamp FINAL); a `charter.dossier.published` event holds the three file hashes and byte counts |
| Drafting from a document changes nothing by itself | Sourcebook section (`POST /api/sourcebook/sources/[id]/draft`, `…/file`) | `DRF-001` kept 11 findings (9 new, 2 already covered) and rejected 1 (`invalid_step`), drafted by the rule-based extractor; filing finding F-1 created `AMD-SRC.INTAKE-001` as `proposed`, and the active charter version did not change |

## 8. Gap summary

What a production deployment would add, roughly in priority order for a governed launch:

1. **Identity and access:** SSO, role-based access (adjuster, SIU, governance lead, auditor), and segregation between
   reviewers and governance approvers. Today there is an optional admin bearer token only.
2. **Durable, tamper-resistant records:** Postgres for claims and decisions, and WORM or object-lock storage for the
   ledger, with periodic external anchoring of the head hash and defined retention schedules.
3. **Model governance:** a pinned model, a model registry with validation sign-off, LLM-mode evals in CI against
   Claude before any model or prompt change, and audit of `servedByFallbackModel`.
4. **Monitoring and alerting:** time series and alerts on fallback rate, mode shifts, agreement rate, escalation rate,
   SLA backlog and conformance deviations.
5. **Fairness testing:** disparate-impact analysis on escalation, denial and adjustment outcomes, with a review of
   proxy variables.
6. **State regulatory library:** verified profiles per state (day counting, holidays, notice wording), maintained with
   counsel, plus §6C inbound-correspondence tracking and a staff workflow to record phone or mail acknowledgments.
7. **Enforced controls from proposals:** a path from an accepted `add_control` proposal to an implemented, tested check. This
   covers controls filed from the Sourcebook, which are declared only.
8. **Oversight quality:** QA sampling of straight-through claims and automation-bias mitigations in the review UI.
9. **Third-party management:** vendor diligence and contract terms for the model provider, Stripe, Salesforce and
   email, as organizational controls outside this codebase.

## 9. Sources

- NAIC, "NAIC Members Approve Model Bulletin on Use of AI by Insurers" (newsroom): <https://content.naic.org/article/naic-members-approve-model-bulletin-use-ai-insurers>
- NAIC, "Implementation of NAIC Model Bulletin: Use of Artificial Intelligence Systems by Insurers" (adoption map, status as of May 1, 2026): <https://content.naic.org/sites/default/files/legal-adoption-map-ai-model-bulletin.pdf>
- Holland & Knight, "The Implications and Scope of the NAIC Model Bulletin on the Use of AI by Insurers" (May 2025): <https://www.hklaw.com/en/insights/publications/2025/05/the-implications-and-scope-of-the-naic-model-bulletin>
- Quarles, "Nearly Half of States Have Now Adopted NAIC Model Bulletin on Insurers' Use of AI": <https://www.quarles.com/newsroom/publications/nearly-half-of-states-have-now-adopted-naic-model-bulletin-on-insurers-use-of-ai>
- Sullivan & Cromwell, memo on the NAIC Model Bulletin: <https://www.sullcrom.com/SullivanCromwell/_Assets/PDFs/Memos/NAIC-Model-Bulletin-Use-AI-Insurers.pdf>
- Mayer Brown, "US NAIC Spring 2026 National Meeting Highlights: Innovation, Cybersecurity, and Technology (H) Committee Update" (April 2026): <https://www.mayerbrown.com/en/insights/publications/2026/04/us-naic-spring-2026-national-meeting-highlights-innovation-cybersecurity-and-technology-h-committee-update>
- NAIC Model Regulation 902 (model text, as cited in `src/core/regulatory.ts`): <https://content.naic.org/sites/default/files/model-law-902.pdf>

> **Not legal advice.** Meridian is a proof of concept built on synthetic data. Nothing here is a legal opinion, a
> compliance certification, or a statement of any regulator's position. Insurers must work with counsel and the
> adopting state's current text.
