# ADR 0009 — Stripe Global Payouts v2 with idempotency keys and monotonic webhook state transitions

- **Status:** Accepted
- **Applies to:** Meridian v0.1.0 (proof of concept)
- **Related:** [ADR 0006](0006-human-in-the-loop-gate.md) · [ADR 0007](0007-mock-by-default-integrations.md) · [Payment agent card](../agents/payment.md) · [API: Stripe webhook](../API.md#post-apiwebhooksstripe)

## Context

Paying a claim is the one irreversible action in the workflow. There are three ways it can go wrong:

- **Paying twice.** A retry after a crash, a timeout, or a double click.
- **Paying the wrong amount, or paying an undecided or denied claim.**
- **Recording the wrong settlement state.** Payout status arrives asynchronously by webhook. The route assumes, following Stripe's
  webhook guidance as summarized in [`src/app/api/webhooks/stripe/route.ts`](../../src/app/api/webhooks/stripe/route.ts), that events
  can be redelivered and are not guaranteed to arrive in order. Anyone who can reach the endpoint could also forge one.

Meridian disburses through **Stripe Global Payouts**: v2 Money Management OutboundPayments from a financial account to a recipient
account's payout method.

## Decision

1. **One idempotency key per payout attempt version.** The key is `<claimId>:payout:v<n>`, built by `payoutIdempotencyKey` in
   [`src/agents/payment/index.ts`](../../src/agents/payment/index.ts). The first issue is `v1`. It is sent as the `Idempotency-Key`
   header on `POST /v2/money_management/outbound_payments`, and retries of network errors, 429s and 5xx responses reuse the same key
   ([`src/integrations/stripe/live.ts`](../../src/integrations/stripe/live.ts)).
   - The payment step is idempotent as well. If a live payout (`processing` or `posted`) is already on file, it only polls it again.
   - If the payment on file differs in amount from the decision, the step fails and asks for manual reconciliation.
   - `claim.payment` is written *before* the first status poll, so the payout reference survives a crash during the poll.
   - **Re-issue is the only way to a new key.** A payout that ends `failed`, `returned` or `canceled` fails the step. The next
     `advance()` re-issues it as a new attempt (`attempt + 1`, key version `v2`, `v3`, …). The failed attempt is kept in
     `payment.previousAttempts`, and the re-issue is audited as `payment.reissued`. A re-issue is a new OutboundPayment, never a
     replay of the failed one, so Stripe cannot dedupe it against the old key.
2. **Payment eligibility is checked again at the rail.** `paymentEligibility` requires an `approved` decision with a positive
   whole-cent payout that the matched coverage allows. `undecided`, `denied` and `$0` are skipped without touching the rail.
   An invalid or over-limit amount fails the step. A third-party claimant is never paid at the insured's address (`resolvePayee`),
   and the review gate refuses to approve a third-party claim ([ADR 0006](0006-human-in-the-loop-gate.md)), so none reaches payment.
3. **Settlement moves forward only.** `isAllowedPayoutTransition(from, to)` (in [`src/agents/payment/index.ts`](../../src/agents/payment/index.ts), re-exported by `src/core/runtime.ts`) allows the following, both for status polls and for webhooks:

   ```text
   processing → posted | failed | returned | canceled
   posted     → returned
   failed, returned, canceled → (terminal)
   ```

   `applyPayoutUpdate` ignores a redelivered webhook with the same status, and any backwards or sideways move, without writing an
   audit event. It holds the per-claim lock while it applies a change.
   - `posted` sets the claim to `paid`.
   - `failed`, `returned` and `canceled` add a `PAYOUT_<STATUS>` warning finding ("re-issue required") and move a `paid` claim back to
     `approved`.
   - Every applied change is audited as `payment.status_changed` with actor `system:stripe-webhook`.
4. **A payout still in flight keeps the claim open.** Live ACH payouts are normally still `processing` when the payment step polls
   them. The step then **waits** ("settlement pending"): the claim stays `approved` and is not closed or attested while its money is
   in flight. The webhook records settlement and resumes the run. A later `advance()` only re-polls the same payout, never creates a
   second one.
5. **Webhooks are authenticated before they are parsed.** The route reads the raw body (size-limited while it is read) and checks
   `Stripe-Signature` with `verifyStripeSignature` ([`src/integrations/stripe/webhook.ts`](../../src/integrations/stripe/webhook.ts)):
   - HMAC-SHA256 over `"<t>.<raw body>"`;
   - any matching `v1=` entry is accepted (secret rotation), and every entry is compared in constant time;
   - the timestamp must be within ±300 s.

   Without `STRIPE_WEBHOOK_SECRET`, events are accepted **only in open local POC mode**: a mock rail, no admin token configured, and
   not a production deployment. Every other deployment without a secret rejects every event.
   - Non-terminal `processing` events are acknowledged but not applied, because the agent already records `processing` at creation.
   - Unknown event types, and payments that belong to no claim, get a 200 so Stripe stops retrying.
   - A failure while applying a known update returns 500, so Stripe redelivers.
6. **Status vocabulary is mapped defensively.** API responses map unknown statuses to `processing` (meaning "not settled yet").
   Webhook parsing is strict, so an unknown status can never regress a settled payout ([`status.ts`](../../src/integrations/stripe/status.ts)).

## Consequences

**Positive**

- A claim can pay at most once per key version, even across crashes, retries, and concurrent `advance()` calls. Conformance flags a
  second `payment` completion as critical rework, and compliance flags payment before, without, or different from the decision.
- Late or duplicate webhooks cannot turn a posted payout back into processing, or a failed one into posted.
- The flow is fully testable offline:
  - the mock rail implements the idempotency replay and conflict semantics;
  - [`tests/integrations/stripe-webhook-route.test.ts`](../../tests/integrations/stripe-webhook-route.test.ts) covers signed, unsigned,
    tampered, oversized and non-JSON bodies, and when an unsigned event may be accepted;
  - [`tests/core/payout-transitions.test.ts`](../../tests/core/payout-transitions.test.ts) pins the transition table.

**Negative**

- **Recipient onboarding is not implemented.** Live mode uses one pre-onboarded sandbox recipient and payout method
  (`STRIPE_DEFAULT_RECIPIENT_ID`, `STRIPE_DEFAULT_PAYOUT_METHOD_ID`). Without them, `ensureRecipient` throws an explicit "not implemented
  in POC" error. Every live payout therefore goes to the same recipient: acceptable for a sandbox demo, never for production.
- `statementDescriptor` (`MERIDIAN CLM`) is recorded in the claim file but **not sent**. The adapter header notes that v2 support for it,
  and its length limit, are unverified.
- The live adapter is tested against a stubbed `fetch` ([`tests/integrations/stripe-live.test.ts`](../../tests/integrations/stripe-live.test.ts)),
  not against a Stripe account.
- `applyPayoutUpdate` finds the claim by scanning every claim for the `outboundPaymentId`. That is O(claims), and would need an index in production.
- There is no automatic retry loop. A re-issue happens only when the run is advanced again after a failed payout (an operator's
  `POST /api/claims/[id]/advance`). Each re-issue moves money again, so the cause, such as a bad payout method, should be fixed first.
- Settlement depends on webhooks reaching the instance that holds the claim. On ephemeral per-instance storage
  ([ADR 0012](0012-nextjs-vercel-cron-json-store.md)), a webhook can land where the claim does not exist, and the claim then stays open.

## Alternatives considered

| Option | Why not |
|---|---|
| Stripe Connect transfers / v1 Payouts | The build spec ([`docs/BUILD_SPEC.md`](../BUILD_SPEC.md), § 2.4) targets v2 OutboundPayments. Another rail would be a separate adapter behind the same `PaymentRail` interface. It was not evaluated. |
| Polling only (no webhooks) | Live ACH settles asynchronously. Polling every open payout costs more and is slower. The agent polls once at creation, and the webhook handles the rest. |
| Trust the latest webhook | Out-of-order delivery would regress settled payouts. |
| Random idempotency keys per attempt | A retry after a timeout would create a second payout. |

## Code references

- [`src/agents/payment/index.ts`](../../src/agents/payment/index.ts): `payoutIdempotencyKey`, `paymentEligibility`, `resolvePayee`, `isAllowedPayoutTransition`, `paymentStep`
- [`src/integrations/stripe/`](../../src/integrations/stripe): `live.ts` (`createLivePaymentRail`), `mock.ts` (`createMockPaymentRail`, `MOCK_FAILURE_HOOK`), `webhook.ts` (`verifyStripeSignature`, `parseOutboundPaymentEvent`), `status.ts`
- [`src/core/runtime.ts`](../../src/core/runtime.ts): `applyPayoutUpdate` (webhook path)
- [`src/app/api/webhooks/stripe/route.ts`](../../src/app/api/webhooks/stripe/route.ts)
- Tests: [`tests/agents/payment.test.ts`](../../tests/agents/payment.test.ts), [`tests/integrations/stripe-mock.test.ts`](../../tests/integrations/stripe-mock.test.ts), [`stripe-live.test.ts`](../../tests/integrations/stripe-live.test.ts), [`stripe-webhook.test.ts`](../../tests/integrations/stripe-webhook.test.ts), [`stripe-webhook-route.test.ts`](../../tests/integrations/stripe-webhook-route.test.ts), [`tests/core/payout-transitions.test.ts`](../../tests/core/payout-transitions.test.ts)
