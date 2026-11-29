# Meridian — JSON API reference

Every route lives under [`src/app/api`](../src/app/api). Each one is a Next.js App Router route handler that exports
`runtime = "nodejs"` and `dynamic = "force-dynamic"`. Request bodies are validated with Zod ([`src/app/api/_lib/schemas.ts`](../src/app/api/_lib/schemas.ts),
plus a few route-local schemas) before any work starts. The service layer validates again.

Examples assume a local dev server (`npm run dev`) and:

```bash
BASE=http://localhost:3000
TOKEN=...   # only needed when MERIDIAN_ADMIN_TOKEN is configured (see Authentication)
```

## Conventions

- **JSON in, JSON out.** Responses go through `json()` ([`_lib/http.ts`](../src/app/api/_lib/http.ts)) and carry `Cache-Control: no-store`.
- **Request bodies:**
  - at most **256 KiB** (`MAX_BODY_BYTES`), enforced while the body is streamed, not only from `Content-Length`;
  - a non-empty body must be sent with `Content-Type: application/json`, which blocks `text/plain` form-post CSRF;
  - an empty body is treated as `{}`, so routes whose fields are all optional accept a bare `POST`.
- **Money** is integer US cents. **Timestamps** are ISO-8601; request dates may also be a plain `YYYY-MM-DD` (read as UTC midnight).
- **Next 16 dynamic params:** `[id]` routes `await ctx.params`.

### Error shape and status codes

Errors are mapped centrally by `handleError`:

```json
{ "error": "human-readable message", "code": "validation_error", "issues": [{ "path": "denialProvision", "message": "…" }] }
```

| Status | `code` | Raised by |
|---|---|---|
| 400 | `validation_error` | `ValidationError`, or a Zod error: schema failure, malformed JSON, wrong content type, oversize body, bad `?limit=` |
| 401 | `unauthorized` | Admin guard: a token is configured, and the request has neither a valid bearer token nor a valid session cookie |
| 403 | `cross_site_request` | Admin guard: a cross-site or cross-origin browser request |
| 404 | `not_found` | `NotFoundError`: unknown claim or proposal |
| 409 | `conflict` | `ConflictError`: claim not awaiting review, proposal already resolved, production deploy gate closed |
| 500 | `internal_error` | Anything unexpected. The body carries only an opaque `errorId`; details go to the server log only, never a stack trace |
| 503 | `admin_token_not_configured` | Admin guard: no `MERIDIAN_ADMIN_TOKEN` on a production deployment or with any live integration |

The ops routes also map Vercel errors: **502** `vercel_api_error` and **500** `vercel_not_configured`
([`ops/_lib/errors.ts`](../src/app/api/ops/_lib/errors.ts)). The cron and webhook routes use their own error bodies, documented with
each route.

## Authentication

Four mechanisms, each scoped to particular routes.

### 1. Admin guard (all mutating routes)

`requireAdmin(req)` in [`src/app/api/_lib/http.ts`](../src/app/api/_lib/http.ts) runs first in every route marked **admin** below.

1. **Same-origin check (CSRF).** A request with `Sec-Fetch-Site` other than `same-origin` or `none` is rejected with 403
   `cross_site_request`. So is one whose `Origin` host differs from the `Host` (or `X-Forwarded-Host`), or whose `Origin` is the
   literal `null`. Non-browser clients (curl, server-to-server) send neither header and are unaffected.
2. **Credential**, when `MERIDIAN_ADMIN_TOKEN` is set. Either one is accepted:
   - `Authorization: Bearer <MERIDIAN_ADMIN_TOKEN>` (API clients). Compared in constant time.
   - A **signed, expiring session cookie** `meridian_admin=v1.<expiresAtSeconds>.<base64url HMAC-SHA256(token, "meridian-admin-session:v1:" + exp)>`,
     issued by `POST /api/admin/session`. The raw token is never stored client-side. Sessions expire server-side, and they all die
     when the token rotates. A cookie that holds the raw token is **rejected**.

   Otherwise the route answers 401 `unauthorized` with `WWW-Authenticate: Bearer realm="meridian"`.
