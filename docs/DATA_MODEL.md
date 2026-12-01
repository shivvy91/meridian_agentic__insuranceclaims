# Meridian — Data model

This document describes the records Meridian keeps, how they change state, and how they map onto Salesforce Financial Services Cloud.
The contracts live in [`src/core/types.ts`](../src/core/types.ts). Money is **integer US cents** (`Cents`), and timestamps are
**ISO-8601 UTC strings** (`ISODate`).

Contents:

1. [Storage: collections](#1-storage-collections)
2. [ClaimRecord anatomy, with a real example](#2-claimrecord-anatomy)
3. [Claim status state machine](#3-claim-status-state-machine)
4. [Step state machine](#4-step-state-machine)
5. [Audit event schema and hash chain](#5-audit-event-schema-and-hash-chain)
6. [SLA clock lifecycle](#6-sla-clock-lifecycle)
7. [Salesforce FSC object mapping](#7-salesforce-fsc-object-mapping)
8. [Governance records](#8-governance-records)
9. [Process insights and Sourcebook records](#9-process-insights-and-sourcebook-records)

---

## 1. Storage: collections

All state lives in one `Database` ([`src/core/db.ts`](../src/core/db.ts)). It has 14 named collections (`CollectionName`), each
persisted as `<MERIDIAN_DATA_DIR>/<name>.json`. `reset()` wipes every one of them, counters included; the list it iterates is a
`Record<CollectionName, true>`, so a new collection cannot be left out. The store is temporary; the production path is in
[ADR 0012](adr/0012-nextjs-vercel-cron-json-store.md).

| Collection | Document type | Written by |
|---|---|---|
| `claims` | `ClaimRecord` | Orchestrator (after every step), HITL, SLA sweep, payout webhook |
| `audit` | `AuditEvent` | The ledger only (`createLedger`), append-only |
| `calibrations` | `CalibrationEntry` | Assayer (`recordHumanDecision`) |
| `amendments` | `CharterAmendment` | Assayer (created or merged on a human correction; resolved by a governance reviewer); Proving Run actions (`proposeThresholdAmendment`); Sourcebook (`fileFinding`) |
| `charters` | `{ id: "active" \| "version:<semver>", charter: ProcessCharter }` | Assayer (`getActiveCharter` seeds it; `resolveAmendment` publishes) |
| `proving_runs` | `ProvingRun` | Proving Run actions (`runProvingRun`) |
| `sources` | `SourceDocument` | Sourcebook (`addSource`, `loadSampleSources`) |
| `drafting_runs` | `DraftingRun` | Sourcebook (`draftFromSource`; `fileFinding` marks a finding `filed`) |
| `sf_records` | `CrmRecord` | Mock Salesforce FSC org |
| `stripe_objects` | Mock v2 Account, payout method, OutboundPayment, idempotency records | Mock Stripe rail |
| `outbox` | Sent letters (mock email) | Mock email sender |
| `deployments` | `DeploymentRecord` | Mock Vercel client |
| `ops_reports` | `OpsReport` (newest 50 kept) | Ops agent |
| `meta` | Counters (`seq:<name>`), the persisted ledger head (`ledger:head`), mock seed markers, and the Proving Cohort marker (`cohort:current`, a `CohortStatus`) | `nextSequence`, ledger, mocks, `seedCohort` |

Claim ids are `CLM-<YYYY>-<6-digit seq>` (`formatClaimId`, from the `seq:claim` counter).

**Ids and sequences.** Every counter is a `meta` document `seq:<name>`, incremented by `db.nextSequence(name)`. `<nnn>` below is
the counter value padded to at least three digits.

| Id form | Record | Sequence | Notes |
|---|---|---|---|
| `CLM-<YYYY>-<nnnnnn>` | Claim | `claim` | |
| `AMD-<REASON_CODE>-<nnn>` | Charter amendment from the Calibration Log | `proposal:<REASON_CODE>` | Repeated corrections with one code merge into the open amendment |
| `AMD-WIF.<SEGMENT>-<nnn>` | Impact-study amendment | `proposal:WIF.<SEGMENT>` | `<SEGMENT>` is `AUTO_APPROVE_LIMIT`, `MIN_GRADE_SCORE` or `MAX_FRAUD_SCORE` |
| `AMD-SRC.<STEP>-<nnn>` | Sourcebook amendment | `proposal:SRC.<STEP>` | `<STEP>` is the upper-cased `StepId`, e.g. `AMD-SRC.INTAKE-001` |
| `CTRL-SRC-<source nnn>-<n>` | Control proposed by a Sourcebook amendment | `source_control:<sourceId>` | Per source, so two runs of one document never reuse an id; an id already in the charter or on file is skipped |
| `PRV-<nnn>` | Proving run | `proving_run` | |
| `SRC-<nnn>` | Source document | `source` | |
| `DRF-<nnn>` | Drafting run | `drafting_run` | |
| `F-<n>` | Finding, within one drafting run | none (position in the run) | |
| `ops_<nnnnnn>` | Ops report | `ops_report` | |

The dot in `AMD-WIF.` and `AMD-SRC.` cannot occur in a normalized reviewer reason code, so the Calibration Log's
`amendmentReasonCode` (`/^AMD-([A-Z0-9_]+)-\d+$/`) never matches these ids and never merges reviewer evidence into them. The
Sourcebook checks each new `SRC`, `DRF`, `CTRL-SRC` and `AMD-SRC` id against the records on file before using it
(`nextFreeId`), so a lost `meta` file cannot make it overwrite an existing record.

## 2. ClaimRecord anatomy

`ClaimRecord` is the claim file: the reconstructable record of everything that happened (MDL-902 §4). Each top-level field has one owner.

| Field | Type ([`types.ts`](../src/core/types.ts)) | Set by | Notes |
|---|---|---|---|
| `id`, `createdAt` | `string`, `ISODate` | Claim factory | Owned by the orchestrator; a step cannot change them |
| `updatedAt` | `ISODate` | Orchestrator `saveClaim` | Bumped on every persist |
| `status` | `ClaimStatus` | Orchestrator, HITL, payment, compliance, webhook | See [§3](#3-claim-status-state-machine) |
| `submission` | `FnolSubmission` | Claim factory (validated, normalized) | `receivedAt` = notification of claim, which starts §6A and §7B |
| `intake` | `IntakeResult` | Intake agent | Structured extraction and `missingInformation` |
| `verification` | `VerificationResult` | Verification agent | Coverage facts, payable amount, indicators, recommendation |
| `grades` | `GradeReport[]` | Assayer | One `pre_decision` (with routing), one `final` |
| `review` | `HumanReview` | HITL gate | `reasons`, `history[]` (including request_info), `final?`, or `straightThrough?` |
| `decision` | `{ outcome, payoutCents, provision?, decidedAt, decidedBy: ActorRef }` | HITL gate | `decidedBy` is a person, or `system:straight-through-policy` |
| `payment` | `PaymentRecord` | Payment agent, payout webhook | Stripe ids, amount, status, idempotency key |
| `crm` | `CrmLinks` | CRM agent | FSC record ids by object, plus `warnings[]` |
| `communications` | `CommunicationRecord[]` | Comms agent | Full letter bodies, kept in the claim file, not the ledger |
| `compliance` | `ComplianceState` | Claim factory, intake, verification, comms, compliance | Jurisdiction, profile, clocks, findings, attestation |
| `run` | `WorkflowRun { charterVersion, steps: StepState[], trace[] }` | Orchestrator only | `trace` is the ordered list of step outcomes that conformance replays |

### Real example (trimmed)

This was produced by actually running the demo, then reading the stored claim from the data directory:

```bash
MERIDIAN_DATA_DIR=<scratch dir> npm run demo     # simulated LLM, mock integrations
# then: claims.json → CLM-2026-000001 (scenario "clean-auto", straight-through)
```

It was captured on 2026-11-29. Long strings are cut (`…`), and repeated array elements are elided with `// …` comments. Everything
else is verbatim. The data is synthetic: the insurer, the people and the addresses are fictitious.

> **Snapshot note.** The example is a point-in-time capture. Values that depend on rules being revised (see the notes in §6 on
> end-of-day due dates, and the payout rule in [ADR 0002](adr/0002-structured-outputs-code-owns-the-numbers.md)) show what that run
> produced. Treat the field *shapes* as the contract, not the exact instants or amounts.

```jsonc
{
  "id": "CLM-2026-000001",
  "createdAt": "2026-11-29T07:12:33.523Z",
  "updatedAt": "2026-11-29T07:12:33.593Z",
  "status": "closed",
  "submission": {
    "channel": "web",
    "receivedAt": "2026-11-29T07:12:33.521Z",
    "narrative": "I was stopped at the red light on S Lamar at Riverside when a pickup truck rear-ended my 2022 Honda Accord. Re…",
    "claimantName": "Dana Whitfield",
    "claimantEmail": "dana.whitfield@example.com",
    "claimantPhone": "+1-512-555-0101",
    "policyNumber": "AUTO-TX-100245",
    "lossDate": "2026-11-27T07:12:33.521Z",
    "lossLocation": "S Lamar Blvd & W Riverside Dr, Austin, TX",
    "estimatedLossCents": 318000,
    "attachments": [
      {
        "name": "rear-damage-1.jpg",
        "kind": "photo",
        "description": "Rear bumper crushed"
      },
      {
        "name": "lamar-collision-estimate.pdf",
        "kind": "estimate",
        "description": "Repair estimate $3,180.00"
      },
      // … 2 more attachments (police_report, proof_of_loss)
    ],
    "scenario": "clean-auto"
  },
  "intake": {
    "claimant": {
      "name": "Dana Whitfield",
      "email": "dana.whitfield@example.com",
      "phone": "+1-512-555-0101",
      "role": "insured"
    },
    "policyNumber": "AUTO-TX-100245",
    "lineOfBusiness": "auto",
    "lossDate": "2026-11-27T07:12:33.521Z",
    "lossType": "collision",
    "lossLocation": "S Lamar Blvd & W Riverside Dr, Austin, TX",
    "summary": "Collision loss reported on 2026-11-27 at S Lamar Blvd & W Riverside Dr, Austin, TX. Damage…",
    "damagedItems": [
      {
        "description": "Rear bumper",
        "category": "vehicle",
        "estimatedCents": 106000
      },
      // … 2 more: Trunk lid, Both tail lights (106000 each)
    ],
    "estimatedLossCents": 318000,
    "injuriesReported": false,
    "policeReportNumber": "APD-26-118842",
    "missingInformation": [],
    "completenessScore": 1,
    "confidence": 0.95,
    "extractedAt": "2026-11-29T07:12:33.528Z",
    "mode": "simulated"
  },
  "verification": {
    "policyFound": true,
    "policyInForceAtLoss": true,
    "coverageMatched": {
      "code": "COLL",
      "name": "Collision",
      "limitCents": 3500000,
      "deductibleCents": 50000
    },
    "covered": true,
    "exclusionsTriggered": [],
    "fraudSignals": [],
    "fraudScore": 0,
    "documentChecks": [
      {
        "check": "Policy located",
        "passed": true,
        "detail": "Policy AUTO-TX-100245 (auto, TX) on file"
      },
      {
        "check": "Claimant is the named insured",
        "passed": true,
        "detail": "Claimant matches the named insured"
      },
      // … 7 more checks, all passed
    ],
    "proofOfLossComplete": true,
    "recommendedReserveCents": 268000,
    "recommendedPayoutCents": 268000,
    "recommendation": "approve",
    "rationale": "Policy AUTO-TX-100245 (personal auto, TX, status in_force): in force on the date of loss 2026-11-27 …",
    "confidence": 0.95,
    "verifiedAt": "2026-11-29T07:12:33.560Z",
    "mode": "simulated"
  },
  "grades": [
    {
      "id": "GRD-CLM-2026-000001-PRE-1",
      "stage": "pre_decision",
      "gradedAt": "2026-11-29T07:12:33.563Z",
      "charterVersion": "1.0.0",
      "overallScore": 99,
      "letter": "A",
      "dimensions": [
        {
          "key": "conformance",
          "label": "Conformance",
          "score": 100,
          "weight": 0.25,
          "findings": [
            "Trace replays cleanly against Process Charter v1.0.0: 4 of 4 steps before grade completed in the declared order"
          ]
        },
        {
          "key": "timeliness",
          "label": "Timeliness",
          "score": 100,
          "weight": 0.15,
          "findings": [
            "Acknowledgment (NAIC MDL-902 §6A) met in 0 days (standard: 15 days)"
          ]
        },
        // … 4 more dimensions: data_quality 98, decision_quality 95, compliance 100, explainability 100
      ],
      "deviations": [],
      "agentScores": [
        {
          "agent": "intake-agent",
          "score": 98,
          "notes": "Completeness 100%, confidence 0.95, 0 gaps flagged"
        },
        // … 3 more agent scores
      ],
      "routing": {
        "decision": "straight_through",
        "reasons": [
          "Verification recommends approve",
          "Payout $2,680.00 within straight-through limit $5,000.00",
          // … 4 more reasons
        ]
      },
      "recommendations": [
        "No reviewer action needed: approve $2,680.00 straight-through, then confirm the acceptance letter goes out before 2026-12-20 and the payout posts."
      ],
      "narrative": "CLM-2026-000001: collision claim for $3,180.00. The execution trace replays cleanly against Process…",
      "mode": "simulated"
    },
    // … final grade GRD-CLM-2026-000001-FIN-1 (stage final, 99 / A), same shape
  ],
  "review": {
    "requestedAt": "2026-11-29T07:12:33.568Z",
    "reasons": [],
    "history": [],
    "straightThrough": {
      "at": "2026-11-29T07:12:33.568Z",
      "reasons": [
        "Verification recommends approve",
        // … 5 more (same as the grade's routing reasons)
      ]
    }
  },
  "decision": {
    "outcome": "approved",
    "payoutCents": 268000,
    "decidedAt": "2026-11-29T07:12:33.568Z",
    "decidedBy": {
      "type": "system",
      "id": "straight-through-policy"
    }
  },
  "payment": {
    "rail": "stripe_global_payouts",
    "mode": "mock",
    "recipientId": "acct_mock_rVF7AqOQTI3t1EBw",
    "payoutMethodId": "usba_mock_FMaBw0Z3V7tyxxLt",
    "outboundPaymentId": "obp_mock_AhJaaN2rwybhScza",
    "amountCents": 268000,
    "currency": "usd",
    "status": "posted",
    "idempotencyKey": "CLM-2026-000001:payout:v1",
    "createdAt": "2026-11-29T07:12:33.576Z",
    "updatedAt": "2026-11-29T07:12:33.577Z",
    "statementDescriptor": "MERIDIAN CLM"
  },
  "crm": {
    "participantIds": [
      "0Zv8a0jTTK2KYA8C2O"
    ],
    "claimItemIds": [
      "0Zw8a0kkPbYW9PJCI1",
      // … 2 more
    ],
    "claimCoverageIds": [
      "0Zx8a0m1Lt4hkeUCIQ"
    ],
    "warnings": [],
    "mode": "mock",
    "accountId": "0018a01GwKPpLFCAU3",
    "policyId": "0YT8a0ssrtJUU8AGAX",
    "claimId": "0Zu8a0iCX2W8wuxCMB",
    "lastSyncAt": "2026-11-29T07:12:33.586Z",
    "paymentSummaryId": "0Zy8a0nIIAatLtfC2E"
  },
  "communications": [
    {
      "id": "com_03ed12a0afb74d9db55f",
      "claimId": "CLM-2026-000001",
      "kind": "acknowledgment",
      "to": "dana.whitfield@example.com",
      "from": "Meridian Mutual Claims <claims@meridian-mutual.example>",
      "subject": "We received your claim CLM-2026-000001",
      "bodyText": "Meridian Mutual Insurance Company (fictitious)\nNAIC Company …",
      "bodyHtml": "<!doctype html>\n<html lang=\"en\">\n<head>\n…",
      "sentAt": "2026-11-29T07:12:33.553Z",
      "provider": "outbox",
      "providerMessageId": "outbox_21be6343-1aed-4630-af87-df07bfda9591",
      "mode": "mock",
      "regulatoryRefs": [
        "NAIC MDL-902 §6A",
        "NAIC MDL-902 §6D"
      ],
      "generatedBy": "simulated"
    },
    // … 2 more: decision_acceptance, payment_confirmation
  ],
  "compliance": {
    "jurisdiction": "TX",
    "regime": "NAIC_MDL_902",
    "profileId": "NAIC-MDL-902",
    "clocks": [
      {
        "key": "ack_15d",
        "label": "Acknowledge notification of claim (15 days)",
        "regulatoryRef": "NAIC MDL-902 §6A",
        "startedAt": "2026-11-29T07:12:33.521Z",
        "dueAt": "2026-12-14T07:12:33.521Z",
        "status": "met",
        "satisfiedAt": "2026-11-29T07:12:33.553Z"
      },
      {
        "key": "status_45d",
        "label": "Status letter while investigation incomplete (45 days)",
        "regulatoryRef": "NAIC MDL-902 §7B",
        "startedAt": "2026-11-29T07:12:33.521Z",
        "dueAt": "2027-01-13T07:12:33.521Z",
        "status": "not_applicable",
        "cycle": 1
      },
      {
        "key": "decision_21d",
        "label": "Accept/deny after proofs of loss (or notify more time needed) (21 days)",
        "regulatoryRef": "NAIC MDL-902 §7A",
        "startedAt": "2026-11-29T07:12:33.560Z",
        "dueAt": "2026-12-20T07:12:33.560Z",
        "status": "met",
        "satisfiedAt": "2026-11-29T07:12:33.570Z"
      }
    ],
    "findings": [
      {
        "code": "ACK_ON_TIME",
        "severity": "info",
        "detail": "Acknowledgment com_03ed12a0afb74d9db55f sent by email (outbox) on 2026-11-29, 0 day(s) aft…",
        "ref": "NAIC MDL-902 §6A",
        "at": "2026-11-29T07:12:33.588Z"
      },
      {
        "code": "FORMS_PROVIDED",
        "severity": "info",
        "detail": "Acknowledgment com_03ed12a0afb74d9db55f included the claim forms (proof of loss), instruct…",
        "ref": "NAIC MDL-902 §6D",
        "at": "2026-11-29T07:12:33.588Z"
      },
      // … 6 more info findings: DECISION_ON_TIME, STATUS_LETTERS_ON_SCHEDULE, FILE_RECONSTRUCTABLE, PAYMENT_AFTER_DECISION, STRAIGHT_THROUGH_WITHIN_LIMIT, LEDGER_VERIFIED
    ],
    "proofOfLossReceivedAt": "2026-11-29T07:12:33.560Z",
    "attestation": {
      "at": "2026-11-29T07:12:33.588Z",
      "by": "compliance-agent",
      "ledgerHeadHash": "ba4776f4e0ac92717fa315aa5dcd795fad0438bb96dd8fe878553e7b966596ef",
      "eventCount": 46,
      "passed": true
    }
  },
  "run": {
    "charterVersion": "1.0.0",
    "steps": [
      {
        "id": "intake",
        "agent": "intake-agent",
        "status": "completed",
        "attempts": 1,
        "startedAt": "2026-11-29T07:12:33.527Z",
        "endedAt": "2026-11-29T07:12:33.542Z",
        "mode": "simulated",
        "summary": "Collision FNOL extracted — policy AUTO-TX-100245 (by policy number); $3,180.00; completene…"
      },
      {
        "id": "crm_open",
        "agent": "crm-agent",
        "status": "completed",
        "attempts": 1,
        "startedAt": "2026-11-29T07:12:33.542Z",
        "endedAt": "2026-11-29T07:12:33.550Z",
        "mode": "mock",
        "summary": "Opened FSC records (mock): Account 0018a01GwKPpLFCAU3, InsurancePolicy 0YT8a0ssrtJUU8AGAX,…"
      },
      // … 8 more step states, all completed
    ],
    "trace": [
      {
        "step": "intake",
        "status": "completed",
        "at": "2026-11-29T07:12:33.542Z"
      },
      {
        "step": "crm_open",
        "status": "completed",
        "at": "2026-11-29T07:12:33.550Z"
      },
      // … 8 more entries, one per step, in charter order
    ]
  }
}
```

## 3. Claim status state machine

`ClaimStatus` = `received | in_progress | awaiting_human | info_requested | approved | denied | paid | closed | failed`.

```mermaid
stateDiagram-v2
  [*] --> received: POST /api/claims (claim factory)
  received --> in_progress: first step starts
  in_progress --> awaiting_human: human_review waits (routed to a person)
  in_progress --> approved: straight-through policy approves
  awaiting_human --> info_requested: reviewer requests information
  info_requested --> info_requested: further request
  awaiting_human --> approved: approve or adjust (never on a third-party claim)
  info_requested --> approved: approve or adjust (never on a third-party claim)
  awaiting_human --> denied: deny (provision required)
  info_requested --> denied: deny (provision required)
  approved --> paid: payout posted (payment step or webhook)
  paid --> approved: payout returned (webhook), re-issue required
  approved --> approved: payout processing (payment step waiting for the webhook)
  approved --> closed: compliance_close (no payout due, e.g. a $0 approval)
  paid --> closed: compliance_close
  denied --> closed: compliance_close
  in_progress --> failed: step failed
  approved --> failed: step failed
  denied --> failed: step failed
  paid --> failed: step failed
  failed --> in_progress: advance() retry (status restored by statusOnResume)
  closed --> [*]
```

How to read it:

- **Retry.** `failed` is retryable. `advance()` restores the business status the claim had (`statusOnResume`): `paid` if the payout
  posted, else the decision outcome, else `info_requested`, else `in_progress`. It then re-runs the failed step. The diagram draws only
  the `→ in_progress` edge, for brevity.
- **Waiting is a status, not a step outcome.** `awaiting_human` and `info_requested` both mean the `human_review` step is `waiting`.
  The orchestrator does not overwrite `info_requested` with `awaiting_human`.
- **Money in flight keeps the claim open.** A payout that is still `processing` when the payment step polls it makes the step
  *wait* ("settlement pending"). The claim stays `approved` and does not close. The Stripe webhook settles it: on `posted` the claim
  becomes `paid` and the run resumes to close.
- **A failed payout is re-issued, not re-polled.** A `failed`, `returned` or `canceled` payout adds a `PAYOUT_<STATUS>` finding and
  fails the payment step. The next `advance()` re-issues it as a new attempt under the next idempotency-key version (`…:payout:v2`, …).
  The failed attempt is kept in `payment.previousAttempts` ([ADR 0009](adr/0009-stripe-global-payouts-idempotency-webhooks.md)).
- **`closed` is terminal.** `advance()` on a closed claim is a no-op.
- **Who sets what.** `paid` is set by the payment agent or by `applyPayoutUpdate`. `closed` is set by `complianceCloseStep`, and by the
  orchestrator's `finishRun` when no step is left.

## 4. Step state machine

`StepStatus` = `pending | running | waiting | completed | skipped | failed`, per `StepState` in `claim.run.steps`.

```mermaid
stateDiagram-v2
  [*] --> pending: claim created (initialSteps)
  pending --> running: orchestrator starts an attempt (attempts + 1, startedAt)
  running --> completed
  running --> skipped: not applicable (e.g. payment on a denial)
  running --> waiting: human_review routed to a person, or payment settlement pending
  running --> failed: handler returned failed, or threw
  waiting --> waiting: re-polled by advance(), same attempt, no trace entry
  waiting --> completed: reviewer's final decision, or the payout settles (webhook resumes the run)
  failed --> running: advance() retry
  completed --> [*]
  skipped --> [*]
```

- Every outcome appends `{ step, status, at }` to `run.trace` and writes the ledger event `step.<status>`. The start writes `step.started`.
- A re-polled waiting step that is *still* waiting adds nothing, so polling never looks like rework.
- Only the human gate's `waiting` turns the claim `awaiting_human`. A payment step waiting for settlement leaves the claim `approved`.
- `completed` and `skipped` are final for that run. `currentStep` is the first step of `STEP_ORDER` in neither state.
- Failures carry `error`, a single line of at most 500 characters with no stack trace (`errorMessage`). One `advance()` may run at most
  `STEP_ORDER.length × 2` steps before it halts with `run.halted`.

## 5. Audit event schema and hash chain

`AuditEvent` ([`types.ts`](../src/core/types.ts)), appended only through `AuditLedger.append` ([`src/core/ledger.ts`](../src/core/ledger.ts)):

| Field | Type | Meaning |
|---|---|---|
| `seq` | `number` | 1, 2, 3, … with no gaps (assigned by the ledger) |
| `id` | `string` | `evt_<uuid>` |
| `ts` | `ISODate` | The event time, from the injected clock (time travel works) |
| `claimId?` | `string` | Absent for platform events (`compliance.sla_sweep`, `ops.*`, `charter.amendment.resolved`, and every Process Insights and Sourcebook event below, including the `llm.generate` of `charter.draft_from_source`) |
| `actor` | `ActorRef { type: agent \| human \| system, id, name? }` | e.g. `agent:comms-agent`, `human:adjuster.lee`, `system:straight-through-policy`, `system:cron`, `system:stripe-webhook`, `system:proving-cohort` |
| `action` | `string` | A dotted verb (catalog below) |
| `category` | `AuditCategory` | `workflow \| decision \| communication \| payment \| crm \| compliance \| grading \| llm \| security \| ops` (`security` is used only by `intake.summary.rejected`) |
| `step?` | `StepId` | The step the event happened in |
| `mode?` | `ExecutionMode` | `llm \| simulated \| mock \| live \| human \| system` |
| `detail` | `Record<string, unknown>` | **PII-minimized** before hashing (see below) |
| `regulatoryRefs?` | `string[]` | `MDL_902.*` constants, e.g. `"NAIC MDL-902 §7A"` |
| `prevHash` | `string` | The previous event's `hash` (`"0" × 64` for `seq` 1) |
| `hash` | `string` | Hex SHA-256 |

**Chain formula** (`hashEvent`, `canonicalJson`):

```text
hash_n    = SHA-256( prevHash_n ‖ canonicalJSON(event_n with "hash" removed) )
canonical = JSON.stringify(value) with object keys sorted recursively and undefined values dropped
```

This was checked independently when the ledger was built. A short Node script, with no repo imports and only `node:crypto`,
re-implemented the formula and verified all 234 events of the demo run of that time (head `e84a7130a91a…`), matching
`npm run demo`'s own "hash chain intact · 234 events". The demo has since grown to 298 events (313 with the Process
Insights sections); `npm run ledger:verify` checks whatever chain is in the store now.

**Head anchoring.** On every append the ledger also stores its head `{ seq, hash }` in `meta` as `ledger:head`. `verify()` fails if the
chain does not reach that head, which is what catches a truncated tail. The service's `verifyLedger()` also checks every claim
attestation's `ledgerHeadHash` / `eventCount` against the chain ([ADR 0004](adr/0004-hash-chained-audit-ledger.md) explains what this
does and does not prove).

**PII minimization** (`sanitizeDetail`, applied on append):

- emails are masked (`d***@example.com`);
- strings are cut at 400 characters, arrays at 50 items, nesting at 6 levels;
- the values of `narrative`, `bodyHtml`, `bodyText`, `html`, `text`, `body`, `bankToken`, `accountNumber`, `routingNumber`, `ssn`,
  `prompt` and `system` become `"[redacted]"`.

**A real event** from the same run (seq 16):

```json
{
  "seq": 16,
  "id": "evt_641bbf1b-8e35-4c7b-b0c7-460f0d296a14",
  "ts": "2026-11-29T07:12:33.555Z",
  "claimId": "CLM-2026-000001",
  "actor": { "type": "agent", "id": "comms-agent" },
  "action": "email.sent",
  "category": "communication",
  "step": "acknowledge",
  "mode": "mock",
  "detail": {
    "kind": "acknowledgment",
    "communicationId": "com_03ed12a0afb74d9db55f",
    "to": "d***@example.com",
    "subject": "We received your claim CLM-2026-000001",
    "provider": "outbox",
    "providerMessageId": "outbox_21be6343-1aed-4630-af87-df07bfda9591",
    "generatedBy": "simulated",
    "clocks": [{ "key": "ack_15d", "change": "satisfied", "status": "met", "dueAt": "2026-12-14T07:12:33.521Z" }]
  },
  "regulatoryRefs": ["NAIC MDL-902 §6A", "NAIC MDL-902 §6D"],
  "prevHash": "92e9c946f27bcc6d7c4972c122edb03a250ef7e639af2089000610a1805830ce",
  "hash": "8f0f73f4631b965294f897e49f19e6ea4ff509d663396364a31cf1e3f7f6f35c"
}
```

**Action catalog** (from the source; ✓ = seen in the demo run's ledger of 2026-11-29, before Process Insights; ◆ = added with Process
Insights, detail keys below):

| Category | Actions |
|---|---|
| `workflow` | `claim.received` ✓, `step.started` ✓, `step.completed` ✓, `step.waiting` ✓, `step.skipped` ✓, `step.failed`, `step.reopened`, `run.completed` ✓, `run.halted`, `policy.resolved` ✓, `policy.unresolved`, `intake.extracted` ✓, `charter.amendment.created` ✓, `charter.amendment.evidence_added`, `charter.version.bumped`, `charter.proving_run.completed` ◆, `sourcebook.source.added` ◆, `sourcebook.draft.completed` ◆ |
| `llm` | `llm.generate` ✓, with detail `{ task, model?, fallbackReason?, usage?, latencyMs }` |
| `decision` | `verification.completed` ✓, `review.straight_through` ✓, `review.decided` ✓, `review.info_requested` ✓, `review.coverage_override`, `calibration.recorded` ✓, `charter.amendment.resolved`, `charter.amendment.proving_cited` ◆ |
| `communication` | `email.sent` ✓, `email.failed`, `claim_file.notation` |
| `payment` | `payment.recipient.ensured` ✓, `payment.created` ✓, `payment.status` ✓, `payment.blocked`, `payment.status_changed` (webhook), `payment.reissued` |
| `crm` | `crm.account.upserted` ✓, `crm.policy.linked` ✓, `crm.claim.created` ✓, `crm.participant.created` ✓, `crm.items.created` ✓, `crm.claim.updated` ✓, `crm.coverage.created` ✓, `crm.payment_summary.created` ✓ |
| `compliance` | `compliance.jurisdiction.resolved` ✓, `compliance.proof_of_loss.received` ✓, `compliance.attested` ✓, `compliance.sla_sweep` ✓, `compliance.attestation_invalidated`, `compliance.finding_remediated`, `control.violation`, `charter.dossier.published` ◆ |
| `grading` | `grading.completed` ✓ |
| `security` | `intake.summary.rejected` (a model-written intake summary failed the outbound screen and was replaced) |
| `ops` | `ops.check`, `ops.deploy.triggered`, `ops.deploy.blocked`, `ops.deploy.failed`, `cohort.seeded` ◆ |

**Process Insights and Sourcebook events.** None carries a `claimId`. Details are ids, hashes, codes and counts: no document text,
no quotation, no statement, no prompt and no file content.

| Action | Actor · category · mode | Detail keys | Written by |
|---|---|---|---|
| `cohort.seeded` | `system:proving-cohort` · `ops` · `system` | `generator`, `seed`, `waves`, `sample`, `claims`, `submitted`, `reviews`, `infoRequests`, `bettermentAdjustments`, `sweeps`, `sweepsSkipped`, `payoutReversals`, `lateReviews`, `leftOpen`, `awaitingInformation`, `crossClaimSignals`, `charterVersions`, `amendmentId`, `provingRunId`, `dayZero`, `endsAt`, `errors` (the exact count, even when the marker lists only 40) | `seedCohort` ([`src/insights/cohort/index.ts`](../src/insights/cohort/index.ts)) |
| `charter.proving_run.completed` | `human:<requestedBy>` · `workflow` · `system` | `provingRunId`, `scenario` (`amendment` \| `what_if`), `proposalId` (amendment scenario), `changeKind`, `thresholdKey`, `from`, `to` (threshold changes), `charterVersion`, `measurable`, `notMeasurable` (`not_tightening` \| `no_evaluator`, when not measurable), `claims`; when measurable also `replayed`, `notReplayable`, `baselineMismatch`, `straightThroughBefore`, `straightThroughAfter`, `flipped`, `syntheticReplayed`; for an amendment with evidence claims `evidenceClaims`, `evidenceFlipped`, `evidenceAlreadyGated` | `runProvingRun` ([`src/insights/proving-actions.ts`](../src/insights/proving-actions.ts)) |
| `charter.amendment.proving_cited` | `human:<reviewer>` · `decision` · `human` | `proposalId`, `provingRunId`, `scenario`, `charterVersion`, `measurable`, `claims`; when measurable also `replayed`, `notReplayable`, `baselineMismatch`, `straightThroughBefore`, `straightThroughAfter`, `flipped` | `citeProvingRun`, just before an acceptance is attempted, when a run for the amendment exists at the active charter version; once per reviewer and run. It is appended even when the acceptance is then refused as stale |
| `charter.amendment.created` (origin `impact_study`) | `human:<proposedBy>` · `workflow` · `human` | `proposalId`, `origin`, `title`, `targetNode`, `changeKind` (`adjust_threshold`), `thresholdKey`, `from`, `to`, `evidenceClaims` (0), `charterVersion`; with a run also `provingRunId`, `flipped`, `replayed` | `proposeThresholdAmendment` |
| `charter.amendment.created` (origin `sourcebook`) | `human:<proposedBy>` · `workflow` · `human` | `id`, `proposalId`, `origin`, `sourceId`, `sourceSha256`, `draftingRunId`, `findingId`, `targetNode`, `changeKind` (`add_control`), `controlId`, `controlKind`, `regulatoryRef` (only when derived from the registry), `evidenceClaims` (0), `charterVersion`, `injectionSuspected` | `fileFinding` ([`src/insights/sourcebook/index.ts`](../src/insights/sourcebook/index.ts)) |
| `charter.dossier.published` | `human:<publishedBy>` · `compliance` · `human`; `regulatoryRefs` §4 | `charterVersion`, `canonicalSha256`, `stamp` (`draft` \| `final`), `active`, `files` (`{ format, sha256, bytes }` for md, bpmn and json) | `recordDossierPublished` ([`src/insights/dossier/publish.ts`](../src/insights/dossier/publish.ts)) |
| `sourcebook.source.added` | `human:<addedBy>` · `workflow` · `human` | `sourceId`, `sha256`, `chars`, `kind`, `synthetic` | `addSource`, `loadSampleSources` |
| `llm.generate` (task `charter.draft_from_source`) | `agent:assayer-agent` · `llm` · `llm` \| `simulated` | `task`, `model`, `fallbackReason`, `usage`, `latencyMs` (no `claimId`, no `step`) | `draftFromSource` |
| `sourcebook.draft.completed` | `human:<requestedBy>` · `workflow` · `llm` \| `simulated` | `draftingRunId`, `sourceId`, `sha256`, `charterVersion`, `fallbackReason?`, `findings`, `byStatus` (`new`, `already_covered`, `filed`), `byKind` (`control`, `exception_path`, `open_question`), `rejected` (a count per rejection reason), `rejectedTotal`, `malformed`, `injectionSuspected`, `injectionCategories` (detector category ids, never the matched text) | `draftFromSource` |

The Calibration Log's own `charter.amendment.created` (origin `human_correction`) carries `proposalId`, `reasonCode`, `title`,
`targetNode`, `changeKind` and `evidenceClaims`, with actor `agent:assayer-agent` and mode `system`. An acceptance refused as stale
(409) writes no `charter.amendment.resolved` and no `charter.version.bumped`.

## 6. SLA clock lifecycle

`SlaClock { key, label, regulatoryRef, startedAt, dueAt, satisfiedAt?, status, cycle? }` lives in `claim.compliance.clocks`. The
arithmetic is in [`src/core/regulatory.ts`](../src/core/regulatory.ts), and the deadlines come from the claim's regulatory profile
(`compliance.profileId`, chosen by the risk state).

| Key | Ref | Opens | Due | Satisfied by |
|---|---|---|---|---|
| `ack_15d` | §6A | At notification of claim (`submission.receivedAt`), in `initComplianceState` | `ackDays` after the start | The acknowledgment letter or the dated claim-file notation |
| `decision_21d` | §7A | When verification finds proofs of loss complete (`markProofOfLoss`), or at the decision letter if they were never marked | `decisionDays` after the start | The written acceptance or denial |
| `status_45d` | §7B | Cycle 1 at notification | `statusIntervalDays × cycle` after notification | A status letter, which satisfies the cycle and arms cycle *n*+1; closed (`not_applicable`) by the decision letter |

Rules that apply to every clock:

- **Day counting is per clock.** Each profile says whether *that* clock counts calendar or business days. Business days skip Saturday
  and Sunday only; holidays are not modeled ([ADR 0010](adr/0010-regulatory-profiles-with-verification-flags.md)).
- **Deadlines fall at the end of the due day (UTC).** An act at any time on the due date is timely.
- **Jurisdiction rebase.** When intake resolves the policy's state, open, unsatisfied clocks are recomputed from their original start
  under the new profile (`rebaseJurisdiction`).

```mermaid
stateDiagram-v2
  [*] --> open: makeClock (initComplianceState / markProofOfLoss / rearmStatusClock)
  open --> met: satisfied on or before the due day (or at any time once extended)
  open --> breached: past due (refreshClockStatuses), or satisfied after the due day
  breached --> breached: satisfied late (satisfiedAt recorded; stays breached)
  open --> open: decision_21d only, a timely §7B notice sets extendedAt (no breach at the due day)
  open --> not_applicable: status_45d only, a decision letter closes the cycle
  met --> [*]
  breached --> [*]
  not_applicable --> [*]
```

- **Extended (`extendedAt`).** If the decision cannot be made within the 21 days, a §7B "more time needed" notice sent *inside* the
  window stamps `extendedAt` on `decision_21d`. The clock stays `open`, is not breached at its due day, and is `met` when the written
  decision goes out. From then on the §7B 45-day status-letter cadence carries the timeliness obligation. The extension holds only
  while every status letter goes out on time (`extensionHolds` / `extensionLapse` in `src/core/regulatory.ts`); once one is missed
  or sent late, the clock counts from its own 21-day date again everywhere it is shown, and the compliance evaluation reports
  `DECISION_OVERDUE` (still pending) or `DECISION_LATE` (decided after that date, although the clock is stored `met`). The review
  queue order, the dashboard's next deadline and the ops SLA-backlog check skip an open extended decision clock while its extension
  holds (`runningClocks`), and the claim file shows "Extended by §7B notice on <date> · 45-day status letters govern"; a lapsed one
  reads "Extension lapsed (status letter cycle N missed)" followed by its countdown ("Overdue by N days" once past the date),
  toned by that date again, and a decision made after the date under a lapsed extension reads "Decided N days after the due date ·
  extension lapsed (…)" in the danger tone, not "Met · extended". The Assayer judges it the same way:
  while the extension holds, the clock raises no `sla_breach` and no timeliness deduction; once a status letter is missed, a
  pending clock past its 21-day date is a critical `sla_breach` (−40 timeliness) and a decision made after that date a warning
  `sla_breach` (−25). With no such notice by the due day, the clock breaches (compliance finding `DECISION_OVERDUE`, critical).
- **The SLA sweep.** `slaSweep(asOf)` refreshes statuses for every open claim without a communicated decision. It sends the §7B
  letter when the current cycle is due within 3 days (`STATUS_LETTER_LEAD_DAYS`) or overdue, and reports outstanding breaches. It runs
  daily through Vercel Cron, or on demand with a time-travel `asOf` (`POST /api/sla-sweep`).
- **Downstream.** The clocks feed the assayer's timeliness dimension, the conformance `sla_breach` deviations, the compliance
  findings (`ACK_*`, `DECISION_*`, `STATUS_*`), and the KPIs `slaMetRate` = met / (met + breached) and `openSlaClocks`.

## 7. Salesforce FSC object mapping

> **Caveat: the field names are unverified against a live org.** The mapping in
> [`src/integrations/salesforce/field-map.ts`](../src/integrations/salesforce/field-map.ts) is best-effort. The live adapter calls
> `describe` on each sObject and **drops any field the org does not expose**, reporting it in `claim.crm.warnings` instead of failing
> the write. `[custom]` fields (`Meridian_*__c`, including the external-id field) must be created in the org. Picklist values are
> illustrative. See [ADR 0008](adr/0008-salesforce-fsc-describe-driven-mapping.md).

Every object is upserted on the external-id field `SALESFORCE_EXTERNAL_ID_FIELD` (default `Meridian_External_Id__c`).

| sObject | Meridian data written | External id value | Step | Link on `claim.crm` |
|---|---|---|---|---|
| `Account` | Policyholder (else claimant) name, phone, `PersonEmail` (person accounts only), `BillingState` | Holder email, lowercased (else `<claimId>:account`) | `crm_open` | `accountId` |
| `InsurancePolicy` | `Name` = policy number, `NameInsuredId` → Account, `PolicyType`, `Status`, `EffectiveDate`, `ExpirationDate`, `Meridian_Risk_State__c` | Policy number, uppercased (upserted only when no policy with that `Name` exists; otherwise an empty `NameInsuredId` is filled) | `crm_open` | `policyId` |
| `Claim` | `Name` = claim id, `AccountId`, `PolicyNumberId`, `ClaimType`, `LossType`, `LossDate`, `ReportedDate` (notification), `Status` (`fscClaimStatus`), `Summary`, `EstimatedAmount`, `ApprovedAmount`, `FinalizedDate`, `Meridian_Denial_Provision__c` (§7A) | `<claimId>` | `crm_open`, updated in `crm_settle` | `claimId` |
| `ClaimParticipant` | `ClaimId`, `ParticipantId` → Account (unset for a third party), `ParticipantRole` = `Claimant`, `Meridian_Claimant_Name__c`, `Meridian_Relationship__c` | `<claimId>:participant:claimant` | `crm_open` | `participantIds[]` |
| `ClaimItem` | `ClaimId`, `ClaimParticipantId`, `Name`, `Description`, `EstimatedAmount`, `Meridian_Item_Category__c`, `Meridian_Line_Number__c` (one per damaged item) | `<claimId>:item:<n>` | `crm_open` | `claimItemIds[]` |
| `ClaimCoverage` | `ClaimId`, `Name`, `ReserveAmount` (case reserve; 0 after a denial), `LimitAmount`, `DeductibleAmount`, `Meridian_Coverage_Code__c` | `<claimId>:coverage:<code>` | `crm_settle` | `claimCoverageIds[]` |
| `ClaimPaymentSummary` | `ClaimId`, `Name`, `TotalPaymentAmount` (disbursed: posted or processing), `PayeeId`, `PaymentDate`, `Meridian_Payment_Reference__c` (Stripe `obp_…`), `Meridian_Payment_Status__c` | `<claimId>:payment-summary` | `crm_settle` (approved claims with a payout only) | `paymentSummaryId` |
| `Case` | Mapped (`CASE_FIELDS`), **not written** by the current CRM agent | `<claimId>:case` | — | `caseId` (unused) |

Amounts are converted from cents to decimals only at this boundary (`centsToAmount`). In the demo run, the mock org ended with 5
Account, 5 InsurancePolicy, 5 Claim, 5 ClaimParticipant, 16 ClaimItem, 4 ClaimCoverage and 2 ClaimPaymentSummary records, with no
dropped-field warnings. The mock's `describe` exposes exactly the mapped fields, so warnings appear only against a real org.

## 8. Governance records

| Record | Type | Key fields |
|---|---|---|
| Process Charter | `ProcessCharter` (+ optional `thresholds` extension, `GovernedCharter`) | `id`, `version` (semver; minor bumped per accepted proposal), `nodes[]` (`CharterNode`: id, label, agent, lane, controls[], expectedDurationMins), `edges[]` (with `condition`), `changelog[]` |
| Grade | `GradeReport` | `stage`, `charterVersion`, `overallScore`, `letter`, `dimensions[]` (key, score, weight, findings), `deviations[]` (`ConformanceDeviation`: type, step?, control?, severity), `routing`, `mode` |
| Calibration Log entry | `CalibrationEntry` | `id` (`dec_<claimId>_<ms>`), `agentRecommendation` {recommendation, payoutCents, gradeLetter?}, `humanDecision` {decision, payoutCents}, `agreed`, `delta`, `reasonCode?`, `proposalId?` |
| Charter amendment | `CharterAmendment` | `id` (three forms, below), `source` (`AmendmentSource`), `title`, `description`, `targetNode`, `change` (`add_control` \| `adjust_threshold`), `evidenceClaimIds[]`, `status` (proposed → accepted \| rejected), `resolvedAt`, `resolvedBy`, `provingRunId?`, `provenance?` |
| Ops report | `OpsReport` | `id` (`ops_NNNNNN`), `checks[]` {name, status, detail}, `summary`, `deployment?` |

**Where an amendment comes from.** `AmendmentSource` has four members, and the id form follows the origin:

| `source` | Created by | Id | `change` | Extra fields |
|---|---|---|---|---|
| `human_correction` | The Calibration Log, from reviewer disagreements merged by reason code (`recordHumanDecision`) | `AMD-<REASON_CODE>-<nnn>` | `add_control` or `adjust_threshold`, from a fixed blueprint table | — |
| `conformance_pattern` | Declared in the union; no code path creates one today | — | — | — |
| `impact_study` | A person filing a what-if proving run (`proposeThresholdAmendment`, `POST /api/charter/impact-amendments`) | `AMD-WIF.<SEGMENT>-<nnn>` | `adjust_threshold` only, tighten-only, `targetNode: "grade"` | `provingRunId`: the proving run filed with it |
| `sourcebook` | A person filing one verified Sourcebook finding (`fileFinding`) | `AMD-SRC.<STEP>-<nnn>` | `add_control` only: a declared control `CTRL-SRC-<source nnn>-<n>` | `provenance`: `AmendmentProvenance` |

`AmendmentProvenance` is `{ sourceId, sourceTitle, sourceSha256, draftingRunId, findingId, quote, start, end }`: the document, its
hash at drafting, the run and finding, and the verified quotation with its offsets in `SourceDocument.text`.

Whatever its origin, an amendment changes nothing until a person accepts it (`resolveAmendment`). Acceptance re-checks an
`adjust_threshold` against the charter as it stands: if an accepted amendment already governs that threshold at an equal or stricter
value, the acceptance is refused with 409 and the amendment stays `proposed` (`assertThresholdStillTightens`,
[ADR 0005](adr/0005-governed-process-charter-and-calibration-log.md)).

In the demo run, the Calibration Log held 3 entries (1 agreed), and the proposals collection held `AMD-BETTERMENT_REMOVED-001`
(`add_control` on `verify`) and `AMD-DUTIES_AFTER_LOSS-001` (`adjust_threshold` of `routing.maxFraudScore`), both `proposed`.

## 9. Process insights and Sourcebook records

The types are in [`src/core/types.ts`](../src/core/types.ts), in the blocks *Process insights: derived read models, never
authoritative* and *Sourcebook*. Most of them are computed on read and never stored ([ADR 0013](adr/0013-insights-as-derived-read-models.md));
the stored ones are marked.

**Shared shapes**

| Type | Shape | Notes |
|---|---|---|
| `Share` | `{ hits, n }` | A rate as counts. Printed "hits of n"; a percentage only when n ≥ 30 (`MIN_RATE_N`, `formatShare` in [`src/insights/format.ts`](../src/insights/format.ts)) |
| `DurationStat` | `{ n, medianMs, p90Ms, maxMs }` | Nearest-rank statistics: every value is an observed duration |
| `RoutingThresholdKey` | `"routing.autoApproveLimitCents" \| "routing.minGradeScore" \| "routing.maxFraudScore"` | Equal to `THRESHOLD_KEYS` in `charter.ts` (asserted by a test) |
| `RoutingPolicy` | `{ mode, autoApproveLimitCents, minGradeScore, maxFraudScore }` | Structurally `AppConfig["routing"]` |

**Process insights**

| Type | Stored? | Key fields |
|---|---|---|
| `CohortOptions` | no | `seed?`, `waves?` (1 \| 2), `sample?` |
| `CohortStatus` | yes: `meta` / `cohort:current` | `loaded`, `generator?` (`proving-cohort/1`), `seed?`, `waves?`, `claims?`, `dayZero?`, `endsAt?` (simulated clock range), `charterVersions?`, `plantedEffects?`, `crossClaimSignals?`, `routing?` (forced during seeding), `notes?` (seeding errors start with `error: `). `{ loaded: false }` when there is no marker |
| `CohortResult` | no | `status`, `claims`, `reviews`, `sweeps`, `payoutReversals`, `ledgerOk`, `elapsedMs` |
| `TraceEvent` | no | `caseId`, `seq` (the only ordering key), `at`, `activity` (`StepId`), `lifecycle` (`start \| complete \| suspend \| skip \| fail \| reopen \| info_request`), `resource`, `resourceType`, `mode?`, `attempt?`, `durationMs?` |
| `TraceCase` | no | `caseId`, `charterVersion` (of the pre-decision grade, else the run), `closed`, `ledgerBacked`, `attributes: CaseAttributes` |
| `CaseAttributes` | no | `channel`, `lossType`, `lineOfBusiness`, `jurisdiction`, `routing`, `outcome`, `fraudBand` (`none \| low \| elevated \| high \| unknown`), `payoutBand` (`none \| under_1k \| 1k_to_5k \| over_5k`), `synthetic` |
| `EventLog` | no | `cases`, `events`, `degradedCaseIds` (claims rebuilt from `run.trace` because the ledger has no step rows for them) |
| `PathVariant`, `FlowEdge`, `PathsReport` | no | Variants (`key`, `tokens`, `cases`, `caseIds`, `closedCases`, `medianCycleMs`, `outcomes`, `reworkCases`, `declared`), directly-follows edges (`from`, `to`, `count`, `declared`) and charter edges never taken (`untraversed`) |
| `StepDwell`, `DwellReport` | no | Per step `executions`, `processing` (null = not measured), `waitBefore`, `expectedMins`, `selfLoops`, `loops`, `reworkCases`; the report's `clock` (`measured \| frozen`), `gate` (`decided`, `open`, `dwell`, `infoLoops`), `rework`, `bottleneck` |
| `DriverTarget`, `DriverRow` | no | Targets `any_deviation \| sent_to_human \| reviewer_override \| sla_breach \| rework`; a row is `{ attribute, value, inGroup: Share, rest: Share, differencePts, support: anecdotal \| indicative }` |
| `ProvingScenario` | inside `ProvingRun` | `{ kind: "amendment", amendmentId }` \| `{ kind: "what_if", key, to }` |
| `ProvingRun` | yes: `proving_runs` | `id` (`PRV-<nnn>`), `at`, `requestedBy`, `scenario`, `charterVersion` (active when computed), `change` (the parsed change), `measurable`, `notMeasurableReason?`, `population` (`claims`, `replayed`, `notReplayable`, `baselineMismatch`), `straightThrough` (`before`, `after`: `Share`), `flippedCount`, `flipped: ProvingFlip[]` (at most 50: `claimId`, `charterVersion`, `addedReasons`, `payoutCents`, `fraudScore`, `gradeScore`), `evidence?`, `synthetic: Share`, `notes` |
| `CharterVersionRef` | no (read from `charters`) | `version`, `publishedAt`, `active`, `change?`, `proposalId?` |
| `CharterDelta`, `CharterRedline` | no | `kind` (`control_added \| control_changed \| control_removed \| threshold_changed \| edge_added \| edge_removed \| node_changed`), `node?`, `controlId?`, `thresholdKey?`, `before?`, `after?`, `attributedTo?`; the redline's `deltas` and `unattributed` |
| `VersionCohort`, `VersionComparison` | no | Per version `gradedClaims`, `straightThrough`, `agreement`, `gateDwell`, `deviationsPerClaim`, `topPath`; the comparison's `verdict` (`insufficient_data \| compared`), `minCohort`, `variantDistance`, `predicted?`, `caveats` |
| `DossierFormat`, `DossierManifest` | the manifest's values go into a `charter.dossier.published` event | `md \| bpmn \| json`; `{ charterVersion, canonicalSha256, stamp: draft \| final, files: { format, sha256, bytes }[] }`. The files themselves are regenerated on request, never stored |
| `ControlEnforcement`, `Hallmark` | no | `replayed \| declared_only`; per control `controlId`, `node`, `origin` (`baseline \| amendment`), `amendmentId?`, `amendmentSource?`, `sourceId?`, `sinceVersion`, `verifier` (null = unattested), `authority?`, `evidenceClaims`, `enforcement` |
| `StepWarrant` | no | `rule_automated \| agent \| agent_under_gate \| human`, derived from the charter |
| `FinenessCheck`, `FinenessReport` | no | Per check `id`, `group` (`structure \| controls \| provenance \| integrity`), `status` (`pass \| warn \| fail`), `subjects`, `detail`; the report's `failed`, `warned`, `stamp` (`final` when nothing fails). No score |

**Sourcebook**

| Type | Stored? | Key fields |
|---|---|---|
| `SourceKind` | — | `procedure \| interview_notes \| policy_memo \| regulation_excerpt` |
| `SourceDocument` | yes: `sources` | `id` (`SRC-<nnn>`), `title` (1–120), `kind`, `text` (1–20,000 characters after line endings are normalized), `chars`, `sha256` (of `text`), `addedBy`, `addedAt`, `synthetic` (true only for the two shipped samples) |
| `FindingKind`, `FindingStatus` | — | `control \| exception_path \| open_question`; `new \| already_covered \| filed` |
| `SourceFinding` | inside `DraftingRun` | `id` (`F-<n>`), `kind`, `step` (`StepId \| null`), `statement`, `quote`, `start`, `end` (`quote` is `text.slice(start, end)`), `controlKind?`, `regulatoryRef?` (only from the regulatory registry, never from the model), `status`, `coveredBy?` (control id), `amendmentId?` (when filed) |
| `DraftRejection` | inside `DraftingRun` | `quote_not_found \| ungrounded_number \| unsafe_text \| duplicate_in_run \| over_limit \| invalid_step` |
| `DraftingRun` | yes: `drafting_runs` | `id` (`DRF-<nnn>`), `sourceId`, `sourceSha256`, `at`, `requestedBy`, `mode` (`llm \| simulated`), `fallbackReason?`, `charterVersion`, `findings` (at most 25), `rejected` (`{ reason, count }` for all six reasons), `injectionSuspected`, `notes` |

A drafting run is written once and changed only when `fileFinding` marks one of its findings `filed` with the `amendmentId`. A
source document is never edited: filing re-checks its hash and the quotation's offsets, and refuses (409) when they no longer match.
