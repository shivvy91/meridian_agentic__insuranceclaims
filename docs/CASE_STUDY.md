# Case study: Meridian, a governed agentic claims workflow

> **Proof of concept · synthetic data · not legal advice.** The figures here come from running this repository
> offline (simulated LLM, mock integrations). Amounts that follow from policy terms are deterministic: payouts,
> limits, deductibles and routing thresholds. Values marked *snapshot* were captured from `npm run demo` at the time
> of writing (2026-11-29). They change as the demo scenarios evolve, so rerun the command for current values. Dates
> and record ids are relative to each run.

## In one paragraph

Meridian takes a first notice of loss (FNOL) to a paid or properly denied claim. Seven agents do the work and a human
reviews at a gate. A governance agent, the Assayer, grades every run against a declared, versioned process (the
*Process Charter*) and routes each claim either straight through or to a person. Each human correction becomes a proposed
change to that process. Every action lands in a tamper-evident ledger that an examiner can export. The model's
authority is deliberately narrow: **code computes coverage, payouts, deadlines and routing.** The model contributes
extraction, judgment, rationale and prose, and it can only escalate a claim, never approve or deny one.

| At a glance (`npm run demo`) | |
|---|---|
| Claims run end to end | 5 synthetic claims across auto, homeowners and renters policies in 5 states |
| Paths exercised | straight-through · human adjustment · human denial (fraud signals) · human denial (lapsed policy) · request for information |
| Straight-through | only the clean collision claim: $3,180 estimate − $500 deductible = **$2,680.00**, paid automatically |
| Human adjustment | water damage recommended at $17,500.00, adjusted by a reviewer to **$16,200.00** (betterment removed) |
| Total paid | $18,880.00 on 2 mock Stripe Global Payouts; the denied and still-open claims pay nothing |
| Audit ledger | hash-chained over every event; `npm run demo` and `npm run ledger:verify` both verify it |
| Live summary | the demo's closing table prints current grades, SLA status, agreement rate, letter counts and proposals |

## The problem

Adjudicating a first-party claim means reading an unstructured report, finding the right policy, checking coverage,
limits, deductibles, exclusions and fraud indicators, deciding, telling the claimant, paying, and updating the system
of record. Each hand-off is a chance for delay or error. The work is also regulated. The NAIC's model regulation on
unfair claims settlement practices (MDL-902), as adopted by the states, sets clocks for acknowledging a claim,
deciding after proofs of loss, and sending status letters. It requires written denials that cite the specific policy
provision relied on, and claim files from which every pertinent event and date can be reconstructed.

That combination makes claims a demanding place to apply LLM agents. Automation is only useful if it is
**controllable** (people decide what matters), **explainable** (every recommendation shows its basis), **gradeable**
(you can tell whether a run followed the process), and **auditable** (you can prove afterwards what happened). This
case study stays qualitative about industry scale and cost. No industry statistic is quoted because none was verified
for this write-up.

## The approach

1. **A crew of narrow agents, orchestrated by code.** Each step of the process is owned by one agent: Submission
   (intake), Salesforce FSC, Communications, Verification, Assayer, Stripe payment and Compliance. A Vercel ops
   agent runs deployments and the daily SLA sweep. The orchestrator executes the steps in a fixed order, persists after
   every step, and stops at the human gate. It is not an autonomous agent loop: the process is regulated, so it has to
   be deterministic, replayable and gradeable.
2. **A governed Process Charter.** The process is data: 10 nodes, 10 edges (including an approved/denied branch after the
   decision notice), and 15 controls, 9 of which cite MDL-902 sections (`src/agents/assayer/charter.ts`). The
   Assayer replays each claim's execution trace against the charter, in the style of token replay. It scores six
   weighted dimensions: conformance 25%, decision quality 20%, timeliness 15%, data quality 15%, compliance 15%,
   explainability 10%. Then it routes the claim.
3. **A human-in-the-loop gate with defense in depth.** Straight-through needs an approve recommendation, a payout of at
   most $5,000, a grade of at least 85, a fraud score of at most 0.25, no critical deviation and no missing information.
   The gate re-checks the hard limits itself, so a wrong grade cannot approve a claim. Reviewers can approve, adjust,
   deny (a provision is mandatory) or request information.
