# ADR 0007 — Mock-by-default integrations with explicit live opt-in

- **Status:** Accepted
- **Applies to:** Meridian v0.1.0 (proof of concept)
- **Related:** [ADR 0003](0003-deterministic-simulation-for-every-llm-task.md) · [ADR 0008](0008-salesforce-fsc-describe-driven-mapping.md) · [ADR 0009](0009-stripe-global-payouts-idempotency-webhooks.md) · [ADR 0012](0012-nextjs-vercel-cron-json-store.md)

## Context

Meridian touches four external systems that act in the real world: Stripe (money), Salesforce Financial Services Cloud (the system
of record), Resend (email to claimants), and Vercel (deployments). A developer who sets one API key in `.env` for one integration
must not end up moving money or emailing a real person through another. The POC also has to run with no credentials at all
([ADR 0003](0003-deterministic-simulation-for-every-llm-task.md)).

## Decision

**Every integration ships a mock adapter and a live adapter behind one interface**, defined in [`src/core/integrations.ts`](../../src/core/integrations.ts):
`PaymentRail`, `CrmClient`, `EmailSender`, `DeployClient`. Factories in [`src/integrations/`](../../src/integrations) pick one per
adapter at startup (`createIntegrations`).

**A live adapter needs both credentials and an explicit opt-in.** `loadConfig()` in [`src/core/config.ts`](../../src/core/config.ts)
computes each `live` flag as:

| Adapter | `live` when | Mock (default) |
|---|---|---|
| Stripe | `"stripe"` ∈ `MERIDIAN_LIVE_INTEGRATIONS` **and** `STRIPE_SECRET_KEY` | In-process Global Payouts v2 sandbox in the `stripe_objects` collection ([`stripe/mock.ts`](../../src/integrations/stripe/mock.ts)) |
| Salesforce | `"salesforce"` ∈ list **and** `SALESFORCE_CLIENT_ID`, `SALESFORCE_CLIENT_SECRET`, `SALESFORCE_INSTANCE_URL` | In-process FSC org in `sf_records`, seeded with the sample `InsurancePolicy` records ([`salesforce/mock.ts`](../../src/integrations/salesforce/mock.ts)) |
| Email | `"email"` ∈ list **and** `RESEND_API_KEY` | Local outbox in `outbox`, shown in the UI ([`email/outbox.ts`](../../src/integrations/email/outbox.ts)) |
| Vercel | `"vercel"` ∈ list **and** `VERCEL_TOKEN` | Simulated deployments, QUEUED → BUILDING → READY on successive polls ([`vercel/mock.ts`](../../src/integrations/vercel/mock.ts)) |

`MERIDIAN_LIVE_INTEGRATIONS` is a comma-separated, case-insensitive list. The LLM follows its own rule: `llm` mode when
`ANTHROPIC_API_KEY` is set or `MERIDIAN_LLM_MODE=llm`, forced off by `MERIDIAN_LLM_MODE=simulated`.

Further rules that come with this decision:

- **The mode is always recorded.** Every adapter has a `mode` (`"mock"` or `"live"`). It is copied onto the records it produces
  (`PaymentRecord.mode`, `CrmLinks.mode`, `CommunicationRecord.mode`, `DeploymentRecord.mode`) and onto the audit events it causes.
- **The mocks behave like the real thing.** The Stripe mock replays an idempotency key, rejects the same key with different parameters
  (`idempotency_error`), and fails any payee whose email contains `+fail` (`MOCK_FAILURE_HOOK`). The Salesforce mock exposes only the
  field-map fields through `describe`, drops the rest, generates ids with plausible per-object prefixes, and enforces unique external ids.
