# ADR 0008 — Describe-driven Salesforce FSC field mapping with external-id upserts

- **Status:** Accepted
- **Applies to:** Meridian v0.1.0 (proof of concept)
- **Related:** [ADR 0007](0007-mock-by-default-integrations.md) · [CRM agent card](../agents/crm.md) · [DATA_MODEL.md § FSC mapping](../DATA_MODEL.md#7-salesforce-fsc-object-mapping)

## Context

Salesforce Financial Services Cloud has an insurance data model (InsurancePolicy, Claim, ClaimParticipant, ClaimItem, ClaimCoverage,
ClaimPaymentSummary). The field API names on those objects depend on the release, the permission-set licences, and each org's
customization. Meridian has **not** been run against a live FSC org. Any hard-coded field list is therefore a best guess. A write
that names a field the org does not expose would fail the whole request, and with it the claim step.

The CRM steps can also be retried after a partial failure ([ADR 0001](0001-code-orchestrated-workflow.md)), so a retry must never
create duplicate records.

## Decision

1. **One declared field map per sObject**, in [`src/integrations/salesforce/field-map.ts`](../../src/integrations/salesforce/field-map.ts):
   `ACCOUNT_FIELDS`, `INSURANCE_POLICY_FIELDS`, `CLAIM_FIELDS`, `CLAIM_PARTICIPANT_FIELDS`, `CLAIM_ITEM_FIELDS`, `CLAIM_COVERAGE_FIELDS`,
   `CLAIM_PAYMENT_SUMMARY_FIELDS` and `CASE_FIELDS`.
   - Each field is a builder (`input → value`). Returning `undefined` omits the field from the write.
   - Each field is tagged `[std]` (standard platform field), `[fsc]` (FSC field, name best-effort) or `[custom]` (a `Meridian_*__c`
     field the org must create).
   - Money is converted from integer cents to decimal amounts at this boundary only (`centsToAmount`).
   - Picklist values (Claim Status, Loss Type, Participant Role, …) are marked **illustrative**.
2. **The org's describe decides what is written.** The live adapter ([`live.ts`](../../src/integrations/salesforce/live.ts)) describes
   each sObject once and caches the `createable` and `updateable` field sets. It then **drops** any mapped field the org does not
   expose, and returns the dropped names in `CrmWriteResult.droppedFields`. The CRM agent turns them into human-readable
   `claim.crm.warnings`, for example "`Account: dropped PersonEmail — not exposed by the org's describe (verify FSC field API names /
   field-level security)`". The write itself succeeds.
3. **Idempotent upserts on an external id.** Every write is an upsert on a configurable external-id field
   (`SALESFORCE_EXTERNAL_ID_FIELD`, default `Meridian_External_Id__c`, which must be created on each object). The values are built in
   `FSC_EXTERNAL_IDS`:
   - Account → holder email (lowercased), or `<claimId>:account` when there is no email
   - InsurancePolicy → policy number (uppercased)
   - Claim → `<claimId>`
   - ClaimParticipant → `<claimId>:participant:claimant`
   - ClaimItem → `<claimId>:item:<n>`
   - ClaimCoverage → `<claimId>:coverage:<code>`
   - ClaimPaymentSummary → `<claimId>:payment-summary`

   For a live upsert, the adapter first looks the record up by external id. If found, it PATCHes the record by Id with *updateable*
   fields only; if not, it inserts through the external-id endpoint with *createable* fields. This avoids sending create-only fields
   (for example master-detail parents) on an update.
4. **SOQL is injection-safe by construction.** REST SOQL has no bind parameters, so [`soql.ts`](../../src/integrations/salesforce/soql.ts)
   allows only identifiers that match `^[A-Za-z_][A-Za-z0-9_]*$`, and turns every value into an escaped single-quoted literal
   (`soqlStringLiteral`).
5. **Authentication** uses the OAuth 2.0 client-credentials flow (`POST {instanceUrl}/services/oauth2/token`). The token is cached;
   a 401 triggers one re-authentication and a retry. The instance URL must be `https`.

## Consequences

**Positive**

- A mismatch between Meridian's guess and the org shows up as a warning on the claim and in the `crm.*` audit events (`droppedFields`),
  not as a failed claim.
- Re-running `crm_open` or `crm_settle` updates the same records. The links in `claim.crm` are merged as order-preserving unions, so
  retries never duplicate or reorder ids.
- In mock mode, `describe` exposes exactly the field-map fields plus `Id`, `Name` and the external-id field, so the path behaves the
  same offline. In one `npm run demo` run, the mock org held 5 Account, 5 InsurancePolicy, 5 Claim, 5 ClaimParticipant, 16 ClaimItem,
  4 ClaimCoverage and 2 ClaimPaymentSummary records, with no dropped-field warnings.

**Negative**

- **The field names are unverified against a live org.** A dropped field means the system of record is *missing data* (for example the
  denial provision in `Meridian_Denial_Provision__c`), not just a warning. Before going live, check the warnings on a test claim.
- Using the holder email as the Account external id merges Accounts by email. That is reasonable for personal lines, wrong for shared
  household emails. The Account audit event deliberately leaves out the external id (`exposeExternalId: false`) because it is personal data.
- A restricted picklist rejects values it does not define. That is an error, not a dropped field, and the write fails.
- `CASE_FIELDS` and `CrmLinks.caseId` exist, but **the CRM agent does not create Case records** in this version.
- An existing InsurancePolicy whose named insured is a different Account is never re-pointed. The agent records a warning for a person to review.

## Alternatives considered

| Option | Why not |
|---|---|
| Hard-coded field list, fail on mismatch | One wrong name halts every claim in a new org. |
| Ship managed-package metadata that defines every field | The right production step, but out of POC scope, and it still cannot fix FSC standard-field differences between releases. |
| Insert-only writes, keeping returned Ids | A crash between the write and persisting the Id would create duplicates on retry. |
| A middleware or iPaaS mapping layer | Moves the guesswork elsewhere, and adds a dependency that cannot run offline. |

## Code references

- [`src/integrations/salesforce/field-map.ts`](../../src/integrations/salesforce/field-map.ts): field maps, `FSC_EXTERNAL_IDS`, `fscClaimStatus`, `buildFields`, `FSC_FIELD_NAMES`
- [`src/integrations/salesforce/live.ts`](../../src/integrations/salesforce/live.ts): `SalesforceLiveClient` (OAuth, describe cache, upsert strategy)
- [`src/integrations/salesforce/mock.ts`](../../src/integrations/salesforce/mock.ts): `MockFscOrg`
- [`src/integrations/salesforce/soql.ts`](../../src/integrations/salesforce/soql.ts): `assertSoqlIdentifier`, `soqlStringLiteral`, `buildFindOneSoql`
- [`src/agents/crm/`](../../src/agents/crm): `runCrmOpen`, `runCrmSettle`, `FscSession`, `droppedFieldsWarning`, `applyCrmLinks`
- Tests: [`tests/integrations/salesforce.test.ts`](../../tests/integrations/salesforce.test.ts), [`tests/agents/crm.test.ts`](../../tests/agents/crm.test.ts)
