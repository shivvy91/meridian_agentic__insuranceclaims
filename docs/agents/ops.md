# Agent card — Vercel ops agent

| | |
|---|---|
| **Id** | `ops-agent` (roster name "Vercel Ops Agent", kind `integration`) |
| **Owned steps** | None. It runs beside the claim workflow, not inside it. |
| **Entry points** | `runOpsCheck`, `triggerDeployment`, `listDeployments` ([`src/agents/ops/index.ts`](../../src/agents/ops/index.ts)), and the cron authorization policy ([`cron-auth.ts`](../../src/agents/ops/cron-auth.ts)) |
| **Code** | [`src/agents/ops/`](../../src/agents/ops), [`src/integrations/vercel/`](../../src/integrations/vercel) |
| **Decision record** | [ADR 0012](../adr/0012-nextjs-vercel-cron-json-store.md) |

## Purpose

Keep the platform honest about its own health, and make production deploys depend on that health. It does three things:

- runs a 12-line health check across the ledger, storage, integrations, the LLM, the regulatory backlog, stuck claims, cron and admin
  security, and the latest deployment;
- triggers and monitors Vercel deployments, with production **gated** on a recent check that has no failing line;
- decides whether a request may run the scheduled MDL-902 sweep.

## Inputs

`OpsDeps`: `config` (`AppConfig`), `db`, `ledger`, `integrations` (for `deploy`, the [`DeployClient`](../../src/core/integrations.ts)),
`listClaims`, `now`, and an optional `env` (inspected for **presence only**; values are never reported).

## Outputs

- [`OpsReport`](../../src/core/types.ts): `id` (`ops_NNNNNN`), `at`, `checks[]` {name, status pass | warn | fail, detail},
  `deployment?`, `summary`, `mode`. Stored in `ops_reports`; the newest 50 are kept.
- [`DeploymentRecord`](../../src/core/types.ts): `id`, `url`, `target` preview | production, `state` QUEUED | BUILDING | READY | ERROR |
  CANCELED, `createdAt`, `readyAt?`, `mode`, `ref?`, `inspectorUrl?`.
- `CronAuthResult`, for `/api/cron/sla-sweep`.

## Health checks (`CHECK_NAMES`, [`checks.ts`](../../src/agents/ops/checks.ts))

| Check | Fails when (examples) | Warns when (examples) |
|---|---|---|
| Audit ledger integrity | The chain or persisted head does not verify | — |
| Data directory writable | The probe write fails | `/tmp` on Vercel (ephemeral, per instance) or `:memory:` |
| Stripe Global Payouts / Salesforce FSC / Email (Resend) / Vercel deploy API | A live adapter is configured so that it will fail (for example live Stripe without `STRIPE_API_VERSION`, `STRIPE_FINANCIAL_ACCOUNT_ID` or default recipient ids; a non-https Salesforce URL) | Opted in but still mock, or a recommended setting is missing |
| LLM mode | — | `MERIDIAN_LLM_MODE=llm` without `ANTHROPIC_API_KEY` |
| MDL-902 SLA backlog | — | Open clocks past due (`runningClocks`: a §7A decision clock extended by a timely §7B notice is not past due while the extension holds, since the 45-day status letters govern it; once a status letter is missed the extension has lapsed, the clock counts from its 21-day date again, and the item says so) |
| Stuck claims | — | Claims `in_progress` with no update for ≥ 15 min, or `failed` |
| Vercel environment & `CRON_SECRET` | Production on Vercel with no `CRON_SECRET` (the cron endpoint would reject every call) | A non-production Vercel deployment with no `CRON_SECRET` |
| Admin API token | No `MERIDIAN_ADMIN_TOKEN` on a production deployment or with any live integration (mutating routes fail closed with 503) | No token on a Vercel deployment |
| Latest deployment | — | The probe could not list deployments, or the latest ended `ERROR` / `CANCELED` |

The exact rules and wording are in the check functions. Default offline modes (mock adapters, simulated LLM) count as **pass**.

## LLM usage

None.

## Deterministic fallback

