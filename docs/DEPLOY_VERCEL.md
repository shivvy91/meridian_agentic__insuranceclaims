# Deploying Meridian to Vercel

This guide takes Meridian from a GitHub repository to a running Vercel deployment with the daily compliance cron, an admin-protected API, a Stripe webhook endpoint, and the Ops agent's health checks and gated deployments.

Meridian is a proof of concept. The insurer, policies, and claimants are fictitious, and nothing here is legal advice. With no environment variables set, every deployment runs **fully offline**: the AI agents use their deterministic simulations and every external system (Stripe, Salesforce, Resend, Vercel) is an in-process mock.

---

## Contents

1. [What runs on Vercel](#1-what-runs-on-vercel)
2. [Before you start](#2-before-you-start)
3. [Import the repository](#3-import-the-repository)
4. [Environment variables](#4-environment-variables)
5. [Cron: the daily MDL-902 sweep and `CRON_SECRET`](#5-cron-the-daily-mdl-902-sweep-and-cron_secret)
6. [Admin token](#6-admin-token)
7. [Stripe webhook endpoint](#7-stripe-webhook-endpoint)
8. [Data persistence: `/tmp` is ephemeral](#8-data-persistence-tmp-is-ephemeral)
9. [Preview vs production](#9-preview-vs-production)
10. [The Ops agent: health checks and gated deploys](#10-the-ops-agent-health-checks-and-gated-deploys)
11. [Continuous integration](#11-continuous-integration)
12. [Post-deploy checklist](#12-post-deploy-checklist)
13. [Troubleshooting](#13-troubleshooting)

---

## 1. What runs on Vercel

| Piece | Where | Notes |
|---|---|---|
| Dashboard and JSON API | Next.js App Router, Vercel Functions (Node.js runtime) | Every API route is `runtime = "nodejs"` and `dynamic = "force-dynamic"`. |
| Daily compliance sweep | Vercel Cron → `GET /api/cron/sla-sweep` | Declared in [`vercel.json`](../vercel.json): `0 13 * * *`. |
| Stripe payout webhooks | `POST /api/webhooks/stripe` | Verifies `Stripe-Signature` over the raw body. |
| Ops agent | `GET/POST /api/ops/check`, `POST /api/ops/deploy`, `GET /api/ops/deployments` | Health checks, gated deploys, deployment status. |
| Data store | JSON files under `MERIDIAN_DATA_DIR` (default `/tmp/meridian` on Vercel) | **Ephemeral on Vercel.** Read [section 8](#8-data-persistence-tmp-is-ephemeral). |

## 2. Before you start

- A GitHub repository containing this project, and a Vercel account. The Hobby plan is enough: the cron runs once a day, which Hobby allows.
- Node.js 22.12 or later if you run it locally (`package.json` → `"engines": { "node": ">=22.12" }`).
- Optional credentials, only for the systems you want to make live: Anthropic, Stripe (sandbox), Salesforce Financial Services Cloud, Resend, a Vercel access token.

Check the project locally before the first deploy. These are the same steps CI runs:

```bash
npm ci
npm run typecheck
npm test
npm run build
```

## 3. Import the repository

1. In the Vercel dashboard, choose **Add New… → Project**, then **Import** your GitHub repository. The first time, grant the Vercel GitHub App access to the repository.
2. Leave the detected settings alone:
   - **Framework Preset:** Next.js. It is auto-detected, and `vercel.json` also pins `"framework": "nextjs"`.
   - **Root Directory:** the repository root, where `package.json` and `vercel.json` live.
   - **Build / Install / Output:** use the defaults. Vercel runs `npm install` (or `npm ci`, because `package-lock.json` is present) and `next build`.
3. **Node.js version:** go to Project → Settings → Build and Deployment → Node.js Version and choose **22.x**. Vercel also reads `engines.node` from `package.json`.
4. **Add environment variables before the first deploy** ([section 4](#4-environment-variables)). For a public deployment, set at least `CRON_SECRET` and `MERIDIAN_ADMIN_TOKEN` for Production.
5. Click **Deploy**. When the build finishes, open the deployment URL and click **Load demo claims** on the Command Center.

If you prefer the CLI:

```bash
npm i -g vercel
vercel link                                   # connect this directory to the Vercel project
vercel env add CRON_SECRET production         # paste a random value (see §5)
vercel env add MERIDIAN_ADMIN_TOKEN production
vercel deploy                                 # preview deployment
vercel deploy --prod                          # production deployment
```

> Environment variable changes only apply to **new** deployments. After you add or change a variable, redeploy (Deployments → ⋯ → Redeploy).

## 4. Environment variables

Every variable is optional, so an empty project deploys and runs offline. A live adapter is used only when **both** its credentials are present **and** its name appears in `MERIDIAN_LIVE_INTEGRATIONS`. Credentials alone never switch anything live.

Mark secrets as **Sensitive** when you add them in Vercel, so their values cannot be read back from the dashboard.

### Platform and security

| Variable | Scope | Required? | Purpose |
|---|---|---|---|
| `CRON_SECRET` | Production, Preview | **Yes in Production** | Vercel Cron sends `Authorization: Bearer $CRON_SECRET` to `/api/cron/sla-sweep`. Without it, the endpoint **refuses every request in production** (fails closed). Generate it with `openssl rand -hex 32`. |
| `MERIDIAN_ADMIN_TOKEN` | Production, Preview | **Required in production** | Mutating API routes require `Authorization: Bearer <token>` or a signed admin session cookie. Unset: routes fail closed (503) in production or with live integrations; open only for local, all-mock POC use. See [section 6](#6-admin-token). |
| `MERIDIAN_LIVE_INTEGRATIONS` | Per environment | No | A comma-separated opt-in list: `stripe,salesforce,email,vercel`. Leave it unset for Preview, so previews never touch real systems. |
| `MERIDIAN_DATA_DIR` | All | No | Data directory. Defaults to `/tmp/meridian` on Vercel and `./.data` locally. |
| `MERIDIAN_PUBLIC_BASE_URL` | Production | Recommended | Base URL used in links. Defaults to `https://$VERCEL_URL`, which is the *deployment-specific* URL. Set it to your production domain. |

Vercel sets `VERCEL`, `VERCEL_ENV` (`production`, `preview` or `development`) and `VERCEL_URL` automatically. Do not set them yourself.

### AI agents (Claude)

| Variable | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | Turns on `llm` mode: the AI agents reason with Claude. Without a key they run their deterministic rules engines, which produce the same output schemas. |
| `ANTHROPIC_MODEL` | Optional explicit model id. Blank means the newest Opus-family model is auto-selected through the Models API. |
| `ANTHROPIC_SERVER_FALLBACK` | `true` by default. Set it to `false` to disable the server-side refusal fallback. |
| `MERIDIAN_LLM_MODE` | Forces a mode: `llm` or `simulated`. |

### Routing policy (Assayer)

| Variable | Default | Purpose |
|---|---|---|
| `MERIDIAN_ROUTING_MODE` | `risk_based` | `always_human` sends every claim to review. |
| `MERIDIAN_AUTO_APPROVE_LIMIT_CENTS` | `500000` | Ceiling for straight-through processing ($5,000). |
| `MERIDIAN_MIN_GRADE_SCORE` | `85` | Minimum pre-decision grade for straight-through processing. |
| `MERIDIAN_MAX_FRAUD_SCORE` | `0.25` | Maximum fraud score for straight-through processing. |

### Stripe Global Payouts (v2 Money Management)

| Variable | Purpose |
|---|---|
| `STRIPE_SECRET_KEY` | Use a sandbox key (`sk_test_…`). It is only used when `stripe` is in `MERIDIAN_LIVE_INTEGRATIONS`. |
| `STRIPE_API_VERSION` | **Required in live mode.** An API version that includes v2 Outbound Payments for your account. |
| `STRIPE_FINANCIAL_ACCOUNT_ID` | The financial account payouts are sent from. |
| `STRIPE_DEFAULT_RECIPIENT_ID` / `STRIPE_DEFAULT_PAYOUT_METHOD_ID` | A pre-onboarded recipient (a v2 Account with a recipient configuration) and its payout method. Recipient onboarding is not part of the POC. |
| `STRIPE_WEBHOOK_SECRET` | The `whsec_…` signing secret of the webhook destination ([section 7](#7-stripe-webhook-endpoint)). |

### Salesforce Financial Services Cloud

| Variable | Purpose |
|---|---|
| `SALESFORCE_INSTANCE_URL` | `https://<your-domain>.my.salesforce.com` |
| `SALESFORCE_CLIENT_ID` / `SALESFORCE_CLIENT_SECRET` | An External Client App with the client-credentials flow enabled. |
| `SALESFORCE_API_VERSION` | Default `v62.0`. |
| `SALESFORCE_EXTERNAL_ID_FIELD` | Default `Meridian_External_Id__c`. Create it as an External ID field on the objects you sync. |

### Email (Resend)

| Variable | Purpose |
|---|---|
| `RESEND_API_KEY` | Sends live letters through Resend. |
| `MERIDIAN_FROM_EMAIL` | Must be on a domain you have verified in Resend. The default `.example` domain will be rejected. |
| `MERIDIAN_EMAIL_REDIRECT_TO` | **Recommended for demos:** every live email is redirected to this inbox. |

### Vercel Ops agent (live deploy triggers)

| Variable | Purpose |
|---|---|
| `VERCEL_TOKEN` | Create it under Account Settings → Tokens, scoped to the team that owns the project. It is only used when `vercel` is in `MERIDIAN_LIVE_INTEGRATIONS`. |
| `VERCEL_PROJECT_ID` | Project → Settings → General → Project ID (`prj_…`). |
| `VERCEL_PROJECT_NAME` | Default `meridian-claims`. |
| `VERCEL_TEAM_ID` | Team Settings → General → Team ID (`team_…`). Required when the project belongs to a team. |
| `VERCEL_GIT_REPO` | `owner/repo`, the GitHub repository connected to the project. |
| `VERCEL_GIT_REF` | The branch or tag to deploy. Default `main`. |

### Insurer profile (used in letters)

`MERIDIAN_INSURER_NAME`, `MERIDIAN_NAIC_CODE`, `MERIDIAN_CLAIMS_EMAIL`, `MERIDIAN_CLAIMS_PHONE`, `MERIDIAN_MAILING_ADDRESS`, `MERIDIAN_WEBSITE` and `MERIDIAN_CLAIMS_HOURS` all have fictitious defaults (see `.env.example`).

## 5. Cron: the daily MDL-902 sweep and `CRON_SECRET`

`vercel.json` declares one cron job:

```json
{ "crons": [{ "path": "/api/cron/sla-sweep", "schedule": "0 13 * * *" }] }
```

- **When it runs:** daily at 13:00 UTC, which is 8 am US Central during daylight time. On the Hobby plan, cron jobs may run at most once a day, and Vercel can invoke them at any point within the scheduled hour. Paid plans allow more frequent schedules.
- **Where it runs:** **production deployments only.** Preview deployments never receive cron invocations.
- **How Vercel calls it:** an HTTP `GET` to `/api/cron/sla-sweep` on the production deployment. When the project defines `CRON_SECRET`, Vercel adds `Authorization: Bearer <CRON_SECRET>`.
- **What it does:** for every open claim without a communicated decision, it refreshes the MDL-902 clocks, sends the §7B status letter when the 45-day cycle is due within 3 days (or is overdue), collects outstanding breaches, and appends a `compliance.sla_sweep` event to the audit ledger. The response is JSON: `{ ok, message, result: { asOf, examined, statusLettersSent, breaches } }`.

### How the endpoint authenticates

The policy lives in `src/agents/ops/cron-auth.ts`:

| `CRON_SECRET` | `VERCEL_ENV` | Request | Result |
|---|---|---|---|
| set | any | `Authorization: Bearer <exact secret>` | 200: sweep runs |
| set | any | header missing or malformed | 401 `missing_authorization` |
| set | any | wrong token | 401 `invalid_authorization` |
| not set | `production` | anything | 401 `cron_secret_not_configured` (fails closed) |
| not set | `preview`, `development` or unset | anything | 200: open, for local runs and previews |

The token is compared in constant time (both sides are SHA-256 hashed, then compared with `timingSafeEqual`), and neither the secret nor the presented token is ever echoed in a response.

### Set it up

1. Generate a value with `openssl rand -hex 32`.
2. Add it as `CRON_SECRET` for **Production** and **Preview**. Previews never run the cron, but the endpoint is still reachable, and without a secret it is open there.
3. Redeploy production.
4. Confirm the job under Project → Settings → **Cron Jobs**. You can also trigger a run from there and open its logs.

Trigger it manually:

```bash
curl -s -H "Authorization: Bearer $CRON_SECRET" https://<your-domain>/api/cron/sla-sweep
```

To time-travel the sweep for a demo, use the dashboard's **Run SLA sweep** on `/integrations`. It calls `POST /api/sla-sweep` with an optional `{ "asOf": "YYYY-MM-DD" }` and is admin-guarded. The cron endpoint always sweeps as of "now".

The cron route sets `maxDuration = 60` seconds, which is within the Hobby limit.

## 6. Admin token

Without `MERIDIAN_ADMIN_TOKEN`, anyone who can reach the deployment can reset data, record reviews, run sweeps and trigger deployments. That is fine on your laptop and not fine on a public URL.

1. Generate a token with `openssl rand -base64 32` and add it as `MERIDIAN_ADMIN_TOKEN`. Use different values for Production and Preview.
2. **API clients** send `Authorization: Bearer <token>`:

   ```bash
   curl -s -X POST -H "Authorization: Bearer $MERIDIAN_ADMIN_TOKEN" https://<your-domain>/api/demo/seed
   curl -s -X POST -H "Authorization: Bearer $MERIDIAN_ADMIN_TOKEN" https://<your-domain>/api/ops/check
   curl -s -X POST -H "Authorization: Bearer $MERIDIAN_ADMIN_TOKEN" -H "Content-Type: application/json" \
        -d '{"target":"preview","reason":"demo build"}' https://<your-domain>/api/ops/deploy
   ```

3. **The dashboard** buttons call the API same-origin and authenticate with a session cookie. Open **Integrations & Ops → Admin session**, paste the token once, and the server (`POST /api/admin/session`) issues a signed, expiring (8 h), `HttpOnly; SameSite=Strict; Secure` `meridian_admin` cookie. The cookie holds an HMAC of its expiry keyed by the token, never the token itself; rotating `MERIDIAN_ADMIN_TOKEN` invalidates every session.

**Fail-closed defaults.** Without `MERIDIAN_ADMIN_TOKEN`, mutating routes return **503** on a production deployment (`VERCEL_ENV=production`, or `MERIDIAN_DEPLOYMENT=production` when self-hosting) and whenever any integration is live. The open POC mode only exists locally with everything mocked. Mutating routes also reject cross-site browser requests (`Sec-Fetch-Site` / `Origin` checks) and non-JSON bodies, so a hostile page cannot drive them by form post.

Read-only routes (for example `GET /api/claims` and `GET /api/ops/check`) stay open. Put the whole deployment behind Vercel Deployment Protection if the data must not be visible at all.

## 7. Stripe webhook endpoint

Payout status changes (posted, failed, returned, canceled) reach Meridian through Stripe webhooks.

- **Endpoint URL:** `https://<your-production-domain>/api/webhooks/stripe`
- **Events:** the v2 OutboundPayment events. These are thin events: `v2.money_management.outbound_payment.posted`, `.failed`, `.returned`, `.canceled` and `.updated` (whichever of these your account offers).

Steps:

1. In the Stripe Dashboard (sandbox), open **Developers → Webhooks / Event destinations → Add destination**.
2. Choose events from your account and the thin (v2) payload style, and select the OutboundPayment events above.
3. Enter the endpoint URL above, then save.
4. Copy the destination's signing secret (`whsec_…`) into `STRIPE_WEBHOOK_SECRET` in Vercel, then redeploy.

How the route behaves:

- It verifies `Stripe-Signature` (HMAC-SHA256 over the raw body, 5-minute tolerance) before parsing. A bad signature returns 400.
- With **no** `STRIPE_WEBHOOK_SECRET`, events are accepted only while the Stripe rail is in mock mode. A live rail without a secret rejects everything, because unauthenticated payout updates would let anyone mark a claim paid.
- Unknown event types, and payments that belong to no claim, get a 200 acknowledgement so Stripe stops retrying.

> Point Stripe at your **production domain**, not a preview URL. Preview deployments sit behind Vercel Deployment Protection by default, so Stripe would get a 401. If you must test against a preview, use Vercel's *Protection Bypass for Automation* secret: Vercel accepts it as the `x-vercel-protection-bypass` header or query parameter. Remember that each preview also has its own empty data store ([section 8](#8-data-persistence-tmp-is-ephemeral)).

Live payouts also need `STRIPE_SECRET_KEY`, `STRIPE_API_VERSION`, `STRIPE_FINANCIAL_ACCOUNT_ID`, `STRIPE_DEFAULT_RECIPIENT_ID`, `STRIPE_DEFAULT_PAYOUT_METHOD_ID`, and `stripe` in `MERIDIAN_LIVE_INTEGRATIONS`. The ops check **fails** the Stripe line if any of the required ones is missing. For local testing, the Stripe CLI's `stripe listen` can forward events to `localhost:3000/api/webhooks/stripe`; see `stripe listen --help` for its thin-event forwarding options.

## 8. Data persistence: `/tmp` is ephemeral

The POC store (`src/core/db.ts`) keeps collections as JSON files under `MERIDIAN_DATA_DIR`, which on Vercel defaults to `/tmp/meridian`. Vercel Functions can write to `/tmp`, but that storage is **per instance**:

- it is wiped when an instance is recycled (after it sits idle, on redeploys, during scale-down);
- it is **not shared** between concurrent instances or regions, so two requests can see different claims;
- the daily cron may land on a fresh instance and report `examined: 0`;
- a Stripe webhook may reach an instance that has never seen the claim. The update is acknowledged and lost;
- each instance keeps its own audit hash chain. Each chain verifies on its own, but there is no single system-wide ledger.

That is fine for demos ("Load demo claims", click through, show the audit trail). It is **not** fine for anything that must be retained. The ops check reports it as a warning (`Data directory writable … per-instance ephemeral storage on Vercel`).

### Recommended production swap

The `Database` interface in `src/core/db.ts` is async on purpose. Implement it on a durable store and select that store in `getDatabase()`, for example when a `DATABASE_URL` is present:

- **Postgres** (for example Neon or Supabase through the Vercel Marketplace): store documents in a table like `documents(collection text, id text, doc jsonb, primary key (collection, id))`. Implement `nextSequence` with a sequences table (`UPDATE … SET value = value + 1 RETURNING value`) or native `SEQUENCE`s, and implement `reset()` as `TRUNCATE`.
- **Redis** (for example Upstash through the Vercel Marketplace): use one hash per collection (`HSET meridian:claims <id> <json>`) and `INCR meridian:seq:<name>` for sequences.
- **Keep the ledger single-writer.** The hash chain needs a strict `seq`/`prevHash` order. Append inside a transaction that locks the chain head (a `SELECT … FOR UPDATE` on a head row, or a Postgres advisory lock), or put a unique constraint on `seq` and retry on conflict.
- The mock systems (`sf_records`, `stripe_objects`, `outbox`, `deployments`) live in the same store, so they become durable too. Alternatively, switch those integrations live.

## 9. Preview vs production

| | Preview | Production |
|---|---|---|
| Created by | Pushes to non-production branches and pull requests | Pushes or merges to the production branch (`main`), `vercel deploy --prod`, or a production deploy from the Ops agent |
| `VERCEL_ENV` | `preview` | `production` |
| URL | Unique per deployment, behind Deployment Protection by default | Your production domain |
| Cron | Never runs | Daily at 13:00 UTC |
| Cron endpoint with no `CRON_SECRET` | Open | Refused (401) |
| Data | Its own empty `/tmp` store | Its own `/tmp` store (see §8) |
| Suggested env | No `MERIDIAN_LIVE_INTEGRATIONS` (everything mocked), its own admin token, a `CRON_SECRET` | `CRON_SECRET`, `MERIDIAN_ADMIN_TOKEN`, `MERIDIAN_PUBLIC_BASE_URL`, and the live integrations you have chosen to enable |

Scope variables per environment in Project → Settings → Environment Variables. A variable added only to Production does not exist in previews.

## 10. The Ops agent: health checks and gated deploys

The `/integrations` page shows the integrations, the deployments, and the **Run ops check** and **Deploy preview** actions. The API underneath:

| Route | Auth | Does |
|---|---|---|
| `GET /api/ops/check` | open | Returns the latest stored report (it runs a first one if none exists). `?fresh=1` runs a new check and needs the admin token. |
| `POST /api/ops/check` | admin | Runs a new check. The report is stored and audited as `ops.check`. |
| `POST /api/ops/deploy` | admin | Body `{ "target": "preview" \| "production", "reason": "…" }` (reason 1–500 characters). Returns 202 with `{ deployment, message }`. |
| `GET /api/ops/deployments` | open | Recent deployments, newest first. In-flight ones are polled once per request. |

### What the ops check looks at

| Check | `fail` when… | `warn` when… |
|---|---|---|
| Audit ledger integrity | the hash chain does not verify (tampering or corruption) | n/a |
| Data directory writable | a probe file cannot be written | running on Vercel (the store is ephemeral) |
| Stripe / Salesforce / Email / Vercel deploy API | a live adapter is missing settings it needs (for example `STRIPE_API_VERSION`, or a non-https Salesforce URL) | an integration is opted in without credentials, config and adapter disagree, live email is not redirected or uses an `.example` sender, `STRIPE_WEBHOOK_SECRET` is missing, or `VERCEL_GIT_REPO` is missing |
| LLM mode | n/a | `MERIDIAN_LLM_MODE=llm` without `ANTHROPIC_API_KEY` |
| MDL-902 SLA backlog | (claims cannot be loaded) | any open claim has a clock past due *as of now*, listed with the claim id, clock and regulatory reference |
| Stuck claims | (claims cannot be loaded) | any claim is `failed`, or `in_progress` with no update for 15 minutes or more |
| Vercel environment & CRON_SECRET | a production deployment has no `CRON_SECRET` | a preview deployment has no `CRON_SECRET` |
| Admin API token | n/a | running on Vercel without `MERIDIAN_ADMIN_TOKEN` |
| Latest deployment | n/a | the latest deployment ended `ERROR` or `CANCELED`, or deployments cannot be queried |

The defaults (mock adapters, simulated LLM) count as **pass**: they mean "operating as configured".

### The production gate

`target: "production"` is accepted only when the **latest** ops check is **at most 60 minutes old** and has **no `fail`**. Warnings do not block. Otherwise the API answers **409** with the reason and the failing checks, and records an `ops.deploy.blocked` audit event. Successful triggers are audited as `ops.deploy.triggered`, with the id of the report that gated them. Errors from Vercel are audited as `ops.deploy.failed` and returned as **502** with Vercel's message; the token never appears in it. Preview deploys are never gated.

### Mock vs live deploys

- **Mock (the default):** deployments are simulated and stored in the `deployments` collection. Their URLs are plainly marked, for example `https://meridian-claims-mock-1a2b3c4d5.vercel.app`, and have no inspector link. Each refresh of the deployments list moves an in-flight deployment one step through `QUEUED → BUILDING → READY`. A reason containing `+fail` simulates a failed build (`ERROR`).
- **Live:** set `VERCEL_TOKEN`, `VERCEL_PROJECT_ID`, `VERCEL_TEAM_ID` (for team projects), `VERCEL_GIT_REPO=owner/repo`, `VERCEL_GIT_REF`, and add `vercel` to `MERIDIAN_LIVE_INTEGRATIONS`. The agent calls:
  - `POST https://api.vercel.com/v13/deployments?teamId=…` with `{ name, project, gitSource: { type: "github", org, repo, ref } }`. It adds `target: "production"` for production; an omitted target is Vercel's preview default.
  - `GET /v13/deployments/{id}` and `GET /v6/deployments?projectId=…&limit=…` for status. Vercel's `readyState` values map to `QUEUED`, `BUILDING`, `READY`, `ERROR` or `CANCELED`, with `INITIALIZING` treated as `QUEUED`.

  The repository must be the one connected to the Vercel project, and the Vercel GitHub App must have access to it.

## 11. Continuous integration

`.github/workflows/ci.yml` runs on pushes to `main` and on every pull request: Node 22 → `npm ci` → `npm run typecheck` → `npm test` → `npm run build`. It runs fully offline (simulated LLM, mocked integrations) and needs no secrets. Vercel builds every push through its own Git integration, independently of CI. Protect `main` with a branch rule that requires the CI check, so only green commits reach production.

## 12. Post-deploy checklist

1. `curl -i https://<your-domain>/api/cron/sla-sweep` returns **401**, which proves the secret is enforced. With `-H "Authorization: Bearer $CRON_SECRET"` it returns **200**.
2. Project → Settings → **Cron Jobs** lists `/api/cron/sla-sweep` with `0 13 * * *`.
3. Set the admin cookie (§6), then on `/integrations` click **Run ops check**. Expect no failures. On Vercel, expect the *Data directory writable* warning (§8).
4. On the Command Center, click **Load demo claims**. The claims appear, one is closed and paid straight-through, and the rest wait in `/review`.
5. `/audit` shows the chain verification banner as **intact**.
6. If Stripe is live: send a test event from the Stripe destination and check `/audit` for `payment.status_changed`.

## 13. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Cron returns 401 `cron_secret_not_configured` | `CRON_SECRET` is missing in Production | Add it for Production and redeploy. |
| Manual cron call returns 401 `invalid_authorization` | Wrong or stale secret | Send exactly `Authorization: Bearer <CRON_SECRET>`. Re-copy the value without surrounding whitespace, and redeploy after changing it. |
| The cron never runs | It is not a production deployment, `vercel.json` is not at the project root, or (on Hobby) it ran later within the hour | Check Settings → Cron Jobs and the production deployment's logs. |
| Cron response says `examined: 0` | The invocation hit a fresh instance with an empty `/tmp` store | Expected with the POC store. Use a durable store (§8). |
| Claims disappear, or differ between page loads | `/tmp` is per instance | §8. |
| Stripe webhook 400 "bad signature" | Wrong `whsec_` (each destination has its own; sandbox and live differ) or a body altered in transit | Copy the destination's signing secret into `STRIPE_WEBHOOK_SECRET` and redeploy. |
| Stripe webhook 401 | The endpoint is a protected preview URL | Use the production domain, or the protection-bypass secret (§7). |
| A live integration stays in mock mode | Credentials without the opt-in (or the reverse) | Add the name to `MERIDIAN_LIVE_INTEGRATIONS`. `/integrations` lists the missing variables. Redeploy. |
| `POST /api/ops/deploy` (production) returns 409 | No ops check, a check older than 60 minutes, or a failing check | Run `POST /api/ops/check`, fix the failing lines, and retry. |
| Deploy returns 502 `vercel_api_error` (401/403) | Invalid token, or a token not scoped to the team | Recreate `VERCEL_TOKEN` for the right scope and set `VERCEL_TEAM_ID`. |
| Deploy returns 502 (400/404) | Wrong `VERCEL_PROJECT_ID` or `VERCEL_TEAM_ID`, a `VERCEL_GIT_REPO` that is not the connected repository, or a missing ref | Correct the variables. The error message contains Vercel's own code and message. |
| Deploy returns 500 `vercel_not_configured` | `VERCEL_GIT_REPO` is missing in live mode | Set it to `owner/repo`. |
| Mutating calls return 401 | `MERIDIAN_ADMIN_TOKEN` is set, but no bearer header or valid session cookie was sent | §6 — sign in on Integrations & Ops. |
| Mutating calls return 503 `admin_token_not_configured` | Production deployment (or live integrations) without `MERIDIAN_ADMIN_TOKEN` | Set the token (§6). |
| Mutating calls return 403 `cross_site_request` | The request came from another origin (CSRF protection) | Call the API from the same origin, or from a non-browser client with a bearer token. |
| Stripe webhook returns 400 `webhook_secret_not_configured` | No `STRIPE_WEBHOOK_SECRET` outside open local POC mode | Set the secret (§7). |
| Function timeouts while seeding in `llm` mode | Many Claude calls in one request | Seed in simulated mode, or raise the route's `maxDuration` within your plan's limit. |
| Build fails on an engine or Node error | The project's Node version is below 22.12 | Settings → Build and Deployment → Node.js Version → 22.x. |