3. **No token configured.** Requests are allowed only in local POC mode: not a production deployment, and every integration mocked.
   On a production deployment (`VERCEL_ENV=production` or `MERIDIAN_DEPLOYMENT=production`), or with any integration live
   (`MERIDIAN_LIVE_INTEGRATIONS`), the guard **fails closed** with 503 `admin_token_not_configured` (`adminTokenMandatory`).

Read-only `GET` routes are not guarded, except `GET /api/ops/check?fresh=1`. Put the deployment behind platform access protection if
the data must not be visible.

### 2. Admin session (browser console)

`POST /api/admin/session` exchanges the token for the signed cookie described above. See the [route](#post-apiadminsession).

### 3. Cron secret (`GET /api/cron/sla-sweep`)

`authorizeCronRequest` ([`src/agents/ops/cron-auth.ts`](../src/agents/ops/cron-auth.ts)) decides:

| `CRON_SECRET` | Deployment | Request | Result |
|---|---|---|---|
| set | any | `Authorization: Bearer <exact secret>` | 200, the sweep runs |
| set | any | header missing or malformed | 401 `{ "error": "Unauthorized", "reason": "missing_authorization" }` |
| set | any | wrong token | 401 `reason: "invalid_authorization"` |
| not set | production (`VERCEL_ENV` or `MERIDIAN_DEPLOYMENT` = `production`) | anything | 401 `reason: "cron_secret_not_configured"` (fails closed) |
| not set | anything else | anything | 200 (open, for local runs and previews) |

Vercel Cron sends the bearer header when the project defines `CRON_SECRET` (see [DEPLOY_VERCEL.md § 5](DEPLOY_VERCEL.md#5-cron-the-daily-mdl-902-sweep-and-cron_secret)).
The comparison is constant-time, and neither the secret nor the presented token is ever echoed.

### 4. Stripe webhook signature (`POST /api/webhooks/stripe`)

The raw body is verified against `Stripe-Signature` with `STRIPE_WEBHOOK_SECRET` before it is parsed: HMAC-SHA256 over `"<t>.<body>"`,
any `v1=` entry, a ±300 s timestamp tolerance, and constant-time comparison. Without a secret, events are accepted only in open local
POC mode: a mock rail, no admin token, and not production. See the [route](#post-apiwebhooksstripe).

## Endpoint summary

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | [`/api/claims`](#get-apiclaims) | open | List claim files (`?status=`) |
| POST | [`/api/claims`](#post-apiclaims) | admin | Submit an FNOL (`?autoAdvance=false`) |
| GET | [`/api/claims/[id]`](#get-apiclaimsid) | open | One claim file |
| POST | [`/api/claims/[id]/advance`](#post-apiclaimsidadvance) | admin | Resume or retry the run |
| POST | [`/api/claims/[id]/review`](#post-apiclaimsidreview) | admin | Record a human-in-the-loop decision |
| GET | [`/api/claims/[id]/audit-pack`](#get-apiclaimsidaudit-pack) | open | Examiner-ready export (`?inline=1`) |
| GET | [`/api/review-queue`](#get-apireview-queue) | open | Claims waiting on a person, most urgent first |
| GET | [`/api/audit`](#get-apiaudit) | open | Ledger events (`?claimId=&limit=`) |
| GET | [`/api/audit/verify`](#get-apiauditverify) | open | Verify the hash chain |
| GET | [`/api/charter`](#get-apicharter) | open | Active Process Charter and its amendments |
| POST | [`/api/charter/amendments/[id]`](#post-apicharteramendmentsid) | admin | Accept or reject a charter amendment |
| GET | [`/api/calibration`](#get-apidecisions) | open | The Calibration Log |
| GET | [`/api/communications`](#get-apicommunications) | open | Claimant correspondence (`?claimId=`) |
| GET | [`/api/integrations`](#get-apiintegrations) | open | Integration modes and missing env var names |
| GET | [`/api/metrics`](#get-apimetrics) | open | Dashboard KPIs |
| GET | [`/api/ai/telemetry`](#get-apiaitelemetry) | open | LLM call telemetry and AI-quality signals |
| POST | [`/api/sla-sweep`](#post-apisla-sweep) | admin | MDL-902 sweep, optionally time-travelled (`asOf`) |
| GET | [`/api/cron/sla-sweep`](#get-apicronsla-sweep) | cron secret | The daily sweep (Vercel Cron) |
| POST | [`/api/demo/seed`](#post-apidemoseed) | admin | Load the five demo scenarios |
| POST | [`/api/demo/reset`](#post-apidemoreset) | admin | Wipe all data |
| GET | [`/api/ops/check`](#get-apiopscheck) | open (`?fresh=1`: admin) | Latest ops report (runs one if none) |
| POST | [`/api/ops/check`](#post-apiopscheck) | admin | Run a fresh ops check |
| POST | [`/api/ops/deploy`](#post-apiopsdeploy) | admin | Trigger a Vercel deployment (production is gated) |
| GET | [`/api/ops/deployments`](#get-apiopsdeployments) | open | Recent deployments |
| POST | [`/api/webhooks/stripe`](#post-apiwebhooksstripe) | Stripe signature | Payout status events |
| POST | [`/api/admin/session`](#post-apiadminsession) | same-origin + token in body | Start a browser admin session |
| DELETE | [`/api/admin/session`](#delete-apiadminsession) | none | End the browser admin session |

---

## Claims

### GET /api/claims

Claim files, newest first. `?status=<ClaimStatus>` filters; an unrecognized status is ignored and everything is returned.

**200** `{ "count": number, "claims": ClaimRecord[] }`. See [`ClaimRecord`](DATA_MODEL.md#2-claimrecord-anatomy).

```bash
curl -s "$BASE/api/claims?status=awaiting_human" | jq '.count'
```

### POST /api/claims

Submit a first notice of loss. By default the workflow runs immediately, until it waits for a person or finishes;
`?autoAdvance=false` only stores the claim (status `received`).

**Body** (`fnolRequestSchema`). Blank strings count as "not provided".

| Field | Type | Rules |
|---|---|---|
| `narrative` | string | **Required**, trimmed, 1–20,000 characters |
| `channel` | `"web" \| "email" \| "phone" \| "agent" \| "api"` | Default `"web"` |
| `receivedAt` | ISO date-time (with offset/Z) or `YYYY-MM-DD` | Default: now. This is the notification of claim, which starts the §6A and §7B clocks. The service rejects dates more than 24 h in the future |
| `claimantName` | string | ≤ 200 |
| `claimantEmail` | email | ≤ 254 |
| `claimantPhone` | string | ≤ 40; the service also checks the phone format |
| `policyNumber` | string | ≤ 64 |
| `lossDate` | ISO date-time or `YYYY-MM-DD` | Optional |
| `lossLocation` | string | ≤ 500 |
| `estimatedLossCents` | integer | 0 – 10,000,000,000 ($100M) |
| `attachments` | `{ name (1–256), kind: "photo" \| "estimate" \| "police_report" \| "invoice" \| "proof_of_loss" \| "other", description? (≤ 1,000) }[]` | ≤ 50; default `[]` |
| `scenario` | string | ≤ 64 (demo tag) |

**201** `{ "claim": ClaimRecord, "message": "Claim CLM-2026-000006 received — Received." }`

**Errors:** 400 (for example `narrative: narrative is required`, `estimatedLossCents: estimatedLossCents must be integer cents`,
an unsupported content type), plus the admin-guard 401, 403 and 503.

```bash
curl -s -X POST "$BASE/api/claims?autoAdvance=false" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"narrative":"Hail cracked my windshield yesterday.","policyNumber":"AUTO-TX-100245","estimatedLossCents":45000,
       "attachments":[{"name":"windshield.jpg","kind":"photo"}]}'
```

### GET /api/claims/[id]

**200** `{ "claim": ClaimRecord }` · **404** `{ "error": "Claim CLM-2099-000001 not found", "code": "not_found" }`

```bash
curl -s "$BASE/api/claims/CLM-2026-000001" | jq '.claim.status'
```

### POST /api/claims/[id]/advance

Resume the claim's run from its current position, or retry from a failed step, until it waits, fails, or completes. No body.
On a closed claim it is a no-op.

**200** `{ "claim": ClaimRecord, "message": "Claim … advanced — <status label>." }`. When the run halted, the message is
`"Run halted at <step>: <error>"`. · **404** unknown claim · admin-guard errors.

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" "$BASE/api/claims/CLM-2026-000006/advance" | jq -r .message
```

### POST /api/claims/[id]/review

Record a human-in-the-loop decision on a claim that is `awaiting_human` or `info_requested`, then resume the run
([ADR 0006](adr/0006-human-in-the-loop-gate.md)).

**Body** (`humanReviewSchema`; only the fields relevant to the chosen decision are kept):

| Field | Type | Rules |
|---|---|---|
| `reviewer` | string | **Required**, 1–120 |
| `decision` | `"approve" \| "adjust" \| "deny" \| "request_info"` | **Required** |
| `approvedPayoutCents` | integer ≥ 0 | **Required for `adjust`**; optional for `approve` (defaults to the recommended payout). The service rejects an amount above what the matched coverage allows |
| `denialProvision` | string ≤ 1,000 | **Required for `deny`**: the specific policy provision relied on (MDL-902 §7A) |
| `infoRequested` | string[] (each ≤ 500, ≤ 50 items) | **Required for `request_info`**: at least one non-empty item |
| `notes` | string ≤ 4,000 | Optional; recorded on the review |
| `reasonCode` | string ≤ 64 | Optional; keys the Calibration Log proposal (for example `BETTERMENT_REMOVED`, `DUTIES_AFTER_LOSS`) |

**200** `{ "claim": ClaimRecord, "message": "<Approved $X. | Denial recorded. | Information request sent (n items).> Claim … is now <status>." }`

**Errors:**

| Status | Example |
|---|---|
| 400 | `"Invalid request: denialProvision: a denial must cite the specific policy provision relied on (MDL-902 §7A)"` |
| 400 | `"approvedPayoutCents exceeds the <coverage> limit of $…"` (issues: `approvedPayoutCents: must be ≤ …`) |
| 404 | Unknown claim |
| 409 | `"Claim CLM-2026-000001 is closed; only claims awaiting human review can be decided"` |

```bash
# deny, citing the provision
curl -s -X POST "$BASE/api/claims/CLM-2026-000004/review" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"reviewer":"adjuster.lee","decision":"deny","denialProvision":"Personal Auto Policy — Policy Period","reasonCode":"NO_COVERAGE_IN_FORCE"}'

# adjust the amount
curl -s -X POST "$BASE/api/claims/CLM-2026-000002/review" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"reviewer":"adjuster.lee","decision":"adjust","approvedPayoutCents":1620000,"reasonCode":"BETTERMENT_REMOVED","notes":"Removed premium fixtures"}'

# request information
curl -s -X POST "$BASE/api/claims/CLM-2026-000005/review" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"reviewer":"adjuster.kim","decision":"request_info","infoRequested":["Date of loss","Policy number"]}'
```

The `denialProvision` above is only an example string. Use the provision text the verification result cites
(`claim.verification.exclusionsTriggered[].provision`).

### GET /api/claims/[id]/audit-pack

Examiner-ready export of the claim file (MDL-902 §4): the timeline with per-event hash checks, step states, the trace, letter
metadata with SHA-256 body fingerprints (not the bodies), clocks, findings, the attestation, grades, the review, and `chainProof`.
It is served as an attachment (`Content-Disposition: attachment; filename="<id>-audit-pack.json"`) unless `?inline=1`.

**200** `AuditPack`, with keys `format` (`"meridian.audit-pack/v1"`), `generatedAt`, `regime`, `claim`, `timeline`, `steps`, `trace`,
`communications`, `clocks`, `findings`, `findingSummary`, `attestation`, `grades`, `review`, `chainProof`
{ ok, count, headHash, brokenAtSeq, reason, claimEventCount, firstSeq, lastSeq, claimEventsHashValid, invalidSeqs }, and `disclaimer`.
Type: [`src/agents/compliance/audit-pack.ts`](../src/agents/compliance/audit-pack.ts). · **404** unknown claim.

```bash
curl -s "$BASE/api/claims/CLM-2026-000001/audit-pack?inline=1" | jq '.chainProof'
```

### GET /api/review-queue

Claims with status `awaiting_human` or `info_requested`, ordered by their earliest running regulatory deadline, then by creation time.

**200** `{ "count": number, "claims": ClaimRecord[] }`

```bash
curl -s "$BASE/api/review-queue" | jq '[.claims[] | {id, status, reasons: .review.reasons}]'
```

## Governance

### GET /api/audit

Ledger events in chain order (ascending `seq`). `?claimId=` filters to one claim. `?limit=` (an integer from 1 to 10,000) keeps the
**most recent** *n* events after filtering.

**200** `{ "count": number, "events": AuditEvent[] }` ([schema](DATA_MODEL.md#5-audit-event-schema-and-hash-chain)) ·
**400** `"limit must be an integer between 1 and 10000"`

```bash
curl -s "$BASE/api/audit?claimId=CLM-2026-000001&limit=5" | jq -r '.events[] | "\(.seq) \(.action)"'
```

### GET /api/audit/verify

Recomputes the SHA-256 chain, checks that it reaches the persisted head, and cross-checks every claim attestation
([ADR 0004](adr/0004-hash-chained-audit-ledger.md)).

**200** `LedgerVerification`: `{ "ok": true, "count": 215, "headHash": "e14e…" }`, or on failure
`{ "ok": false, "count", "headHash", "brokenAtSeq", "reason" }`. A broken chain is still HTTP 200; check `ok`.

```bash
curl -s "$BASE/api/audit/verify"
```

### GET /api/charter

**200** `{ "charter": ProcessCharter, "amendments": CharterAmendment[] }`. Amendments are newest first.

```bash
curl -s "$BASE/api/charter" | jq '{version: .charter.version, amendments: [.amendments[] | {id, status, title}]}'
```

### POST /api/charter/amendments/[id]

Accept or reject a Process Charter change proposal. Accepting applies the change and publishes the next minor version
([ADR 0005](adr/0005-governed-process-charter-and-calibration-log.md)).

**Body** (`proposalResolutionSchema`): `{ "status": "accepted" | "rejected", "reviewer": string (1–120) }`

**200** `{ "proposal": CharterAmendment, "message": "Proposal accepted — the Process Charter has a new version." | "Proposal rejected." }`

**Errors:** 400 (bad status or reviewer, or an unsupported or out-of-range change on acceptance) · 404 `"Charter amendment … not found"` ·
409 `"Charter amendment … is already accepted|rejected"` · admin-guard errors.

```bash
curl -s -X POST "$BASE/api/charter/amendments/AMD-BETTERMENT_REMOVED-001" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"status":"accepted","reviewer":"governance.lead"}'
```

### GET /api/calibration

The Calibration Log: the agents' recommendation against the human decision, newest first.

**200** `{ "count": number, "calibrations": CalibrationEntry[] }`

## Communications

### GET /api/communications

Claimant correspondence, newest first. `?claimId=` restricts it to one claim.

**200** `{ "count": number, "communications": CommunicationRecord[] }`. These include the full `bodyText` and `bodyHtml` of each letter.

```bash
curl -s "$BASE/api/communications?claimId=CLM-2026-000003" | jq -r '.communications[] | "\(.kind)  \(.subject)"'
```

## Platform

### GET /api/integrations

Each integration's mode and configuration state, with the **names** of missing env vars (never their values), including the
`MERIDIAN_LIVE_INTEGRATIONS=<id>` opt-in.

**200** `{ "integrations": IntegrationStatus[] }`. Each item is `{ id: "anthropic" | "stripe" | "salesforce" | "email" | "vercel", label,
mode, configured, detail, missingEnv[] }`. In `llm` mode the `anthropic` detail names the resolved model (2 s lookup timeout).

### GET /api/metrics

**200** `{ "metrics": DashboardMetrics }`: `totalClaims`, `byStatus` (every `ClaimStatus`), `straightThroughRate`, `avgGradeScore`,
`humanAgreementRate`, `slaMetRate`, `openSlaClocks`, `totalPaidCents` (posted payouts only), `ledgerOk`.
Computed by `computeMetrics` ([`src/core/metrics.ts`](../src/core/metrics.ts)).

### GET /api/ai/telemetry

LLM-call telemetry, summarized from the ledger's `llm.generate` events, and AI-quality signals from the claim files and the Decision
Ledger ([`src/core/telemetry.ts`](../src/core/telemetry.ts)).

**200** `{ "generatedAt", "telemetry": LlmTelemetrySummary, "quality": AiQualitySummary, "pricing": { "configured", "missing", "invalid" } }`
- `telemetry` holds `totals` (calls, llm, simulated, offline, fallbacks, attempted, `fallbackRate`, `executionMode`, usage, latency
  percentiles, models), `fallbackReasons`, `fallbackCategories`, `byAgent`, `byTask`, `byClaim`, `letterOpenings` and `cost`.
- `cost` is non-null only when `MERIDIAN_LLM_INPUT_USD_PER_MTOK` and `MERIDIAN_LLM_OUTPUT_USD_PER_MTOK` are set. The code knows no model prices.
- Calls simulated by configuration are counted as `offline`, not as fallbacks, so `fallbackRate` is `null` in a fully offline run.

## Compliance

### POST /api/sla-sweep

The MDL-902 timeliness sweep, on demand. A future `asOf` **time-travels** it: clocks are evaluated, and §7B status letters are dated,
as of that instant.

**Body** (`slaSweepSchema`): `{ "asOf"?: ISO date-time | "YYYY-MM-DD" }`. An empty body means "now".

**200** `{ "result": SlaSweepResult, "message": "Swept 4 open claims: 4 status letters sent, 3 breaches outstanding." }`, where
`SlaSweepResult` = `{ asOf, examined, statusLettersSent: { claimId, communicationId }[], breaches: { claimId, clock, dueAt }[] }`.

**Errors:** 400 `"Invalid request: asOf: must be an ISO-8601 date or date-time"` · admin-guard errors.

```bash
curl -s -X POST "$BASE/api/sla-sweep" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"asOf":"2027-01-28"}' | jq '.result | {examined, letters: (.statusLettersSent|length), breaches: (.breaches|length)}'
```

### GET /api/cron/sla-sweep

The same sweep as of "now", for Vercel Cron ([`vercel.json`](../vercel.json): `0 13 * * *`). Auth: [cron secret](#3-cron-secret-get-apicronsla-sweep).
`maxDuration = 60`.

**200** `{ "ok": true, "message": "SLA sweep as of …: examined n claim(s), sent n status letter(s), n open breach(es).", "result": SlaSweepResult }`
· **401** `{ "error": "Unauthorized", "reason": "missing_authorization" | "invalid_authorization" | "cron_secret_not_configured" }`

```bash
curl -s -H "Authorization: Bearer $CRON_SECRET" "$BASE/api/cron/sla-sweep"
```

## Demo

### POST /api/demo/seed

Submits every demo scenario ([`src/data/scenarios.ts`](../src/data/scenarios.ts)) with auto-advance. Scripted reviews are **not**
applied, so claims needing a person stay in the queue. No body.

**201** `{ "message": "Loaded 5 demo claims — 4 waiting for human review.", "claims": [{ "id", "status", "scenario" }] }`

### POST /api/demo/reset

Wipes all data: claims, the audit ledger (a new chain starts), the Calibration Log, charter versions, and every mock system. No body.

**200** `{ "message": "All data reset. The ledger starts a new chain." }`

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" "$BASE/api/demo/reset"
curl -s -X POST -H "Authorization: Bearer $TOKEN" "$BASE/api/demo/seed" | jq -r .message
```

## Ops (Vercel)

### GET /api/ops/check

Returns the latest stored ops report. If none exists, it runs a first one. `?fresh=1` (or any value other than `0` or `false`) runs a
new check, and is **admin**-guarded.

**200** `{ "report": OpsReport, "fresh": boolean }`. `OpsReport` = `{ id, at, checks: { name, status: "pass" | "warn" | "fail", detail }[], summary, mode, deployment? }`
([ops agent card](agents/ops.md)).

### POST /api/ops/check

Runs a fresh ops check. **Admin.** A passing check from the last 60 minutes is what unlocks production deploys.

**201** `{ "report": OpsReport, "fresh": true }`

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" "$BASE/api/ops/check" | jq -r '.report.checks[] | "\(.status)\t\(.name)"'
```

### POST /api/ops/deploy

Triggers a Vercel deployment. **Admin.**

**Body** (`DeployRequestSchema` in [`src/agents/ops/deploy-request.ts`](../src/agents/ops/deploy-request.ts)):
`{ "target": "preview" | "production", "reason": string (1–500) }`

**202** `{ "deployment": DeploymentRecord, "message": "Preview deployment dpl_… queued (simulated)." }` ("(simulated)" in mock mode)

**Errors:** 400 (bad target or reason) · **409** when production is refused because the latest ops check is missing, older than
60 minutes, or has a `fail` line (the message names the failing checks) · 502 `vercel_api_error` · 500 `vercel_not_configured` ·
admin-guard errors.

```bash
curl -s -X POST "$BASE/api/ops/deploy" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"target":"preview","reason":"demo build"}'
```

### GET /api/ops/deployments

Recent deployments, newest first. In-flight ones (QUEUED or BUILDING) are polled once per request, up to 5, which moves the mock lifecycle along.

**200** `{ "deployments": DeploymentRecord[] }`

## Webhooks

### POST /api/webhooks/stripe

Stripe Global Payouts status events: v2 OutboundPayment thin events (`related_object`) and snapshot events (`data.object`) whose type
starts with `v2.money_management.outbound_payment.` ([`src/app/api/webhooks/stripe/route.ts`](../src/app/api/webhooks/stripe/route.ts),
[ADR 0009](adr/0009-stripe-global-payouts-idempotency-webhooks.md)).

**Headers:** `Stripe-Signature: t=<unix>,v1=<hex>`, required whenever `STRIPE_WEBHOOK_SECRET` is set. **Body:** the raw event JSON,
at most 1,000,000 bytes.

| Status | Body | When |
|---|---|---|
| 200 | `{ "received": true, "outboundPaymentId", "status", "matched", "claimId", "claimStatus", "eventId", "eventType", "verification" }` | A terminal status (`posted`, `failed`, `returned`, `canceled`) was applied, or ignored as a redelivery or backwards move. `matched: false` when no claim owns the payment |
| 200 | `{ "received": true, "ignored": true, "reason": "not an outbound payment status event", … }` | Any other event type |
| 200 | `{ "received": true, "ignored": true, "reason": "non-terminal status (processing) is not applied", … }` | `processing` events |
| 400 | `{ "error": "invalid_signature", "message": "Stripe-Signature verification failed." }` | Bad, missing or stale signature |
| 400 | `{ "error": "webhook_secret_not_configured", … }` | No secret, outside open local POC mode |
| 400 | `{ "error": "invalid_json" }` / `{ "error": "unreadable_body" }` | Body not JSON / not readable |
| 413 | `{ "error": "payload_too_large" }` | Over 1,000,000 bytes |
| 500 | `{ "error": "internal_error", "message": "Failed to apply the payout update; Stripe will redeliver." }` | Applying a known update threw |

`verification` reads `"signature_verified"`, or explains that an unsigned event was accepted in open local POC mode.

```bash
# local POC mode only (mock rail, no admin token, not production): an unsigned event is accepted
curl -s -X POST "$BASE/api/webhooks/stripe" -H "Content-Type: application/json" \
  -d '{"id":"evt_test_1","type":"v2.money_management.outbound_payment.returned",
       "related_object":{"id":"obp_mock_…","type":"v2.money_management.outbound_payment"}}'
```

For signed local testing, `buildStripeSignatureHeader(payload, secret)` in [`src/integrations/stripe/webhook.ts`](../src/integrations/stripe/webhook.ts)
produces a valid header.

## Admin session

### POST /api/admin/session

Starts a browser admin session. It runs the same-origin check (403 `cross_site_request`), and takes **Body** `{ "token": string (1–512) }`.

| Status | Body | When |
|---|---|---|
| 200 | `{ "required": false, "message": "No admin token is configured — every action is allowed (POC mode)." }` | No `MERIDIAN_ADMIN_TOKEN` |
| 200 | `{ "required": true, "message": "Admin session started for 8 hours." }` with `Set-Cookie: meridian_admin=v1.<exp>.<mac>; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800[; Secure]` | Token matches. `Secure` is added when the request arrived over https (including `X-Forwarded-Proto`) |
| 401 | `{ "error": "That admin token is not valid.", "code": "unauthorized" }` | Wrong token |
| 400 | `validation_error` | Missing token, or not JSON |

### DELETE /api/admin/session

Ends the session by clearing the cookie (`Max-Age=0`). **200** `{ "message": "Admin session ended." }`

---

*How this reference was checked:* every status code and body above was read from the route code. The example bodies were captured by
calling the real route handlers against the real runtime (simulated LLM, mock integrations, an isolated data directory).
