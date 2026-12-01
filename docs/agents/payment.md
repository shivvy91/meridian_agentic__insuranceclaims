# Agent card — Stripe payment agent

| | |
|---|---|
| **Id** | `payment-agent` (roster name "Stripe Payment Agent", kind `integration`) |
| **Owned steps** | `payment` (lane *Settlement*, target 10 min) |
| **Charter controls** | `CTRL-PAY-AFTER-DECISION` (segregation of duties: pay only after a recorded acceptance, for exactly the decided amount), `CTRL-PAYOUT-IDEMPOTENT` (a claim disburses at most once per key version) |
| **Code** | [`src/agents/payment/index.ts`](../../src/agents/payment/index.ts), [`src/integrations/stripe/`](../../src/integrations/stripe) |
| **Decision record** | [ADR 0009](../adr/0009-stripe-global-payouts-idempotency-webhooks.md) |

## Purpose

Disburse an approved claim through **Stripe Global Payouts**, using v2 Money Management OutboundPayments. The agent must never pay
twice, never pay a wrong amount, and never pay an undecided or denied claim. It confirms the payment to the claimant, and the Stripe
webhook settles the payout asynchronously.

## Inputs

- `ctx.claim.decision` (`outcome`, `payoutCents`, `decidedAt`, `decidedBy`) and `ctx.claim.verification.coverageMatched`, from
  [`ClaimRecord`](../../src/core/types.ts).
- The payee (`resolvePayee`): the claimant's name and email from intake or the FNOL. For a first-party claimant, gaps are filled from
  the policyholder. A third-party claimant is never paid at the insured's address, and the review gate refuses to approve a
  third-party claim (`THIRD_PARTY_PAYMENT_REFUSAL`; straight-through already blocks one), so none reaches payment. The payment
  agent itself has no third-party check.
- `ctx.integrations.payments`: [`PaymentRail`](../../src/core/integrations.ts) (`ensureRecipient`, `createPayout`, `getPayout`).

## Outputs

- `ctx.claim.payment`: [`PaymentRecord`](../../src/core/types.ts). Fields: `rail: "stripe_global_payouts"`, `mode`, `recipientId`,
  `payoutMethodId`, `outboundPaymentId`, `amountCents`, `currency: "usd"`, `status` (`PayoutStatus`), `idempotencyKey`, `createdAt`,
  `updatedAt`, `failureReason?`, `statementDescriptor`, `attempt?`, and `previousAttempts?` (earlier failed, returned or canceled attempts).
- Claim status `paid` once the payout is `posted`.
- One `payment_confirmation` letter per posted payout, through `sendCommunication`. A payout re-issued after the bank returned the
  earlier one gets a letter titled "Payment re-sent" that names the returned payment (reference and return date).
- On a failed payout, a `PAYOUT_<STATUS>` compliance finding (severity warning).

## How it works

1. **The eligibility gate** (`paymentEligibility`, pure):
   - no decision, a denied claim, or a $0 approval → **skipped**, without touching the rail;
   - a non-integer, negative, or more-than-the-matched-coverage-allows amount → **failed**;
   - otherwise → eligible.
2. **A retry re-polls.** If a live payout (`processing` or `posted`) is already on file, the agent polls it instead of creating
   another. If the amount on file differs from the decision, the step fails and asks for manual reconciliation.
3. **Otherwise it pays.**
   - `ensureRecipient` resolves the payee. In the mock, that is one recipient per payee email. Live, it is the pre-onboarded sandbox recipient.
   - `createPayout` runs with idempotency key `<claimId>:payout:v<n>` (`payoutIdempotencyKey`; the first issue is `v1`) and
     statement descriptor `MERIDIAN CLM`.
   - The record lands on the claim **before** the first poll.
4. **One `getPayout` poll.**
   - `posted` → claim `paid`.
   - `processing` (normal for live ACH) → the step **waits** ("settlement pending"). The claim stays `approved` and open until the
     Stripe webhook settles it and resumes the run.
   - `failed`, `returned` or `canceled` → finding, plus a `failed` step with the provider's reason.
5. **Confirmation.** The payment confirmation letter goes out once per posted payout, never twice for the same payout
   (`paymentConfirmationSent`). A re-issue after a bank return gets its own letter, titled "Payment re-sent", which says the earlier
   payment (reference, return date) was returned and that this payment replaces it, so the claimant has not been paid twice.
6. **Webhooks settle later.** `POST /api/webhooks/stripe` → `applyPayoutUpdate`, with forward-only transitions
   (`isAllowedPayoutTransition`, used by both the status poll and `applyPayoutUpdate` in [`src/core/runtime.ts`](../../src/core/runtime.ts)).
7. **Re-issue.** After a failed, returned or canceled payout, the next `advance()` re-issues it as a new attempt under the next
   idempotency-key version, and audits `payment.reissued`. A re-issue is never a re-poll of the failed payout.

