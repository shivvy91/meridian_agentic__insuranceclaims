# ADR 0012 — Next.js on Vercel with Cron, a JSON document store, and a production migration path

- **Status:** Accepted (for the POC; the store is explicitly temporary)
- **Applies to:** Meridian v0.1.0 (proof of concept)
- **Related:** [ADR 0004](0004-hash-chained-audit-ledger.md) · [ADR 0007](0007-mock-by-default-integrations.md) · [docs/DEPLOY_VERCEL.md](../DEPLOY_VERCEL.md)

## Context

The POC needs four things:

- a dashboard and a JSON API from one codebase;
- a daily scheduled job, the MDL-902 §7B status-letter and breach sweep;
- a public webhook endpoint for Stripe;
- a one-click deploy that a reviewer can try.

It also has to run on a laptop with `npm install && npm run demo`, with no database to provision.

## Decision

1. **Next.js App Router (Next 16) on the Node.js runtime.**
   - Every route handler under [`src/app/api`](../../src/app/api) exports `runtime = "nodejs"` and `dynamic = "force-dynamic"`.
     The engine uses `node:crypto` and `node:fs`, and nothing may be cached.
   - Server components call the `MeridianService` facade directly (`getMeridian()`, a process singleton on `globalThis` that survives
     dev hot reloads).
   - Route handlers are thin: they validate input with Zod ([`src/app/api/_lib/schemas.ts`](../../src/app/api/_lib/schemas.ts)), call
     the service, and map typed errors to HTTP status codes (`handleError` in [`src/app/api/_lib/http.ts`](../../src/app/api/_lib/http.ts)).
2. **Vercel Cron for the timeliness sweep.** [`vercel.json`](../../vercel.json) declares `{ "path": "/api/cron/sla-sweep", "schedule": "0 13 * * *" }`.
   - The schedule is daily, which [`docs/DEPLOY_VERCEL.md`](../DEPLOY_VERCEL.md) § 5 notes is within the Hobby-plan cron limit.
   - The route requires `Authorization: Bearer $CRON_SECRET` when `CRON_SECRET` is set (Vercel Cron sends it, as summarized in
     DEPLOY_VERCEL.md § 5). With no secret, it **fails closed in production** (`VERCEL_ENV === "production"`, or `MERIDIAN_DEPLOYMENT=production` for
     self-hosting) and stays open elsewhere ([`src/agents/ops/cron-auth.ts`](../../src/agents/ops/cron-auth.ts)).
   - The route sets `maxDuration = 60`. An admin-guarded `POST /api/sla-sweep { asOf? }` time-travels the same sweep for demos.
3. **A JSON document store behind an async interface.** [`src/core/db.ts`](../../src/core/db.ts) defines `Database` / `Collection<T>`:
   `get`, `list`, `upsert`, `delete`, `clear`, `size`, plus `nextSequence` and `reset`.
   - The POC implementation keeps each collection in memory and writes it through to `<dataDir>/<collection>.json`, by writing a temp
     file and renaming it over the original (an atomic swap).
   - Reads and writes return structured clones, so callers cannot mutate stored state by reference.
   - The 14 collections are `claims`, `audit`, `calibrations`, `amendments`, `charters`, `proving_runs`, `sources`,
     `drafting_runs`, `sf_records`, `stripe_objects`, `outbox`, `deployments`, `ops_reports` and `meta`.
   - `MERIDIAN_DATA_DIR` defaults to `./.data` locally and to `/tmp/meridian` when `VERCEL` is set. `:memory:` disables persistence.
