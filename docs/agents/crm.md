# Agent card — Salesforce FSC agent

| | |
|---|---|
| **Id** | `crm-agent` (roster name "Salesforce FSC Agent", kind `integration`) |
| **Owned steps** | `crm_open` (lane *Systems of Record*, after intake, target 5 min) and `crm_settle` (after the decision and payment, target 5 min) |
| **Charter controls** | `CTRL-SOR-LINKED` (the claim is linked to its policy and claimant before adjudication), `CTRL-SOR-SETTLED` (the system of record reflects the final decision, reserve and payment) |
| **Code** | [`src/agents/crm/`](../../src/agents/crm), [`src/integrations/salesforce/`](../../src/integrations/salesforce) |
| **Decision record** | [ADR 0008](../adr/0008-salesforce-fsc-describe-driven-mapping.md) |

## Purpose

Keep the insurance system of record, Salesforce Financial Services Cloud, in step with the claim run. The agent creates and updates
Account, InsurancePolicy (link), Claim, ClaimParticipant, ClaimItem, ClaimCoverage and ClaimPaymentSummary records with idempotent
external-id upserts. Fields the org does not expose are reported, not fatal.

## Inputs

- `crm_open`: `ctx.claim.intake` (required), and the policy resolved from `intake.policyNumber`.
- `crm_settle`: `ctx.claim.decision` (required), `verification.coverageMatched` and `recommendedReserveCents`, `ctx.claim.payment`,
  and the existing `ctx.claim.crm` links.
- `ctx.integrations.crm`: [`CrmClient`](../../src/core/integrations.ts) (`describeFields`, `create`, `update`, `upsertByExternalId`, `findOne`, `list`).
- `ctx.config.salesforce.externalIdField` (default `Meridian_External_Id__c`).

## Outputs

`ctx.claim.crm`: [`CrmLinks`](../../src/core/types.ts). Fields: `mode`, `accountId`, `policyId`, `claimId`, `participantIds[]`,
`claimItemIds[]`, `claimCoverageIds[]`, `paymentSummaryId`, `caseId?` (declared, not written by this version), `lastSyncAt`, and
`warnings[]` (dropped fields and link anomalies). The records themselves are `CrmRecord` objects in the org, or in the mock's
`sf_records` collection, and are readable through `MeridianService.crmRecords(claimId)`.

| Step | Writes |
|---|---|
| `crm_open` | Account upsert (the policyholder, else the claimant) → InsurancePolicy, found by `Name` = policy number (only an *empty* named-insured lookup is filled), else upserted → Claim upsert → ClaimParticipant (the claimant) → one ClaimItem per damaged item |
| `crm_settle` | Claim update (status, approved amount, finalized date, denial provision), falling back to an upsert if the linked Id is gone → ClaimCoverage for the matched coverage (reserve released to 0 on denial) → ClaimPaymentSummary, only when approved and a payout exists |

Claim status mapping (`fscClaimStatus`, illustrative picklist values, first match wins): paid → `Paid`, denied → `Denied`, approved → `Approved`,
awaiting a human → `Under Review`, closed → `Closed`, otherwise `Open`. The full object mapping is in
[DATA_MODEL.md § 7](../DATA_MODEL.md#7-salesforce-fsc-object-mapping).

## LLM usage

None.

## Deterministic fallback

Not applicable, since there is no LLM. The **mock FSC org** ([`salesforce/mock.ts`](../../src/integrations/salesforce/mock.ts)) is the
offline counterpart:

- `describe` exposes exactly the field-map fields plus `Id`, `Name` and the external-id field;
- ids are plausible 18-character ids, with a prefix per object;
- external ids are unique (`DUPLICATE_VALUE` on a conflicting create);
- InsurancePolicy records are seeded from the sample policies on first use.

## Guardrails and controls

- **Idempotency.** Every write is an upsert on an external id (`FSC_EXTERNAL_IDS`). Links are merged as order-preserving unions
  (`applyCrmLinks`), and each link is written onto the claim the moment its record is written. A failure part-way through therefore
  leaves a resumable trail.
- **Describe-driven mapping.** The live adapter drops fields the org does not expose. Each drop becomes a `claim.crm.warnings` entry
  (`droppedFieldsWarning`).
- **The named insured is never re-pointed.** An InsurancePolicy whose named insured is a different Account gets a warning, not an overwrite.
- **SOQL injection safety.** Identifiers are validated against `^[A-Za-z_][A-Za-z0-9_]*$`, and values are escaped literals ([`soql.ts`](../../src/integrations/salesforce/soql.ts)).
- **PII in the audit trail.** The Account's external id (the holder's email) is left out of `crm.account.upserted` (`exposeExternalId: false`).
- **Secrets.** The client secret and access token appear only in request bodies and headers, never in errors.