4. **A feedback loop.** The Calibration Log compares every human decision with the agents' recommendation. A
   disagreement (a different direction, or a payout delta over 5%) becomes a Charter amendment. A governance lead
   accepts or rejects it, and acceptance bumps the charter version.
5. **A tamper-evident record.** Every step, LLM call, letter, payment, CRM write and decision is an append-only event
   whose SHA-256 hash commits to the previous event's hash. Event details are PII-minimized when written. The Compliance
   agent attests each closed claim with the ledger head hash, and any claim exports as an audit pack.
6. **Code owns the numbers.** The payout is `min(max(0, loss − deductible), limit)` (deductible first, then the coverage limit or a special sub-limit), computed in code. The model may
   add risk signals (which can only raise the fraud score), escalate approve to investigate, deduct (never add) up to
   15 grade points, and write one screened opening paragraph per letter. Every LLM task has a deterministic simulation
   with the same output schema, so the system runs offline and falls back audibly when the model refuses, times out or
   returns invalid output.

## Architecture

```mermaid
flowchart LR
  FNOL([FNOL<br/>web · email · phone · agent]) --> INT[Submission agent<br/>extract · resolve policy · flag gaps]
  INT --> CRM1[Salesforce FSC agent<br/>Account · Policy · Claim · Items]
  CRM1 --> ACK[Communications agent<br/>§6A/§6D acknowledgment]
  ACK --> VER[Verification agent<br/>coverage · payout math · fraud signals]
  VER --> CAR[Assayer agent<br/>conformance replay · grade · route]
  CAR -->|straight-through| DEC[Communications agent<br/>§7A written decision]
  CAR -->|human review| HUM[Human reviewer<br/>approve · adjust · deny · request info]
  HUM --> DEC
  DEC -->|approved| PAY[Stripe payment agent<br/>idempotent payout]
  DEC -->|denied| SET
  PAY --> SET[Salesforce FSC agent<br/>settle records]
  SET --> CMP[Compliance agent<br/>verify ledger · attest · final grade]

  HUM -. disagreement .-> DL[(Calibration Log)]
  DL -. proposal .-> GOV[Governance lead<br/>accept / reject]
  GOV -. new version .-> MAP[(Process Charter)]
  MAP -. graded against .-> CAR

  INT & VER & CAR & ACK --> LLM[(Claude · structured outputs<br/>or deterministic simulation)]
  CRON[[Vercel Cron<br/>daily SLA sweep]] -. §7B status letters .-> STAT[Communications agent]
```

Not drawn: every node appends to the hash-chained audit ledger. The Next.js dashboard (`/`, `/claims`, `/review`,
`/charter`, `/audit`, `/ai-ops`, `/integrations`, `/regulatory`) and the JSON API read through one service facade
(`src/core/service.ts`). The component-level diagram is in [ARCHITECTURE.md](ARCHITECTURE.md).

## Walkthrough: the five demo claims

```bash
MERIDIAN_DATA_DIR=<scratch dir> npm run demo     # resets that data dir, runs all five, verifies the ledger
```

The demo submits each scenario from `src/data/scenarios.ts`, applies that scenario's scripted human review at the
gate, time-travels the SLA sweep to show §7B status letters, verifies the ledger, and prints a summary table. It
exits non-zero if any claim misses its expected path or the ledger fails verification.

### 1. Clean collision (Texas auto): straight-through

- **The claim:** a rear-end collision with a police report number, photos, a $3,180 body-shop estimate and a signed
  proof of loss.
- **Intake and verification:** intake extracts a complete claim with no gaps. Verification finds the policy in force
  and matches the Collision coverage. The rationale shows the arithmetic: "loss $3,180.00 within the $35,000.00
  limit, less the $500.00 deductible = $2,680.00". There are no risk indicators. Because the proofs of loss are
  complete, the §7A 21-day decision clock opens.
