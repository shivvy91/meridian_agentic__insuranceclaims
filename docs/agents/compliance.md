# Agent card — Compliance agent

| | |
|---|---|
| **Id** | `compliance-agent` (kind `governance`) |
| **Owned steps** | `compliance_close` (lane *Governance*, last step, target 5 min) |
| **Charter controls** | `CTRL-FILE-RECONSTRUCTABLE` (every completed step has audit evidence on the hash-chained ledger, §4). It also evaluates every other MDL-902 and Process Charter control at close. |
| **Code** | [`src/agents/compliance/`](../../src/agents/compliance) |
| **Decision records** | [ADR 0004](../adr/0004-hash-chained-audit-ledger.md), [ADR 0010](../adr/0010-regulatory-profiles-with-verification-flags.md) |

## Purpose

Close each claim file the way an examiner would read it:

- refresh the MDL-902 clocks;
- evaluate every timeliness, evidence and segregation control into explicit findings, with positive evidence as well as violations;
- verify the audit ledger;
- **attest** the file, recording the ledger head it saw;
- have the assayer issue the final grade.

It also produces the examiner-ready **audit pack**. The roster lists it alongside the timeliness sweep and the ledger. The sweep
itself is implemented in `MeridianService.slaSweep` ([`src/core/runtime.ts`](../../src/core/runtime.ts)), which writes letters through
the communications agent and audits as actor `system:cron`.

## Inputs

- `ctx.claim`: the full [`ClaimRecord`](../../src/core/types.ts).
- The claim's audit events (`ctx.ledger.list({ claimId })`), for the §4 evidence checks.
- `ctx.ledger.verify()`, for chain integrity, including the persisted-head check.
- `ctx.config.routing.autoApproveLimitCents`, for the four-eyes control.

## Outputs

- `ctx.claim.compliance.findings`: [`ComplianceFinding[]`](../../src/core/types.ts) {code, severity info | warning | critical, detail,
  ref, at}. Re-evaluation replaces this agent's own codes (`EVALUATED_CODES`, `LEDGER_VERIFIED` / `LEDGER_BROKEN`) and keeps findings
  raised by other modules, such as `PAYOUT_FAILED` (`mergeFindings`).
- `ctx.claim.compliance.attestation`: {at, by `"compliance-agent"`, `ledgerHeadHash`, `eventCount`, `passed`}. `passed` means the ledger
  verified and there is no critical finding. The recorded head is later cross-checked by `verifyLedger()`, to detect truncation.
- The final [`GradeReport`](../../src/core/types.ts) from `gradeClaim(ctx, "final")`, created only once, even on retry.
- Claim status `closed`. A claim whose payout is still in flight stays open until the webhook settles it
  ([ADR 0009](../adr/0009-stripe-global-payouts-idempotency-webhooks.md)).
- `buildAuditPack(claim, events, verification)`: an `AuditPack` (format `meridian.audit-pack/v1`), served by `GET /api/claims/[id]/audit-pack`.

## Findings it evaluates (`evaluateCompliance`, pure)

| Area | Codes (severity varies by case) | Ref |
|---|---|---|
| Acknowledgment | `ACK_ON_TIME`, `ACK_LATE`, `ACK_MISSING`, `ACK_PENDING`, `ACK_EXCEPTION_PAYMENT`, `ACK_CLOCK_MISSING`, `ACK_CLOCK_INCONSISTENT` | §6A |
| Forms and instructions | `FORMS_PROVIDED`, `FORMS_NOT_EVIDENCED` | §6D |
| Decision timeliness | `DECISION_ON_TIME`, `DECISION_LATE`, `DECISION_NOT_COMMUNICATED`, `DECISION_OVERDUE`, `DECISION_EXTENDED`, `DECISION_PENDING`, `DECISION_BEFORE_PROOF_OF_LOSS`, `DECISION_DELIVERY_PENDING`, `DECISION_CLOCK_MISSING`, `AWAITING_PROOF_OF_LOSS`. A §7B extension holds only while every status letter goes out on time (`extensionLapse`); once one is missed or late, the 21-day date binds again and the clock is `DECISION_OVERDUE` or `DECISION_LATE` | §7A / §7B |
| Denial basis | `DENIAL_CITES_PROVISION`, `DENIAL_WITHOUT_PROVISION`, `DENIAL_LETTER_MISSING_PROVISION`, `DENIAL_BEFORE_DUTY_LAPSED` (warning, `CTRL-DENIAL-PROVISION`, on a denial resting on the policy's duties condition. It stays silent only when the file shows a duty with a period fixed by the policy lapsed: on HO-3/HO-4, more than 60 days after the first delivered written request that named the signed, sworn proof of loss, with no signed one on file. Otherwise it asks a reviewer to confirm: no written request delivered before the denial; that request 60 days or fewer before it; a duty with no fixed period (the Personal Auto Policy's condition, or an HO denial when no request named a proof of loss or a signed one came with the claim), where the detail applies `REASONABLE_TIME_DAYS` (30, a Meridian control setting, not policy text) from the first request and says whether that time had run; and a third-party claimant, whom the insured's duties do not bind) | §7A |
| Status letters | `STATUS_LETTERS_ON_SCHEDULE`, `STATUS_LETTER_LATE`, `STATUS_LETTER_OVERDUE` | §7B |
| File evidence | `FILE_RECONSTRUCTABLE`, `FILE_EVIDENCE_MISSING`, `FILE_TRACE_GAP`, `COMM_EVIDENCE_MISSING` | §4 |
| Payment segregation | `PAYMENT_AFTER_DECISION`, `PAYMENT_WITHOUT_DECISION`, `PAYMENT_ON_DENIAL`, `PAYMENT_BEFORE_DECISION`, `PAYMENT_AMOUNT_MISMATCH`, `PAYMENT_NOT_COMPLETED`, `PAYMENT_MISSING`, `PAYMENT_CONFIRMATION_MISSING` | `CTRL-PAY-AFTER-DECISION` |
| Four-eyes | `FOUR_EYES_HUMAN_APPROVAL`, `FOUR_EYES_VIOLATION`, `STRAIGHT_THROUGH_WITHIN_LIMIT` | `CTRL-FOUR-EYES-HIGH-VALUE` |
| Jurisdiction | `JURISDICTION_UNRESOLVED`, `PROFILE_NEEDS_LEGAL_REVIEW` | §3 |
| Ledger | `LEDGER_VERIFIED`, `LEDGER_BROKEN` | §4 |