4. **The admin guard fails closed outside local POC mode.** Mutating routes call `requireAdmin` ([`src/app/api/_lib/http.ts`](../../src/app/api/_lib/http.ts)):
   - a same-origin (CSRF) check comes first;
   - the credential is `Authorization: Bearer <MERIDIAN_ADMIN_TOKEN>`, or a signed, expiring `meridian_admin` session cookie;
   - with no token configured, requests are allowed only locally with every integration mocked. A production deployment, or any
     live integration, gets `503 admin_token_not_configured`, whose body names the `reason` (`production` or `live_integrations`)
     ([API.md § Authentication](../API.md#authentication)).
5. **Production deploys are gated by the ops agent.** `triggerDeployment(…, "production", …)` refuses with 409 unless the latest ops check
   is at most 60 minutes old (`OPS_CHECK_MAX_AGE_MINS`) and has no `fail` line. A refused attempt is audited as `ops.deploy.blocked`
   ([`src/agents/ops/index.ts`](../../src/agents/ops/index.ts)).

## Consequences

**Positive**

- No infrastructure is needed to run, test, or demo. CI ([`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)) runs typecheck,
  tests and `next build` offline.
- One codebase serves the UI, the API, the cron job and the webhook. Cron authentication fails closed exactly where it matters.
- The `Database` interface is already async and collection-shaped, so a durable backend can replace the file store without touching any agent.

**Negative: this is why the store is temporary**

- **On Vercel, `/tmp` is per-instance and ephemeral** (as described in DEPLOY_VERCEL.md § 8):
  - data is lost when an instance is recycled;
  - concurrent instances do not share claims;
  - a cron run or a Stripe webhook can land on an instance that has never seen the claim;
  - **each instance has its own audit hash chain** ([ADR 0004](0004-hash-chained-audit-ledger.md)).

  The ops check reports this as a warning on Vercel.
- The per-claim mutex, the ledger append lock and the governance lock are in-process. They serialize correctly in one Node process,
  not across instances.
- Every `list()` reads the whole collection, and several service paths scan all claims (`applyPayoutUpdate`, `detectDuplicate`,
  `slaSweep`, `reviewQueue`). That is fine for demo volumes, but O(n) per request.
- Authentication is one shared admin credential, with no user model or roles ([API.md § Authentication](../API.md#authentication)).

**Production migration path** (consistent with DEPLOY_VERCEL.md § 8 and ARCHITECTURE.md § 8):

| Concern | POC | Production |
|---|---|---|
| Claims, calibrations, amendments, charters, proving runs, sources, drafting runs | JSON files per collection | Postgres: `documents(collection, id, doc jsonb)`, or typed tables; `nextSequence` on a sequence |
| Audit ledger | `audit.json` | Append-only table with a unique `seq`; append inside a transaction that locks the chain head; head hash anchored to WORM storage or a signed checkpoint |
| Locks | In-process `KeyedMutex` / promise locks | Row locks or advisory locks (`SELECT … FOR UPDATE`, `pg_advisory_xact_lock`) |
| Lookups by payout id, policy and loss date | Full scans | Indexes on `payment.outboundPaymentId`, `(policyNumber, lossDate, lossType)`, status |
| Scheduling | Vercel Cron, daily | Same, or a durable job queue if more timers appear (for example §6C reply clocks) |
| Identity | Shared admin token or cookie | SSO with roles: adjuster, SIU, governance lead, auditor; reviewer identity taken from the session, not the request body |

## Alternatives considered

| Option | Why not (for the POC) |
|---|---|
| SQLite | Durable locally, but still per-instance on serverless hosts, and a native dependency. |
| Hosted Postgres from day one | The right production answer, but it would make "clone and run offline" impossible. |
| A separate API service plus a SPA | Two deployables and duplicated types, for no benefit at this size. |
| An external scheduler (GitHub Actions cron, a queue) | Vercel Cron is co-located with the app and needs only a bearer secret. |

## Code references

- [`src/core/db.ts`](../../src/core/db.ts): `getDatabase`, `FileDatabase`, `CollectionName`
- [`src/core/config.ts`](../../src/core/config.ts): `dataDir` resolution
- [`src/core/runtime.ts`](../../src/core/runtime.ts): `getMeridian`, `createMeridian`, `slaSweep`
- [`vercel.json`](../../vercel.json), [`src/app/api/cron/sla-sweep/route.ts`](../../src/app/api/cron/sla-sweep/route.ts), [`src/agents/ops/cron-auth.ts`](../../src/agents/ops/cron-auth.ts)
- [`src/agents/ops/index.ts`](../../src/agents/ops/index.ts): `productionGate`, `triggerDeployment`, `OPS_CHECK_MAX_AGE_MINS`
- [`src/app/api/_lib/http.ts`](../../src/app/api/_lib/http.ts): `requireAdmin`, `crossSiteRejection`, `adminTokenMandatory`, `issueAdminSession`, `verifyAdminSession`
- Tests: [`tests/agents/ops-cron-auth.test.ts`](../../tests/agents/ops-cron-auth.test.ts), [`tests/agents/ops.test.ts`](../../tests/agents/ops.test.ts), [`tests/core/runtime.test.ts`](../../tests/core/runtime.test.ts)