- **Routing:** the Assayer grades the run and records its routing reasons verbatim, from "Verification
  recommends approve" through "Payout $2,680.00 within straight-through limit $5,000.00" to "Intake complete". The
  gate re-checks the limits and approves as `system:straight-through-policy`.
- **Downstream:**
  - An acknowledgment (§6A/§6D) and a written acceptance (§7A) go out.
  - A mock Stripe Global Payout of **$2,680.00** posts under the idempotency key `CLM-…:payout:v1`.
  - The Salesforce agent opens and settles the FSC records: Account, InsurancePolicy, Claim, ClaimParticipant,
    ClaimItems, ClaimCoverage and ClaimPaymentSummary.
  - The Compliance agent attests the file with the ledger head hash.

### 2. Burst supply line (Colorado homeowners): four-eyes, an adjustment, a proposed control

- **Recommendation:** verification matches Coverage A (Dwelling) and recommends **$17,500.00** ($18,500 estimate −
  $1,000 deductible).
- **Routing:** the claim cannot go straight through, with the recorded reason "Payout $17,500.00 exceeds
  straight-through limit $5,000.00". This is the four-eyes control, `CTRL-FOUR-EYES-HIGH-VALUE`.
- **Human decision:** the scripted adjuster removes $1,300 of upgraded cabinet hardware as betterment and approves
  **$16,200.00** (reason code `BETTERMENT_REMOVED`).
- **Calibration Log:** the −7.4% difference exceeds the 5% agreement tolerance, so it is recorded as a disagreement.
  That produces the Charter amendment **"Detect betterment in estimates"**, which would add the control
  `CTRL-BETTERMENT-CHECK` to the `verify` node.
- **Grading:** the final grade's decision-quality score drops, because a person had to correct the amount.
- **Payment and compliance:** the payout posts. Compliance records that a human decided an approval above the limit.

### 3. Jewelry theft shortly after inception (Florida homeowners): fraud signals route it to SIU

- **The claim:** about $24,000 of jewelry reported stolen days after the policy incepted. There is no police report,
  no sign of forced entry, no receipts, and the insured's loss history shows two prior theft claims in the last 24 months.
- **Verification:** the rules raise high- and medium-severity indicators (`EARLY_LOSS_AFTER_INCEPTION`,
  `HIGH_FREQUENCY`, `NO_POLICE_REPORT_THEFT`, `NO_FORCED_ENTRY`, `HIGH_VALUE_NO_RECEIPTS`) and recommend
  **investigate**, not approve or deny. The rationale still states what would be payable if the loss were
  substantiated — $1,500, because the HO-3 Coverage C special limit for theft of jewelry caps the $24,000 loss — so the reviewer sees the real exposure.
- **Routing:** the Assayer routes the claim to a human with each reason spelled out, and recommends
  special-investigation review before any payment.
- **Human decision:** on day 0 the SIU reviewer **requests information** in writing: the police report number, proof
  of ownership, and a signed, sworn proof of loss within 60 days. The SLA sweep sends the §7B status letter on day 43.
  Nothing arrives, so on **day 61** — after the 60-day proof-of-loss window — the reviewer **denies in writing, citing
  "HO-3 Section I — Conditions: Duties After Loss"**, and the letter quotes that provision (§7A). The payment step is
  skipped. (An earlier version denied on day 0, the same minute documents were requested; the domain review flagged
  that as an unfair-claims-practice pattern, and the flow was fixed.) The Proving Cohort now follows the same rule: a
  referral the scripted reviewer does not clear is asked for information and left waiting, never denied inside the
  cohort. The compliance agent also flags any denial resting on Duties After Loss that came with no prior written
  request, or 60 days or fewer after the first request that named the sworn proof of loss, as
  `DENIAL_BEFORE_DUTY_LAPSED` (warning). A denial under a duty with no fixed period is always flagged for a reviewer to
  confirm, with a note on whether a 30-day reasonable time (a Meridian control setting, not policy text) had run since
  the first request, and so is any duties denial of a third-party claimant, whom the insured's duties do not bind. This
  day-61 denial raises none.