Not applicable. The **mock deploy client** ([`vercel/mock.ts`](../../src/integrations/vercel/mock.ts)) simulates deployments that move
QUEUED → BUILDING → READY on successive `getDeployment` polls, at `<project>-mock-<hash>.vercel.app` URLs. A deploy reason that contains `+fail` (`MOCK_FAILURE_TOKEN`) ends in `ERROR`. `listDeployments` polls up
to 5 in-flight deployments per call, which is what moves the mock forward.

## Guardrails and controls

- **The production gate** (`productionGate`, pure): the latest ops check must exist, be at most 60 minutes old
  (`OPS_CHECK_MAX_AGE_MINS`), and contain no `fail`. Otherwise the deploy is refused with a `ConflictError` (HTTP 409) that names the
  failing checks, and the attempt is audited as `ops.deploy.blocked`.
- **Cron authorization** (`authorizeCronRequest`):
  - with `CRON_SECRET` set, the request must present exactly `Bearer <secret>`, compared in constant time;
  - without it, the request is refused on a production deployment (`VERCEL_ENV` or `MERIDIAN_DEPLOYMENT` = `production`) and allowed
    elsewhere;
  - the secret and the presented token are never echoed.
- **Secrets stay out of reports.** Checks and reports name missing variables and never print values. The Vercel token is used only in
  request headers.
- **Deploy requests are validated** by `DeployRequestSchema`: `target` is `preview` or `production`, and `reason` is 1–500 characters.

## Failure modes and how they surface

| Situation | Surfaces as |
|---|---|
| Production gate closed | HTTP 409 from `POST /api/ops/deploy`, plus an `ops.deploy.blocked` audit event |
| Vercel API error | `VercelApiError` → HTTP 502 `vercel_api_error`, plus `ops.deploy.failed` |
| Vercel not configured for live | `VercelConfigError` → HTTP 500 `vercel_not_configured` |
| A dependency throws during a check | The affected lines report the error: `fail` when the ledger or the claims cannot be read, `warn` when deployments cannot be listed. The report is still produced |

## Human oversight points

- An operator runs the ops check and triggers deploys (admin-guarded routes, the `/integrations` page).
- Production requires a green check from the last hour.
- Ops does not touch claims.

## Metrics it influences

None of the claim KPIs. It reports `ledgerOk` and the SLA backlog that the dashboard also shows.

## Audit events

`ops.check` (counts, failing and warning names, ledger status and head), `ops.deploy.triggered`, `ops.deploy.blocked`, `ops.deploy.failed`.
All are actor `agent:ops-agent`, category `ops`.

## Code map

| File | Role |
|---|---|
| [`src/agents/ops/index.ts`](../../src/agents/ops/index.ts) | `runOpsCheck`, `triggerDeployment`, `listDeployments`, `productionGate`, `latestOpsReport`, `OPS_CHECK_MAX_AGE_MINS` |
| [`src/agents/ops/checks.ts`](../../src/agents/ops/checks.ts) | Every check function, `CHECK_NAMES`, `summarizeChecks` |
| [`src/agents/ops/cron-auth.ts`](../../src/agents/ops/cron-auth.ts) | `authorizeCronRequest`, `bearerToken`, `constantTimeEqual` |
| [`src/agents/ops/deploy-request.ts`](../../src/agents/ops/deploy-request.ts) | `DeployRequestSchema`, `parseDeployRequest` |
| [`src/integrations/vercel/`](../../src/integrations/vercel) | `createDeployClient`; live `POST /v13/deployments`, `GET /v13/deployments/{id}`, `GET /v6/deployments`; mock |
| Routes | [`/api/ops/check`](../../src/app/api/ops/check/route.ts), [`/api/ops/deploy`](../../src/app/api/ops/deploy/route.ts), [`/api/ops/deployments`](../../src/app/api/ops/deployments/route.ts), [`/api/cron/sla-sweep`](../../src/app/api/cron/sla-sweep/route.ts) |

## Tests

[`tests/agents/ops.test.ts`](../../tests/agents/ops.test.ts), [`tests/agents/ops-routes.test.ts`](../../tests/agents/ops-routes.test.ts),
[`tests/agents/ops-cron-auth.test.ts`](../../tests/agents/ops-cron-auth.test.ts), [`tests/integrations/vercel.test.ts`](../../tests/integrations/vercel.test.ts).