## LLM usage

None.

## Deterministic fallback

Not applicable, since there is no LLM. The **mock rail** ([`stripe/mock.ts`](../../src/integrations/stripe/mock.ts)) is the offline
counterpart:

- objects are `acct_mock_…`, `usba_mock_…` and `obp_mock_…`;
- an OutboundPayment moves `processing → posted` on the first retrieve;
- a repeated idempotency key replays the same payout, and reusing a key with different parameters gives `idempotency_error`;
- a payee email containing `+fail` gets `failed` with reason `payout_method_declined` (`MOCK_FAILURE_HOOK`).

## Guardrails and controls

- A decision gate in code, independent of the review gate ([ADR 0006](../adr/0006-human-in-the-loop-gate.md)).
- An idempotency key per claim and key version, and idempotent step behavior on retry.
- **In live mode:**
  - a pinned `Stripe-Version` is required (`StripeConfigError` otherwise);
  - retries reuse the key;
  - the secret key never appears in errors, logs or audit details (`redactSecrets`).
- Webhook authenticity: HMAC-SHA256 `Stripe-Signature` with a ±300 s tolerance. Unsigned events are accepted only in open local POC mode.
- Monotonic settlement: redelivered or out-of-order webhook events cannot regress a payout.

## Failure modes and how they surface

| Situation | Surfaces as |
|---|---|
| No payee name and email | Step `failed` ("No payee name and email on file …") |
| Ineligible amount | `payment.blocked` audit event (control `CTRL-PAY-AFTER-DECISION`) plus a `failed` step |
| Skipped (denied / $0 / undecided) | Step `skipped`. `payment.blocked` is also audited when there is no decision at all |
| Payout failed / returned / canceled | `PAYOUT_<STATUS>` finding, a `failed` step with the reason; the claim stays open for re-issue |
| Status poll error | `payment.status` with `pollError`. The recorded status stands, and the webhook reconciles later |
| Live config missing | `StripeConfigError` → step `failed`. The ops check **fails** the Stripe line beforehand |
| Webhook after the fact | `payment.status_changed` (actor `system:stripe-webhook`) and, on failure, a finding |

## Human oversight points

Payment only ever follows a decision. A person decided it, or the straight-through policy did within the limit. Re-issuing a failed
payout is a human decision. The claim page shows the Stripe ids and status.

## Metrics it influences

`totalPaidCents` (only `posted` payouts count), the `paid` count in `byStatus`, the payment agent score, the final-grade conformance
(a duplicate `payment` completion is critical rework), and the compliance findings `PAYMENT_*`.

## Audit events

`payment.recipient.ensured`, `payment.created` (amount, key, decision outcome and decider), `payment.status`, `payment.blocked`, `payment.reissued`;
from the webhook path, `payment.status_changed`. Plus `email.sent` for the confirmation.

## Code map

| File | Role |
|---|---|
| [`src/agents/payment/index.ts`](../../src/agents/payment/index.ts) | `paymentStep`, `paymentEligibility`, `payoutIdempotencyKey`, `resolvePayee`, `isAllowedPayoutTransition`, `STATEMENT_DESCRIPTOR` |
| [`src/integrations/stripe/index.ts`](../../src/integrations/stripe/index.ts) | `createPaymentRail` (mock or live) |
| [`src/integrations/stripe/live.ts`](../../src/integrations/stripe/live.ts) | `createLivePaymentRail`: `POST/GET /v2/money_management/outbound_payments` |
| [`src/integrations/stripe/mock.ts`](../../src/integrations/stripe/mock.ts) | `createMockPaymentRail` |
| [`src/integrations/stripe/webhook.ts`](../../src/integrations/stripe/webhook.ts) | `verifyStripeSignature`, `parseOutboundPaymentEvent` |
| [`src/integrations/stripe/status.ts`](../../src/integrations/stripe/status.ts) | `parsePayoutStatus`, `toPayoutStatus`, `isTerminalFailure`, `failureReasonFrom` |
| [`src/app/api/webhooks/stripe/route.ts`](../../src/app/api/webhooks/stripe/route.ts) | The webhook endpoint |

## Tests

[`tests/agents/payment.test.ts`](../../tests/agents/payment.test.ts), [`tests/agents/payment-comms.test.ts`](../../tests/agents/payment-comms.test.ts),
[`tests/integrations/stripe-mock.test.ts`](../../tests/integrations/stripe-mock.test.ts), [`stripe-live.test.ts`](../../tests/integrations/stripe-live.test.ts),
[`stripe-webhook.test.ts`](../../tests/integrations/stripe-webhook.test.ts), [`stripe-webhook-route.test.ts`](../../tests/integrations/stripe-webhook-route.test.ts),
[`tests/core/payout-transitions.test.ts`](../../tests/core/payout-transitions.test.ts).