### 4. Hail on a lapsed auto policy (Kentucky): the agents and the human agree

- **Recommendation:** verification finds the loss date after the policy period ended and recommends **deny**, citing
  "Personal Auto Policy — Policy Period and Territory". The rationale shows the would-be Comprehensive payout and
  marks it "(not payable on these facts)".
- **Routing:** denials are never automated, so the claim goes to a person even with a high grade.
- **Human decision:** the scripted adjuster confirms the denial. The Calibration Log records agreement and no
  proposal.
- **Jurisdiction:** Kentucky resolves to the *illustrative* `KY-806-KAR-12-095` profile, which counts business days.
  The acknowledgment deadline is 15 business days rather than 15 calendar days, and compliance adds a
  `PROFILE_NEEDS_LEGAL_REVIEW` finding.

### 5. Laptop theft with an incomplete FNOL (Delaware renters): request information, then a §7B letter

- **The claim:** the report has no policy number, a loss date of "sometime last week", and no amount.
- **Intake:** intake resolves the policy **by the policyholder's email**, moves the claim's jurisdiction from
  `UNKNOWN` to `DE`, and lists the concrete gaps: policy confirmation, date of loss, amount, police report, proof of
  ownership and signed proof of loss.
- **Verification:** it recommends **investigate**, because the date of loss is not established and so it cannot
  confirm the policy was in force.
- **Human decision:** the reviewer requests the itemized information, an information-request letter goes out
  (§6D/§7B), and the claim stays `info_requested`.
- **§7B status letter:** the time-travelled SLA sweep sends the status letter before its due date. Under the
  illustrative Delaware profile only acknowledgment and response times count business days; the 45-day status cycle
  counts calendar days, so the letter goes out on day 43 (inside the 3-day lead window before the day-45 deadline).
  The letter explains why more time is needed, and the next 45-day cycle is armed.

### Snapshot of the demo summary

*Snapshot from `npm run demo` on 2026-11-29, after the review fixes. Rerun for current values.*

| Claim | Path | Decision | Payout | Grade (headline) |
|---|---|---|---|---|
| clean-auto | straight-through | approved | $2,680.00 | A 99 |
| water-damage-home | human adjust | approved | $16,200.00 | A 96 |
| suspicious-theft | request info (day 0) → §7B letter (day 43) → deny (day 61) | denied | $0.00 | B 89 |
| lapsed-policy | human deny | denied | $0.00 | A 99 |
| incomplete-renters | request info → §7B letter (day 43) | info_requested | — | C 79 |

At that snapshot the demo also reported: 15 letters, 1 charter amendment (betterment), human–agent agreement 67%
(2 of 3 final decisions), 298 hash-chained ledger events (verified intact), and SLA clocks 100% met with 1 still open.

## The governance loop, end to end

Proposals do nothing until a person accepts them. To show what acceptance does, the betterment proposal was accepted
on a **copy** of the demo data with `resolveAmendment("AMD-BETTERMENT_REMOVED-001", "accepted",
"governance.lead")`. Captured output, abridged:

```
proposal AMD-BETTERMENT_REMOVED-001 accepted governance.lead
map 1.0.0 -> 1.1.0
changelog … {"version":"1.1.0", "change":"Added control CTRL-BETTERMENT-CHECK to verify: Detect betterment in estimates: …", "proposalId":"AMD-BETTERMENT_REMOVED-001"}
charter.amendment.resolved {"status":"accepted", "targetNode":"verify", "changeKind":"add_control", "charterVersion":"1.1.0"}
charter.version.bumped    {"from":"1.0.0", "to":"1.1.0", …}
verify controls: CTRL-POL-INFORCE, CTRL-PAYOUT-MATH, CTRL-BETTERMENT-CHECK
ledger verify: {"ok":true, …}
```

Threshold proposals (`adjust_threshold`) follow the same path. The routing in force is always the **stricter** of
operator config and the governed charter, so an accepted proposal can only tighten automation.

## Tamper evidence

Captured at the time of writing:

```bash
$ npm run ledger:verify            # on the demo data
{ "ok": true, "count": 234, "headHash": "0c02c7d32969…" }

# On a copy, change one stored event: the water-damage review.decided payout 1,620,000 → 1,750,000 cents
$ npm run ledger:verify
{ "ok": false, "count": 234, "brokenAtSeq": 82, "reason": "event content does not match its hash (tampered)" }   # exit 1
```

The verifier names the exact event that was altered. Because every later hash commits to it, rewriting the event's
own hash is caught at the next link (`tests/core/ledger.test.ts`).

## What was hard, and the tradeoffs

- **Letting the model help without letting it decide.** The design gives the model asymmetric authority. It can
  escalate, deduct and add risk signals, but it cannot approve, deny, raise a grade, or move money. This is less
  impressive in a demo than "the agent decided", but it makes every LLM contribution safe to accept. The cost is a
  second implementation: each LLM task needs a deterministic simulation good enough that the offline demo means
  something.
- **Workflow over autonomy.** A tool-calling agent loop would be more flexible. A fixed, code-orchestrated process can
  be graded against a charter, replayed, and explained to an examiner. Flexibility moved into the governed charter and its
  proposal loop instead of the model's planning.
- **Regulatory time is subtle.** Clocks start at different events: notification for §6A and §7B, complete proofs of
  loss for §7A. The §7B cycle recurs. Some states count business days, which is why the Delaware status letter is not
  due at calendar day 45. A decision can legitimately come before proofs of loss arrive. Holidays and state-specific
  wording are not modeled, and the non-model profiles are flagged for legal review.
- **A hash chain needs a single writer.** Two ledger instances on one store race and fork the chain. One ledger per
  database, with serialized appends, is enforced, and a test documents the failure mode it prevents
  (`tests/core/ledger.test.ts`).
- **External systems retry and reorder.** Payouts use idempotency keys. CRM writes are external-id upserts. Stripe
  webhooks may arrive out of order, so payout status only moves forward (`isAllowedPayoutTransition`).
- **Unverified vendor schemas.** Salesforce FSC field names are best-effort. The live adapter calls `describe`, drops
  unknown fields and reports them instead of failing.
- **Auditability vs privacy.** The ledger must reconstruct events without becoming a second copy of claimant data.
  Details are minimized when written (masked emails, redacted free text, capped strings). Audit packs carry letter
  fingerprints, not bodies.

## Results: what they do and don't show

**What they show**

- The full pipeline runs end to end, offline and deterministically, across five distinct paths. The demo enforces
  each scenario's expected path.
- The controls fire where they should. The high-value claim, the fraud-flagged claim, the denial recommendation and
  the incomplete FNOL each went to a person, and each routing reason is a specific, recorded string. Denials cite
  provisions. Status letters respect each jurisdiction's day counting. Payment only follows a recorded decision.
- The record is tamper-evident: a single edited field is detected at the exact event.
- Engineering hygiene: the Vitest suite passes (`npx vitest run`) and TypeScript strict reports no errors
  (`npx tsc --noEmit -p .`). See the [CHANGELOG](../CHANGELOG.md) for the module inventory and
  [EVALS.md](EVALS.md) (when present) for the labeled evaluation harness.

**What they don't show**

- **Nothing here measures Claude's accuracy.** Every `llm.generate` call in the demo runs in simulated mode
  (`fallbackReason: simulated_mode`). The LLM path is exercised only with `ANTHROPIC_API_KEY` set. Its quality should
  be judged with the eval harness in LLM mode, not with this demo.
- **Five scripted claims are not a benchmark.** The human decisions are scripted and chosen to exercise
  disagreement, so the agreement and straight-through rates the demo prints describe the script, not a portfolio.
- **Proposals are templates, not causal analysis.** They are keyed by reason code (`src/agents/assayer/calibration-log.ts`).
  For example, the `DUTIES_AFTER_LOSS` blueprint proposes lowering `routing.maxFraudScore` by 0.15 (0.25 → 0.10 by
  default). That is a sensible tightening, because a single medium-severity indicator (score 0.15) could then no
  longer go straight through. But it is not inferred from the triggering claim, which high-severity signals had
  already sent to a person. An accepted `add_control` proposal is declarative until code implements the check.