- **Status is reported without values.** `integrationStatus()` and `GET /api/integrations` return each adapter's mode, whether it is
  configured, and the *names* of missing variables, including the missing opt-in (for example `MERIDIAN_LIVE_INTEGRATIONS=stripe`).
  The ops check ([`src/agents/ops/checks.ts`](../../src/agents/ops/checks.ts)) **fails** a live adapter that is configured so that it
  will fail, for example live Stripe without `STRIPE_API_VERSION`, `STRIPE_FINANCIAL_ACCOUNT_ID` or the default recipient ids. That
  failure blocks production deploys ([ADR 0012](0012-nextjs-vercel-cron-json-store.md)).
- **Going live also hardens the API.** With any integration live, the admin guard fails closed. A mutating route with no
  `MERIDIAN_ADMIN_TOKEN` configured returns `503 admin_token_not_configured` (`adminTokenMandatory` in
  [`src/app/api/_lib/http.ts`](../../src/app/api/_lib/http.ts)), and the Stripe webhook rejects unsigned events.
- **Email has a demo safety valve.** With `MERIDIAN_EMAIL_REDIRECT_TO` set, the live Resend adapter sends every letter to that inbox
  and prefixes the subject with the original recipient ([`email/resend.ts`](../../src/integrations/email/resend.ts)).
- **Live adapters never take secrets out with them.** Keys and tokens go only into request headers or bodies. Error classes redact them
  (`redactSecrets` in [`stripe/errors.ts`](../../src/integrations/stripe/errors.ts); the Resend and Salesforce adapters likewise).

## Consequences

**Positive**

- A fresh clone runs end to end with nothing configured. CI sets `MERIDIAN_LIVE_INTEGRATIONS: ""` and `MERIDIAN_LLM_MODE: simulated`
  explicitly ([`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)).
- Turning one system live is a deliberate two-step act, visible in `/integrations` and in every record it touches.
- The live adapters are tested against injected `fetch` functions, so tests never reach the network:
  [`tests/integrations/stripe-live.test.ts`](../../tests/integrations/stripe-live.test.ts), [`salesforce.test.ts`](../../tests/integrations/salesforce.test.ts),
  [`email.test.ts`](../../tests/integrations/email.test.ts), [`vercel.test.ts`](../../tests/integrations/vercel.test.ts).

**Negative**

- **No live adapter has been exercised against a real account in this repo.** Request shapes follow each vendor's documented API as
  summarized in the adapter headers, and are pinned by fetch-stub tests. They are not verified end to end. The Salesforce field names
  are explicitly unverified ([ADR 0008](0008-salesforce-fsc-describe-driven-mapping.md)).
- The mocks persist in the same document store as the claims, so `reset()` wipes them too. That is intended for demos, but it means
  mock state is as ephemeral as the store ([ADR 0012](0012-nextjs-vercel-cron-json-store.md)).
- Mock fidelity is limited to the paths Meridian uses. For example, a mock payout always moves `processing → posted` on its first
  retrieve, and no mock simulates rate limits or partial outages.

## Alternatives considered

| Option | Why not |
|---|---|
| Live whenever credentials are present | One stray key in `.env` would move money or send email. |
| Vendor sandboxes only (no in-process mocks) | Needs accounts and network for every developer and for CI. Stripe's sandbox still needs a pre-onboarded recipient ([ADR 0009](0009-stripe-global-payouts-idempotency-webhooks.md)). |
| HTTP-level mocking (intercepting requests) | Tests the wire format, but gives no stateful system to demo, and no `findOne` or describe behavior. |

## Code references

- [`src/core/config.ts`](../../src/core/config.ts): `loadConfig` (`liveSet`, per-adapter `live` flags)
- [`src/integrations/index.ts`](../../src/integrations/index.ts): `createIntegrations`; per-adapter factories `createPaymentRail`, `createCrmClient`, `createEmailSender`, `createDeployClient`
- [`src/core/runtime.ts`](../../src/core/runtime.ts): `describeIntegrations`, `processEnvironment`
- [`src/agents/ops/checks.ts`](../../src/agents/ops/checks.ts): `integrationChecks`, `llmCheck`
- [`.env.example`](../../.env.example)