## Failure modes and how they surface

| Situation | Surfaces as |
|---|---|
| `crm_open` before intake | Step `failed` ("crm_open requires the intake result") |
| `crm_settle` before a decision | Step `failed` ("crm_settle requires the final decision") |
| Field not exposed by the org | Not a failure: a `claim.crm.warnings` entry, plus `droppedFields` on the audit event |
| No policy resolved | Warning "no policy resolved at intake — Claim … is not linked to a policy record"; the Claim is created without `PolicyNumberId` |
| Salesforce API error (`SalesforceApiError`: auth, validation, restricted picklist) | Step `failed` with the parsed Salesforce error; retry with `advance()` upserts onto the records already written |

## Human oversight points

None in the loop. The claim page's FSC panel lists every linked record and its key fields, and the warnings are shown on the claim for
an operator to review before going live ([ADR 0008](../adr/0008-salesforce-fsc-describe-driven-mapping.md)).

## Metrics it influences

The CRM agent score in the assayer's agent scores ("FSC Claim … linked to its account and policy"), and the `CTRL-SOR-*`
evidence. It has no dashboard KPI of its own.

## Audit events

All are category `crm` with ref §4: `crm.account.upserted`, `crm.policy.linked`, `crm.claim.created`, `crm.participant.created`,
`crm.items.created` (batched), `crm.claim.updated`, `crm.coverage.created`, `crm.payment_summary.created`.

## Code map

| File | Role |
|---|---|
| [`src/agents/crm/index.ts`](../../src/agents/crm/index.ts) | `crmOpenStep`, `crmSettleStep` |
| [`src/agents/crm/open.ts`](../../src/agents/crm/open.ts) | `runCrmOpen`, `accountHolder` |
| [`src/agents/crm/settle.ts`](../../src/agents/crm/settle.ts) | `runCrmSettle` |
| [`src/agents/crm/sync.ts`](../../src/agents/crm/sync.ts) | `FscSession`, `applyCrmLinks`, `mergeUnique`, `droppedFieldsWarning`, `claimantAccountId` |
| [`src/integrations/salesforce/field-map.ts`](../../src/integrations/salesforce/field-map.ts) | Field maps, `FSC_EXTERNAL_IDS`, `fscClaimStatus`, `buildFields`, `centsToAmount` |
| [`src/integrations/salesforce/live.ts`](../../src/integrations/salesforce/live.ts) | `SalesforceLiveClient` (OAuth client credentials, describe cache, upserts, SOQL) |
| [`src/integrations/salesforce/mock.ts`](../../src/integrations/salesforce/mock.ts) | `MockFscOrg` |
| [`src/integrations/salesforce/soql.ts`](../../src/integrations/salesforce/soql.ts) | `assertSoqlIdentifier`, `soqlStringLiteral`, `buildFindOneSoql` |

## Tests

[`tests/agents/crm.test.ts`](../../tests/agents/crm.test.ts), [`tests/integrations/salesforce.test.ts`](../../tests/integrations/salesforce.test.ts)
(mock org semantics, live adapter against a stubbed `fetch`, SOQL escaping). End to end: "links the FSC records, including the payment
summary" in [`tests/e2e/scenarios.test.ts`](../../tests/e2e/scenarios.test.ts).