- **No performance claims.** The integrations are in-process mocks, so wall-clock times say nothing about production
  latency or throughput.
- **No compliance claim.** The MDL-902 logic models the published model text plus two illustrative state profiles.
  It is not legal advice. See [AI_GOVERNANCE.md](AI_GOVERNANCE.md) for the control matrices and gaps.

## Production roadmap

| Area | POC today | Production |
|---|---|---|
| Storage and ledger | JSON document store (ephemeral `/tmp` on Vercel); hash chain in the same store | Postgres for claims, decisions and proposals. Ledger on append-only WORM or object-lock storage, with periodic external anchoring of the head hash and retention schedules |
| Identity and access | Optional admin bearer token or cookie; reviewer is a free-text handle | SSO with role-based access (adjuster, SIU, governance lead, auditor) and segregation between deciding claims and approving charter changes |
| Payments | Stripe Global Payouts v2 adapter with idempotency and signed webhooks; a pre-onboarded sandbox recipient | Real recipient onboarding (v2 Accounts with recipient configuration, payout methods), payee verification, reconciliation |
| System of record | FSC field mapping validated at runtime via `describe` | Validate the mapping against the target org's FSC configuration, provision the external-id fields, and test integration in a sandbox org |
| AI quality | Deterministic simulations in CI; LLM path available with a key | Evals in CI against Claude with a pinned model, regression diffs on every model or prompt change, and an independent validation sign-off |
| Monitoring | Dashboard metrics, ops checks, per-call LLM telemetry in the ledger summarized on the AI Operations page (`/ai-ops`) | Time series and alerting on fallback rate, mode shifts, human–agent agreement, escalation rates, SLA backlog and conformance |
| Regulation | MDL-902 model profile plus illustrative DE and KY profiles; §6C modeled only | A state regulatory library maintained with counsel (day counting, holidays, notice wording), inbound-correspondence tracking for §6C, and an automatic §7B 21-day notice |
| Fairness | No protected attributes used as inputs | Disparate-impact testing on escalation, denial and adjustment outcomes, plus a proxy-variable review |

## How this was built

Meridian was designed by the repository owner as a multi-agent engineering exercise. The contracts and architecture
came first: shared domain types, the agent and step-handler interfaces, the service facade, the regulatory engine and
the ledger, specified in [BUILD_SPEC.md](BUILD_SPEC.md). Modules were then implemented in parallel by AI coding agents
(Claude Code), each against those fixed contracts and inside its own owned paths. The results were integrated, tested
end to end, and reviewed. The documentation, evaluation harness and safety layer were added the same way. The
contracts-first discipline is what made parallel implementation workable: every module could be built and tested
against stable interfaces before the others existed.

## Process Insights: how this phase went

The second phase added [Process Insights](insights/README.md): nine features over the same governed record. They
are process-mining measurements of the agents' runs, a replay of past routing before a charter change, documents
generated from a charter version, and a Sourcebook that drafts findings from pasted documents. This section covers
how the phase was designed and built, what the full cohort run produces, what the reviews found, and what was
left out on purpose.

### A design grounded in research that could only be read as excerpts