`FINDING_CONTROLS` maps each code to the Process Charter control it evidences. The audit pack uses this mapping.

## LLM usage

None directly. `compliance_close` triggers the assayer's `grade.final` call ([assayer card](assayer.md)).

## Deterministic fallback

Not applicable. Every check is deterministic code over the claim file.

## Guardrails and controls

- `evaluateCompliance` is **pure**. It reads clocks "as of" without mutating them, so it can be re-run and tested in isolation.
  The step itself refreshes clock statuses first (`refreshClockStatuses`).
- Attestation is honest about failure: a broken ledger or any critical finding makes `passed: false`, and the assayer's final
  compliance dimension deducts for it.
- The audit pack never carries letter bodies. Instead it carries:
  - SHA-256 fingerprints of `bodyText` and `bodyHtml`, so an examiner can match a produced copy;
  - masked recipients;
  - every timeline event re-hashed against its own `prevHash` (`hashValid`), plus the whole-chain proof.

## Failure modes and how they surface

| Situation | Surfaces as |
|---|---|
| Ledger tampered with | `LEDGER_BROKEN` (critical), attestation `passed: false`, ops check "Audit ledger integrity" **fail**, `GET /api/audit/verify` `ok: false` with `brokenAtSeq` and a reason |
| Control violation | Critical finding, attestation failed, final-grade compliance deduction |
| Unexpected exception | Step `failed`; the retry re-evaluates and does not duplicate the final grade |
| Sweep failure for one claim | Recorded in the `compliance.sla_sweep` event's `failures`; the sweep continues with the other claims |

## Human oversight points

The attestation, findings and audit pack are for people: claims leadership, internal audit, a market-conduct examiner. The
`/claims/[id]` page shows clocks, findings and the attestation. `/audit` shows the chain-verification banner.

## Metrics it influences

`ledgerOk`, `slaMetRate` and `openSlaClocks` (via the clocks), the `closed` count, and the final grade, and therefore `avgGradeScore`.

## Audit events

`compliance.attested` (category `compliance`, ref §4: passed, ledger head and counts, critical and warning codes, newly breached
clocks, final grade). From the sweep: `compliance.sla_sweep` (actor `system:cron`).

## Code map

| File | Role |
|---|---|
| [`index.ts`](../../src/agents/compliance/index.ts) | `complianceCloseStep`, `ledgerFinding`, `mergeFindings` |
| [`evaluate.ts`](../../src/agents/compliance/evaluate.ts) | `evaluateCompliance`, `FINDING_CONTROLS`, `EVALUATED_CODES`, `hasCriticalFinding`, `DUTIES_PROOF_OF_LOSS_DAYS` (60), `REASONABLE_TIME_DAYS` (30) |
| [`audit-pack.ts`](../../src/agents/compliance/audit-pack.ts) | `buildAuditPack`, `AUDIT_PACK_FORMAT`, `AuditPack` types |
| [`src/core/regulatory.ts`](../../src/core/regulatory.ts) | Clock helpers used throughout, including `missedStatusCycles`, `extensionLapse`, `extensionHolds` and `runningClocks`, which the evaluation and every display of a clock share |
| [`src/core/runtime.ts`](../../src/core/runtime.ts) | `slaSweep`, `isStatusLetterDue`, `statusUpdateReason`, `verifyLedger` |

## Tests

[`tests/agents/compliance.test.ts`](../../tests/agents/compliance.test.ts): every control family, purity, attestation pass and fail,
re-run idempotency, the audit pack and a tampered-event chain proof. [`tests/core/ledger.test.ts`](../../tests/core/ledger.test.ts).
Sweep behavior: [`tests/core/runtime.test.ts`](../../tests/core/runtime.test.ts). End to end: [`tests/e2e/scenarios.test.ts`](../../tests/e2e/scenarios.test.ts).