A research sweep mapped what commercial process-intelligence tooling and the process-mining field document. Direct
page fetches were blocked, so every source was read as a search-result excerpt. That shaped the docs. The
[capability table](insights/README.md#what-this-does-and-does-not-mirror) grades each capability by how strongly the
sources support it (documented by a vendor, press or analysts, vendor claim only, general industry practice). Nothing
from the sources is quoted, and no feature is said to mirror something the sources do not show. Two results mattered
most. Replay of past cases against a proposed change, which the Proving Run implements for routing, rests on a vendor
blog and an executive post only. And no source showed commercial tooling grading or conformance-checking individual
agent runs, which Meridian already did on every claim.

### Document drafting: cut, then restored with stricter guardrails

The design lead cut document-driven drafting. It was the only feature that needed an LLM task, its offline
simulation would be keyword matching, and it was the largest item. The orchestrating lead agent restored it as the
[Sourcebook](insights/sourcebook.md), working to the owner's brief that this phase should show process-intelligence
features and because building the process model from documents is the most prominently documented capability of this
product class. The governance around the extractor became the point, not the extractor
itself:

- the same checks run in code whichever drafter wrote the findings, model or rule-based extractor. The quotation must
  be in the document, every number in the statement must be in the quotation, a regulatory reference comes only from
  the registry, the text is screened, and duplicates, bounds and prompt injection are checked;
- a finding can only ever become a declared control, never a threshold change;
- two human steps stand between a document and the charter: a person files the finding, and a named person accepts
  the amendment;
- the offline extractor is labelled "rule-based" wherever it appears, and the docs say there is no interview agent, no
  recording and no upload.

### Seven packages in parallel against a pinned contract

A contract phase landed every shared type, the 15 new facade methods, three collections and stub modules with their
final signatures. A type-identity test (`tests/insights/contract-types.test.ts`) pins them, so a renamed field or a
changed stub signature fails the typecheck instead of breaking another package. Seven packages then built the nine
features in parallel. Each package owned disjoint files and shipped its own tests and feature doc. An integration pass
wired the sidebar, the demo sections, `npm run cohort` and an end-to-end test. Usage limits interrupted the build
several times, and each time it resumed from the plan, the notes and the build reports kept on disk, not from memory.

### The full cohort run

*From `npm run cohort` (seed 7, two waves) on 2026-12-01. The first run, during integration on 2026-11-30, and the
re-run after the correctness fixes denied the 18 referrals the script did not clear under Duties After Loss
(29 denials, 4 claims waiting). The cohort now asks for information and leaves them waiting (see the jewelry theft
above), which changed the review, gate, Trace Register, path, dwell, driver and ledger figures below. A later code
review stopped the script clearing a third-party claimant's referral: CLM-2026-000018 had been approved and paid $2,900
under the insured's Collision coverage, and now waits for a liability request it got after its decision due date.*

| Measure | Result |
|---|---|
| Seeding | 70 claims, 49 scripted reviews (28 decisions, 21 information requests), 41 daily SLA sweeps, 3 payout reversals, 49.7 s |
| Gate outcomes | 19 straight-through, 12 approved by a reviewer, 5 adjusted, 11 denied, 23 still waiting (4 never reviewed; 19 referrals waiting for the information requested: 17 insureds asked under their policy's duties condition, 2 third-party claimants asked for what a liability claim needs); 21 had an information request first |
| Trace Register | 1,292 events; all 70 cases ledger-backed |
| Worked Paths | 7 variants; the largest is the 19 open information-request waits. Most common path among closed claims: 16 of 47. One step order the charter does not declare, `compliance_close → payment` (3 traversals): the three planted payout reversals |
| Dwell | Automated processing time not measured (simulated clock). Review-gate dwell median 2.0 days, 90th percentile 21.0 days, over 28 decided waits |
| Deviation Drivers | Reviewer overrides (5 of 28) lean towards recommended payouts over $5,000 (5 of 6 against 0 of 22): the planted betterment adjustments, recovered |
| Proving Run | What-if, straight-through limit $2,500 → $1,250: 10 of 16 straight-through claims would have gone to a person; 70 of 70 replayed, 0 baseline mismatches. The betterment `add_control` amendment: not measurable by replay |
| Version Cohorts | v1.0.0 against v1.1.0, 35 graded claims each: straight-through 11 of 35 (31%) against 8 of 35 (23%). Proving run PRV-001 had predicted 3 of 11 would go to a person. Wave B repeats wave A's inputs, so this agreement is expected by construction |
| Charter Dossier | v1.2.0 stamped final: 15 checks, none failing, 3 warnings; 16 controls, 9 replayed, 7 declared-only |
| Sourcebook | 2 synthetic documents; the rule-based extractor kept 21 findings (19 new, 2 already covered by existing controls) and rejected 1 (invalid step). One was filed as `AMD-SRC.INTAKE-001` and left proposed |
| Ledger | 3,263 events, hash chain intact (the showcase snapshot built by `npm run vercel-build` holds 3,258) |

These numbers show that the measurements work end to end on 70 claims and that the views recover what was planted.
They say nothing about real claims. The reviewer behaviour is authored, and every planted effect is listed in the
banner.

### What the reviews found, and how each was fixed

A correctness review and a security review ran after integration. The correctness review found three defects that
matter for the story:

- **A stale threshold amendment could loosen routing (high).** Suppose two impact-study amendments were filed, each
  a valid tightening at the time: $5,000 → $2,500 and $5,000 → $1,000. After the stricter one was accepted, the
  other could still be accepted. That raised the limit in force from $1,000 back to $2,500, wrote a changelog entry
  that misstated the previous value, and cited a proving run that itself said "would loosen". Filing checked
  tightening; acceptance did not. **Fix:** acceptance now re-checks every threshold amendment against the charter as
  it stands (`assertThresholdStillTightens` in `src/agents/assayer/charter.ts`). A stale one is refused with 409 and
  stays proposed for a person to reject (`tests/insights/stale-threshold-amendment.test.ts`).
- **The frozen-clock mix-up (medium).** The dwell analysis decided "simulated clock" or "measured" for the whole
  store. One live claim with real durations was enough to make every simulated claim's 0 ms durations count as
  measurements. With three simulated claims and one live one, every step read "median 0 ms" under "measured", and an
  existing test had pinned that rule. **Fix:** the rule is now applied claim by claim, the caveat says how many
  completions were measured, and the test was rewritten, with three regression tests added. The cohort and demo
  output did not change, because their clocks are frozen throughout.
- **The unexplained 16 versus 19 (medium).** The cohort summary and Worked Paths counted 19 straight-through claims,
  but the proving run reported 16 "before". Both were right. "Before" is a replay under the routing in force now
  (v1.1.0, limit $2,500), and three wave-A claims had gone straight through under v1.0.0 with payouts between $2,500
  and $5,000. The run did not say so. **Fix:** the run now also routes each claim under the version it was graded
  under, and adds a note when that differs from "before".

It also fixed three smaller issues, each with a regression test. A cohort with many seeding errors wrote a marker its
own reader rejected (errors are now capped at 40 listed plus a count). The event-log summary sorted charter versions
as text (it now uses semver order). A seeding failure after the store was wiped left synthetic claims with no cohort
label (a provisional marker is now written right after the wipe). The review also recomputed figures that looked
inconsistent at first sight and found them correct, for example payment showing 40 runs but 69 waits in that run
(39 runs and 50 waits now), because a skipped payment still records a start. The security review's hardening tests are in
`tests/insights/review-security.*.test.ts` and `tests/redteam/insights-sourcebook-hardening.test.ts`.

### What was deliberately left out, and why

- **Rules induced from conformance patterns.** With honest data there are almost no conformance deviations, so a
  support threshold could only be reached by planting the finding. Repeated human corrections already merge into one
  amendment with an evidence count.
- **A separate agent scorecard.** It would duplicate the per-agent grading scores and the AI Operations page.
- **A yield or ROI statement.** No cost data is recorded, and no vendor ROI method was found to compare with.
- **Drift alerts.** They were folded into Version Cohorts, with a 30-claim floor, no change-point test and no
  alerting.
- **A fail-closed charter seal.** It would change gate behaviour inside the governed pipeline. The known gap (an
  unreadable active charter is silently replaced by the default) is detected read-only by the Fineness Check and left
  as a follow-up.
- **A prebuilt process library with benchmarks.** It would mean inventing the library's content.
- **An interview agent, screen recording and file upload.** The Sourcebook takes pasted text, and the docs say so.
- **DMN, object-centric event logs, generative-AI telemetry conventions and predictive monitoring.** Each is either
  unnecessary for one process with one case id per claim, unstable, or impossible to support honestly with 70
  synthetic cases.
- **A faster or larger cohort.** Every ledger append rewrites the audit file, so seeding cost grows roughly
  quadratically. The cohort is capped at about 70 claims instead of changing the ledger in this phase.
