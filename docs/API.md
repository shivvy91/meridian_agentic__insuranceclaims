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
| 404 | `not_found` | `NotFoundError`: unknown claim, proposal, charter version, proving run, source document, drafting run or finding |
| 409 | `conflict` | `ConflictError`: claim not awaiting review, proposal already resolved, a stale threshold amendment, production deploy gate closed, and the conflicts listed with each Process Insights and Sourcebook route |
| 500 | `internal_error` | Anything unexpected. The body carries only an opaque `errorId`; details go to the server log only, never a stack trace |
| 503 | `admin_token_not_configured` | Admin guard: no `MERIDIAN_ADMIN_TOKEN` on a production deployment or with any live integration. The body also carries `reason`: `production` or `live_integrations` (`production` wins when both apply) |

The ops routes also map Vercel errors: **502** `vercel_api_error` and **500** `vercel_not_configured`
([`ops/_lib/errors.ts`](../src/app/api/ops/_lib/errors.ts)). `POST /api/demo/cohort` replaces the opaque 500 with
**500** `cohort_seeding_failed`, which says what state the store was left in. The cron and webhook routes use their own error
bodies, documented with each route.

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
   Its body adds `reason`: `production` on a production deployment (even with live integrations too), `live_integrations`
   otherwise (`adminTokenRequiredReason`):

   ```json
   { "error": "MERIDIAN_ADMIN_TOKEN must be configured on a production deployment or when live integrations are enabled.", "code": "admin_token_not_configured", "reason": "production" }
   ```

The dashboard's buttons word the guard's 401 (an admin session is needed) and its 503 `admin_token_not_configured` as plain
messages ([`src/lib/api-client.ts`](../src/lib/api-client.ts)). The 503 is worded by its `reason`: for `production`, the
deployment is read-only and an action can be tried by running Meridian locally; for `live_integrations`, actions are refused
until `MERIDIAN_ADMIN_TOKEN` is set on this server and the owner signs in on Integrations & Ops; with no recognized reason, a
wording true in both cases. API clients get the JSON body, codes and headers described above.

Read-only `GET` routes are not guarded, except `GET /api/ops/check?fresh=1` and the two Sourcebook reads that return pasted
document text (`GET /api/sourcebook/sources?include=text`, `GET /api/sourcebook/drafts?include=text`). Put the deployment behind
platform access protection if the data must not be visible.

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
| POST | [`/api/charter/amendments/[id]/proving-run`](#post-apicharteramendmentsidproving-run) | admin | Replay past claims against a proposed amendment and record the run |
| GET | [`/api/charter/proving-runs`](#get-apicharterproving-runs) | open | Recorded proving runs, newest first, with the routing in force |
| POST | [`/api/charter/proving-runs`](#post-apicharterproving-runs) | admin | Record a what-if proving run on one governed routing threshold |
| POST | [`/api/charter/impact-amendments`](#post-apicharterimpact-amendments) | admin | File a tighten-only threshold change as a proposed amendment |
| GET | [`/api/charter/versions`](#get-apicharterversions) | open | Published charter versions, oldest first, with the amendment behind each |
| GET | [`/api/charter/diff`](#get-apicharterdiff) | open | Redline between two versions and the claims graded under each (`?from=&to=`) |
| GET | [`/api/charter/export`](#get-apicharterexport) | open | One Charter Dossier file (Markdown procedure, BPMN 2.0 XML or canonical JSON) as a download |
| POST | [`/api/charter/dossier/publish`](#post-apicharterdossierpublish) | admin | Record a dossier publication: one ledger event with the three file hashes |
| GET | [`/api/charter/fineness`](#get-apicharterfineness) | open | Fineness Check of the active charter or one version: every check with its status; no score |
| GET | [`/api/charter/hallmarks`](#get-apicharterhallmarks) | open | Provenance per control and the Step Warrants |
| GET | [`/api/calibration`](#get-apicalibration) | open | The Calibration Log |
| GET | [`/api/communications`](#get-apicommunications) | open | Claimant correspondence (`?claimId=`) |
| GET | [`/api/integrations`](#get-apiintegrations) | open | Integration modes and missing env var names |
| GET | [`/api/metrics`](#get-apimetrics) | open | Dashboard KPIs |
| GET | [`/api/ai/telemetry`](#get-apiaitelemetry) | open | LLM call telemetry and AI-quality signals |
| GET | [`/api/insights/cohort`](#get-apiinsightscohort) | open | The synthetic-cohort marker, and synthetic versus live claim counts |
| GET | [`/api/insights/event-log`](#get-apiinsightsevent-log) | open | The Trace Register as JSON or XES (`?format=json\|xes`, `?inline=1`) |
| GET | [`/api/insights/paths`](#get-apiinsightspaths) | open | Worked Paths: variants and directly-follows counts against the active charter |
| GET | [`/api/insights/dwell`](#get-apiinsightsdwell) | open | Dwell and Rework Assay: per-step processing, waiting and rework, and the review gate's dwell |
| GET | [`/api/insights/drivers`](#get-apiinsightsdrivers) | open | Deviation Drivers for one target (`?target=`): single-attribute count comparisons |
| GET | [`/api/sourcebook/sources`](#get-apisourcebooksources) | open (`?include=text`: admin) | Source documents, oldest first (metadata; text on request) |
| POST | [`/api/sourcebook/sources`](#post-apisourcebooksources) | admin | Add a pasted document |
| POST | [`/api/sourcebook/samples`](#post-apisourcebooksamples) | admin | Add the two shipped synthetic sample documents (idempotent) |
| POST | [`/api/sourcebook/sources/[id]/draft`](#post-apisourcebooksourcesiddraft) | admin | Draft findings from one document and record the run |
| GET | [`/api/sourcebook/drafts`](#get-apisourcebookdrafts) | open (`?include=text`: admin) | Drafting runs, newest first, optionally for one source |
| POST | [`/api/sourcebook/drafts/[id]/findings/[findingId]/file`](#post-apisourcebookdraftsidfindingsfindingidfile) | admin | File one verified control finding as a proposed amendment |
| POST | [`/api/sla-sweep`](#post-apisla-sweep) | admin | MDL-902 sweep, optionally time-travelled (`asOf`) |
| GET | [`/api/cron/sla-sweep`](#get-apicronsla-sweep) | cron secret | The daily sweep (Vercel Cron) |
| POST | [`/api/demo/seed`](#post-apidemoseed) | admin | Load the five demo scenarios |
| POST | [`/api/demo/reset`](#post-apidemoreset) | admin | Wipe all data |
| POST | [`/api/demo/cohort`](#post-apidemocohort) | admin | Reset the store and seed the synthetic Proving Cohort (409 unless every integration is mock) |
| GET | [`/api/ops/check`](#get-apiopscheck) | open (`?fresh=1`: admin) | Latest ops report (outside production, runs one if none) |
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
| 400 | `approve` or `adjust` on a third-party claim (intake role `third_party`): `"Invalid review: decision: The claimant is a third party, not the insured. …"` (`THIRD_PARTY_PAYMENT_REFUSAL` in `src/core/hitl.ts`). Deny citing the basis, or request information |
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

Claims with status `awaiting_human` or `info_requested`, ordered by their earliest running regulatory deadline (`runningClocks`: an
open §7A decision clock extended by a timely §7B more-time notice does not count while the extension holds, and its 45-day
status-letter clock does; once a status letter is missed, the extension has lapsed and the decision clock counts from its 21-day
date again), then by creation time.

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
409 `"Charter amendment … is already accepted|rejected"` · 409 for a **stale threshold amendment** (below) · admin-guard errors.

**Stale threshold amendments.** An `adjust_threshold` amendment is checked again when it is accepted, against the charter as it
stands then (`assertThresholdStillTightens`, [`src/agents/assayer/charter.ts`](../src/agents/assayer/charter.ts)). If an amendment
accepted in the meantime already governs the same threshold at an equal or stricter value, accepting this one would loosen
routing or change nothing, so the acceptance is refused with **409** `"Charter amendment … is stale: <key> is already governed at
<value>, so moving it to <value> would not tighten routing. Reject it and file a new one if a change is still wanted."` No version
is published and no `charter.amendment.resolved` or `charter.version.bumped` event is appended; the amendment stays `proposed` so
that a person can reject it. Rejecting it is always allowed. A threshold the charter does not govern yet is not re-checked here (filing already compared it with the routing in force).
Regression test: [`tests/insights/stale-threshold-amendment.test.ts`](../tests/insights/stale-threshold-amendment.test.ts).

When a [proving run](#post-apicharteramendmentsidproving-run) recorded at the active charter version exists for the amendment, an
acceptance first appends `charter.amendment.proving_cited`, once per reviewer and run. The citation is appended before the
acceptance is attempted, so a refused acceptance (a stale amendment) can still leave one.

```bash
curl -s -X POST "$BASE/api/charter/amendments/AMD-BETTERMENT_REMOVED-001" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"status":"accepted","reviewer":"governance.lead"}'
```

### GET /api/calibration

The Calibration Log: the agents' recommendation against the human decision, newest first.

**200** `{ "count": number, "decisions": CalibrationEntry[] }`

```bash
curl -s "$BASE/api/calibration" | jq '[.decisions[] | {claimId, agreed, reasonCode, proposalId}]'
```

## Proving Runs

A proving run replays the stored claims' **routing** against a proposed change and records what would have changed
([docs/insights/proving-run.md](insights/proving-run.md)). It replays routing, not what a reviewer would have decided. Only the three
governed routing thresholds can be measured. A run is stored in `proving_runs` with id `PRV-<nnn>`; nothing else in the store
changes. Shares in a run are counts (`{ hits, n }`); a caller should add a percentage only from 30.

### POST /api/charter/amendments/[id]/proving-run

Replays the stored claims against a **proposed** charter amendment and records the result. It changes no claim and no charter; it
stores one proving run and appends one `charter.proving_run.completed` event (counts and ids only). An amendment that adds a
control is recorded as not measurable (no evaluator), and so is a threshold value that would not tighten the routing in force.
Neither is an error, and neither is a finding that no claim would be affected.

**Body** (route-local, strict): `{ "requestedBy": string (1–120) }`. Unknown fields are rejected.

**201** `{ "run": ProvingRun, "message": "Proving run PRV-001 recorded. …" }`. The rest of the message summarizes the run, or reads
`"Not measurable. <reason>"`.

**Errors:** 400 (missing or blank `requestedBy`, unknown field, an amendment id over 128 characters, an amendment whose change is
unsupported or out of range) · 404 `"Charter amendment … not found"` · 409 `"Charter amendment … is already accepted|rejected; a
proving run replays a change that is still proposed"` · admin-guard errors.

```bash
curl -s -X POST "$BASE/api/charter/amendments/AMD-BETTERMENT_REMOVED-001/proving-run" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"requestedBy":"governance.lead"}' | jq '{id: .run.id, measurable: .run.measurable, reason: .run.notMeasurableReason}'
```

### GET /api/charter/proving-runs

Recorded proving runs, newest first (by run number), and the routing in force.

**200** `{ "count": number, "routing": { "operator": RoutingPolicy, "effective": RoutingPolicy, "charterVersion": string }, "runs": ProvingRun[] }`.
`operator` is the configured routing; `effective` is the stricter of it and the governed charter (`effectiveRouting`).

`ProvingRun` is `{ id, at, requestedBy, scenario, charterVersion, change, measurable, notMeasurableReason?, population: { claims,
replayed, notReplayable, baselineMismatch }, straightThrough: { before: { hits, n }, after: { hits, n } }, flippedCount, flipped:
ProvingFlip[] (at most 50), evidence?: { claims, flipped, alreadyGated }, synthetic: { hits, n }, notes: string[] }`
([types](../src/core/types.ts)). `scenario` is `{ kind: "amendment", amendmentId }` or `{ kind: "what_if", key, to }`. A claim whose
stored routing does not reproduce under the charter version it was graded under is counted in `baselineMismatch` and never as a flip.
`before` is a replay under the routing in force now, so it can be lower than the number of claims that went straight through when
they were graded; a note on the run says how many and why.

```bash
curl -s "$BASE/api/charter/proving-runs" | jq '{count, limit: .routing.effective.autoApproveLimitCents, runs: [.runs[] | {id, measurable, flippedCount}]}'
```

### POST /api/charter/proving-runs

Records a what-if proving run for one governed routing threshold. Nothing is proposed or changed. A value that does not tighten the
routing in force is recorded as a not-measurable run (201), not refused.

**Body** (route-local, strict): `{ "key": "routing.autoApproveLimitCents" | "routing.minGradeScore" | "routing.maxFraudScore", "to": number, "requestedBy": string (1–120) }`.
`to` is integer cents for the payout limit, 0–100 for the grade, 0–1 for the fraud score.

**201** `{ "run": ProvingRun, "message": string }`

**Errors:** 400 (unknown key, non-numeric or out-of-range `to`, fractional cents, missing `requestedBy`, unknown field) ·
admin-guard errors.

```bash
curl -s -X POST "$BASE/api/charter/proving-runs" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"key":"routing.autoApproveLimitCents","to":250000,"requestedBy":"governance.lead"}' | jq -r '.message'
```

### POST /api/charter/impact-amendments

Files a tighten-only threshold change as a **proposed** charter amendment of origin `impact_study`, with id
`AMD-WIF.<SEGMENT>-<nnn>` (`AUTO_APPROVE_LIMIT`, `MIN_GRADE_SCORE` or `MAX_FRAUD_SCORE`). The change is
`{ kind: "adjust_threshold", key, from, to }`, with `from` the value in force. Without `provingRunId` the what-if is replayed and
recorded first, so the proposal always carries the proving run it was filed with. Nothing is accepted here: a person decides through
[`POST /api/charter/amendments/[id]`](#post-apicharteramendmentsid), and that acceptance cites the run in the ledger. Appends
`charter.amendment.created` with `origin: "impact_study"`.

**Body** (route-local, strict): `{ "key": RoutingThresholdKey, "to": number, "proposedBy": string (1–120), "provingRunId"?: string (1–64) }`.

**201** `{ "proposal": CharterAmendment, "run"?: ProvingRun, "message": "Filed AMD-WIF.… with proving run PRV-…. It is a proposal: a person must still accept or reject it on the Process Charter page." }`
(`run` is present when this call recorded it).

**Errors:**

| Status | When |
|---|---|
| 400 | A value equal to or looser than the routing in force, or out of range; an unknown key; a blank `proposedBy`; an unknown field; a `provingRunId` whose run replayed a different change, or could not measure it. A refused value records no run |
| 404 | `"Proving run … not found"` |
| 409 | The same change is already proposed and awaiting a decision; the named run was computed against an earlier charter version |
| 401 / 403 / 503 | Admin guard |

```bash
curl -s -X POST "$BASE/api/charter/impact-amendments" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"key":"routing.autoApproveLimitCents","to":250000,"proposedBy":"governance.lead"}' | jq '{id: .proposal.id, run: .proposal.provingRunId}'
```

## Charter versions, Redline and Dossier

Read-only views over the published charter versions, and one admin action that records a publication. Every read of the charter
seeds version 1.0.0 on a fresh store, as `GET /api/charter` does; nothing else is written. A `version` parameter is at most 32
characters (400 above that) and must name a published snapshot (404 `"Charter version … not found"`).

### GET /api/charter/versions

Every published charter version, oldest first (semver order).

**200** `{ "count": number, "activeVersion": string, "versions": CharterVersionRef[] }`

`CharterVersionRef` is `{ version, publishedAt, active, change?, proposalId? }` ([types](../src/core/types.ts)). `change` is the
changelog entry for the version; `proposalId` is the amendment that entry names, absent for the seeded version.

```bash
curl -s "$BASE/api/charter/versions" | jq '{activeVersion, versions: [.versions[] | {version, active, proposalId}]}'
```

### GET /api/charter/diff

The Charter Redline between two published versions, and the comparison of the claims graded under each
([docs/insights/charter-redline.md](insights/charter-redline.md)).

**Query:** `from` and `to`, both required: published charter versions, at most 32 characters, older first. `from` and `to` may be
equal (an empty redline).

**200** `{ "from": string, "to": string, "activeVersion": string, "redline": CharterRedline, "cohorts": VersionComparison }`

- `CharterRedline` is `{ from, to, deltas: CharterDelta[], unattributed: CharterDelta[] }`. `deltas` holds the changes an accepted
  amendment reproduces, each with `attributedTo: { version, proposalId?, resolvedBy? }`. `unattributed` holds every other
  difference and should be empty. The two lists are disjoint.
- `CharterDelta` is `{ kind, node?, controlId?, thresholdKey?, before?, after?, attributedTo? }` with `kind` one of
  `control_added | control_changed | control_removed | threshold_changed | edge_added | edge_removed | node_changed`. A missing
  `before` means added (for a threshold: not governed before); a missing `after` means removed.
- `VersionComparison` is `{ from: VersionCohort, to: VersionCohort, verdict: "insufficient_data" | "compared", minCohort,
  variantDistance: number | null, predicted?: { provingRunId, flipped: { hits, n } }, caveats: string[] }`, and `VersionCohort` is
  `{ version, gradedClaims, straightThrough: { hits, n }, agreement: { hits, n }, gateDwell: DurationStat | null,
  deviationsPerClaim: number | null, topPath: { hits, n } }`. Cohorts are keyed by the charter version of each claim's
  pre-decision grade. While `verdict` is `insufficient_data` (either cohort below `minCohort`, 30 graded claims) a caller must not
  print a percentage for either cohort.

**Errors:** 400 (`from` or `to` missing, blank or longer than 32 characters; `from` a later version than `to`) · 404 `"Charter
version … not found"` (no published snapshot under that version).

```bash
curl -s "$BASE/api/charter/diff?from=1.0.0&to=1.1.0" \
  | jq '{changes: [.redline.deltas[] | {kind, controlId, thresholdKey, by: .attributedTo.resolvedBy}], unattributed: (.redline.unattributed | length), verdict: .cohorts.verdict}'
```

### GET /api/charter/export

One file of the Charter Dossier, generated on request by code (no model call) from the active charter or, with `version`, from
that version's snapshot ([docs/insights/charter-dossier.md](insights/charter-dossier.md)). The same charter version and store give
the same bytes.

**Query:** `format` = `md` | `bpmn` | `json` (required; validated before the store is read) · `version` (optional; defaults to the
active version).

**200** the file, not JSON, with `Content-Type` `text/markdown; charset=utf-8`, `application/xml; charset=utf-8` or
`application/json; charset=utf-8`, and:

- `Content-Disposition: attachment; filename="meridian-charter-v<version>.<format>"` (characters outside `[0-9A-Za-z.-]` in the
  version become `_`);
- `X-Meridian-Canonical-Sha256` (the charter's canonical hash), `X-Meridian-File-Sha256` (SHA-256 of this body) and
  `X-Meridian-Dossier-Stamp` (`draft` | `final`, from the Fineness Check);
- `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`.

**Errors** (JSON, standard shape): 400 `format must be "md", "bpmn" or "json"` (missing or unsupported) · 400 for an over-long
`version` · 404 `"Charter version … not found"`.

The BPMN is structurally checked by tests, not validated against the BPMN schema. None of the files is executable.

```bash
curl -s -OJ "$BASE/api/charter/export?format=md"
curl -s "$BASE/api/charter/export?format=json&version=1.0.0" | jq '{charterVersion, canonicalSha256, stamp}'
curl -sI "$BASE/api/charter/export?format=bpmn" | grep -i '^x-meridian'
```

### POST /api/charter/dossier/publish

Records that a named person took the three generated files of a charter version as its documents of record. The files are
regenerated on the server, never uploaded. One `charter.dossier.published` event is appended with the version, the canonical hash,
the stamp and each file's SHA-256 and byte count (no file content, no free text). Nothing else is written and the charter is not
changed. A draft (a Fineness check fails) can be published and is recorded as a draft.

**Body** (route-local, strict):

| Field | Type | Rules |
|---|---|---|
| `publishedBy` | string | **Required**, 1–120 |
| `version` | string | 1–32. Default: the active version |
| `canonicalSha256` | string | 64 lowercase hex: the canonical hash the publisher was shown. Publishing is refused (409) if the stored charter no longer matches it |
| `shown` | `{ stamp?: "draft" \| "final", files?: { format: "md" \| "bpmn" \| "json", sha256 }[] }` | What the publisher was shown beside the hash, each format at most once. Compared and discarded, never recorded: publishing is refused (409) if the dossier generated now has a different stamp or a different file hash |

The canonical hash covers the charter only. The stamp also depends on the Fineness Check, and the Markdown procedure prints the
routing in force, so both can change while the hash stays the same. A caller that showed a person the stamp and the file hashes
should send them; what is recorded is then what that person saw, or nothing. A request that states no expectation records whatever
is generated now. A top-level `stamp` or `manifest` is rejected as an unknown key: the recorded stamp and hashes are always
generated here.

**201** `{ "manifest": DossierManifest, "message": "Dossier for charter v… recorded on the audit ledger as FINAL|DRAFT (…). The ledger holds the file hashes, not the files." }`,
where `DossierManifest` is `{ charterVersion, canonicalSha256, stamp: "draft" | "final", files: { format, sha256, bytes }[] }`
([types](../src/core/types.ts)).

**Errors:** 400 (missing or blank `publishedBy`, an unknown key, a malformed hash, a repeated format in `shown.files`, wrong content
type, malformed JSON) · 404 `"Charter version … not found"` · 409 `"Charter version … no longer matches the hash that was reviewed;
…"` · 409 `"The dossier for charter version … is no longer the one that was reviewed (the stamp is now DRAFT; the .md file is
generated differently now); …"` · admin-guard errors (the guard runs before the body or the store is read).

```bash
curl -s -X POST "$BASE/api/charter/dossier/publish" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"publishedBy":"governance.lead"}' | jq '.manifest'
curl -s "$BASE/api/audit?limit=5" | jq '.events[] | select(.action == "charter.dossier.published") | .detail'
```

### GET /api/charter/fineness

The Fineness Check for the active charter, or with `?version=` for that version's snapshot
([docs/insights/fineness-and-hallmarks.md](insights/fineness-and-hallmarks.md)). Passing means the charter is well-formed, not that
it is correct. The integrity checks compare the active document with its version snapshot and with the ledger; for an older version
they do not apply and say so.

**200** `{ "activeVersion": string, "isActive": boolean, "report": FinenessReport, "questions": { [checkId]: string } }`, where
`FinenessReport` is `{ charterVersion, checks: FinenessCheck[], failed, warned, stamp: "draft" | "final" }` and `FinenessCheck` is
`{ id, group: "structure" | "controls" | "provenance" | "integrity", status: "pass" | "warn" | "fail", subjects: string[], detail }`
([types](../src/core/types.ts)). There is no score field. `stamp` is `final` when no check fails.

**Errors:** 400 for a `version` longer than 32 characters · 404 `"Charter version … not found"`.

```bash
curl -s "$BASE/api/charter/fineness" | jq '.report | {stamp, failed, warned, attention: [.checks[] | select(.status != "pass") | {id, status, subjects}]}'
```

### GET /api/charter/hallmarks

One provenance line per control of the active charter (or of `?version=`), and the Step Warrants. A `verifier` of `null` means
unattested: a seeded baseline control, or an amendment with no accepted resolution on file. `authority` is present only when the
control's reference is an entry of the regulatory registry ([`src/core/regulatory.ts`](../src/core/regulatory.ts)), which is a match
and not a legal verification.

**200** `{ "charterVersion": string, "activeVersion": string, "isActive": boolean, "hallmarks": Hallmark[], "warrants": StepWarrantRow[] }`,
where `Hallmark` is `{ controlId, node, origin: "baseline" | "amendment", amendmentId?, amendmentSource?, sourceId?, sinceVersion,
verifier: string | null, authority?: { ref, sourceUrl?, verification? }, evidenceClaims, enforcement: "replayed" | "declared_only" }`
([types](../src/core/types.ts)) and `StepWarrantRow` is `{ step, label, agent, warrant: "rule_automated" | "agent" | "agent_under_gate" | "human", tasks: string[], sideTasks: string[], basis }`
([`warrants.ts`](../src/insights/warrants.ts)). `sinceVersion` is `"unknown"` when a snapshot is missing.

**Errors:** 400 for a `version` longer than 32 characters · 404 `"Charter version … not found"`.

```bash
curl -s "$BASE/api/charter/hallmarks" | jq '{unattested: [.hallmarks[] | select(.verifier == null)] | length, declaredOnly: [.hallmarks[] | select(.enforcement == "declared_only") | .controlId], warrants: [.warrants[] | {step, warrant}]}'
```

## Process insights

Read models derived on every request from the claim store, the audit ledger and the active charter
([ADR 0013](adr/0013-insights-as-derived-read-models.md)). They write nothing and are never authoritative: the claim file and the
ledger are. Events are ordered by ledger sequence, never by timestamp. Rates are returned as counts (`{ hits, n }`); a caller should
add a percentage only from n = 30. Each response that summarizes claims carries `cohort` (the Proving Cohort marker, `{ "loaded":
false }` when none) so a client can label synthetic history ([ADR 0014](adr/0014-synthetic-proving-cohort.md)).

### GET /api/insights/cohort

The cohort marker and how many claims in the store are synthetic (`submission.scenario` starts with `cohort:`).

**200** `{ "cohort": CohortStatus, "claims": { "total", "synthetic", "live" } }`. `CohortStatus` is `{ loaded, generator?, seed?,
waves?, claims?, dayZero?, endsAt?, charterVersions?, plantedEffects?, crossClaimSignals?, routing?, notes? }`
([types](../src/core/types.ts)). A marker whose `notes` include `"error: seeding started and did not finish; …"` is the provisional
one written before seeding: the store holds part of a cohort.

```bash
curl -s "$BASE/api/insights/cohort" | jq '{loaded: .cohort.loaded, seed: .cohort.seed, claims, planted: .cohort.plantedEffects}'
```

### GET /api/insights/event-log

The Trace Register: one event per step-level ledger row (`step.started`, `step.completed`, `step.waiting`, `step.skipped`,
`step.failed`, `step.reopened`, `review.info_requested`), ordered by ledger sequence, one case per claim
([docs/insights/trace-register.md](insights/trace-register.md)). `?format=json` (the default; empty also means json) returns the
`EventLog`; `?format=xes` returns the same log as an XES document. Both are served as attachments (`meridian-trace-register.json` /
`meridian-trace-register.xes`) unless `?inline=1`. The format is validated before the store is read. The XES is structurally checked
by tests, not validated against the official schema.

**200** (`format=json`) `EventLog`: `{ "cases": TraceCase[], "events": TraceEvent[], "degradedCaseIds": string[] }`
([types](../src/core/types.ts)). A claim with no step rows in the ledger is rebuilt from `run.trace`, marked `ledgerBacked: false`
and listed in `degradedCaseIds`. · **200** (`format=xes`) `application/xml; charset=utf-8`, with `Cache-Control: no-store` and
`X-Content-Type-Options: nosniff` · **400** `"format must be \"json\" or \"xes\""` (issue path `format`)

```bash
curl -s "$BASE/api/insights/event-log?inline=1" | jq '{cases: (.cases | length), events: (.events | length), degraded: .degradedCaseIds}'
curl -s -o trace-register.xes "$BASE/api/insights/event-log?format=xes"
```

### GET /api/insights/paths

Worked Paths: execution variants and directly-follows counts computed from the Trace Register and set-compared with the active
charter's edges ([docs/insights/worked-paths.md](insights/worked-paths.md)). In a code-orchestrated run the graph mostly mirrors the
charter, so this is a conformance result rather than a discovery.

**200** `{ "charterVersion": string, "cohort": CohortStatus, "register": { cases, events, closedCases, ledgerBackedCases, degradedCases, synthetic: { hits, n }, charterVersions, firstAt?, lastAt? }, "paths": PathsReport }`,
where `PathsReport` is `{ caseCount, closedCaseCount, variants: PathVariant[], edges: FlowEdge[], untraversed: { from, to }[] }`
([types](../src/core/types.ts)). `register.charterVersions` is in semver order.

```bash
curl -s "$BASE/api/insights/paths" | jq '.paths | {caseCount, variants: [.variants[] | {key, cases, declared}], undeclared: [.edges[] | select(.declared | not)]}'
```

### GET /api/insights/dwell

Per-step dwell and rework computed from the Trace Register against the active charter
([docs/insights/dwell-and-rework.md](insights/dwell-and-rework.md)). Durations are milliseconds; medians and 90th percentiles are
nearest-rank (observed values, never interpolated). `dwell.gate.dwell` is **queue plus handling**: it runs from the claim entering
the review queue to the decision, and reviewer pick-up time is not recorded. `expectedMins` is a charter-authored target, not a
benchmark.

The frozen-clock rule is applied claim by claim. A claim whose automated completions all recorded 0 ms ran on a clock that did not
move, and its automated durations are left out of `processing`; a claim with at least one non-zero automated duration counts in
full, zeros included. When no claim has a measured automated duration the report says `clock: "frozen"` and `processing` is `null`
(not measured, which is not zero). In a store that mixes simulated history with live claims the report is `measured`,
`processing.n` can be far below `executions`, and `caveats` says how many completions are measured.

**200** `{ "charterVersion": string, "cohort": CohortStatus, "synthetic": { hits, n }, "dwell": DwellReport, "caveats": string[] }`,
where `DwellReport` is `{ clock: "measured" | "frozen", steps: StepDwell[], gate: { decided, open, dwell: DurationStat | null, infoLoops }, rework: { hits, n }, bottleneck: { step, basis } | null }`,
`StepDwell` is `{ step, agent, executions, processing: DurationStat | null, waitBefore: DurationStat | null, expectedMins, selfLoops, loops, reworkCases }`
and `DurationStat` is `{ n, medianMs, p90Ms, maxMs }` ([types](../src/core/types.ts)). `synthetic` is the share of Proving Cohort
claims.

```bash
curl -s "$BASE/api/insights/dwell" | jq '{clock: .dwell.clock, gate: .dwell.gate, rework: .dwell.rework, bottleneck: .dwell.bottleneck}'
```

### GET /api/insights/drivers

Deviation Drivers for one target. `?target=` is one of `any_deviation` (the default when absent or empty), `sent_to_human`,
`reviewer_override`, `sla_breach`, `rework`; case and surrounding spaces are ignored. The target is validated before the store is
read, and a repeated parameter is rejected.

Each row compares the claims with one attribute value against all other assessed claims. `inGroup` and `rest` are counts (`hits` of
`n`). `differencePts` is the difference of the two shares in percentage points; show it only when both sides have at least 30
claims. `support` is `"anecdotal"` when either side has fewer than 5 claims, otherwise `"indicative"`; neither is a significance
claim. Rows look at one attribute at a time and do not explain why the target happened. `drivers.asOf` is the moment open regulatory
clocks were evaluated at: the latest of the server clock, the end of the Proving Cohort's simulated clock and the last ledger event.

**200** `{ "charterVersion": string, "cohort": CohortStatus, "synthetic": { hits, n }, "label": string, "meaning": string, "assessedOver": string, "drivers": DriverAnalysis, "caveats": string[] }`,
where `DriverAnalysis` is `{ target, asOf, population: { hits, n }, notAssessed, compared: string[], constant: string[], excluded: { attribute, reason }[], rows: DriverRow[] }`
([`drivers.ts`](../src/insights/drivers.ts)) and `DriverRow` is `{ attribute, value, inGroup: { hits, n }, rest: { hits, n }, differencePts, support }`
([types](../src/core/types.ts)) · **400** `"target must be one of: any_deviation, sent_to_human, reviewer_override, sla_breach, rework"`
(issue path `target`; the rejected value is not echoed)

```bash
curl -s "$BASE/api/insights/drivers?target=sla_breach" | jq '{asOf: .drivers.asOf, population: .drivers.population, top: .drivers.rows[0]}'
```

## Sourcebook

Pasted documents, findings drafted from them by one LLM task with a rule-based simulation, verified in code, and filed one at a time
as proposed charter amendments ([docs/insights/sourcebook.md](insights/sourcebook.md),
[ADR 0015](adr/0015-sourcebook-grounded-drafting.md)). Text is pasted; there is no file upload. Nothing here changes the charter: a
filed finding is a proposal that a person must still accept through
[`POST /api/charter/amendments/[id]`](#post-apicharteramendmentsid). The audit events carry ids, hashes, codes and counts, never the
document text or a quotation.

### GET /api/sourcebook/sources

Source documents, oldest first (by `SRC` number).

**Query:** `include=text` (optional). It adds each document's full text and is **admin**-guarded: a pasted document may be an
internal memo or interview notes. Any other `include` value is 400, decided before the guard and the store.

**200** `{ "count": number, "sources": SourceSummary[] }`, where `SourceSummary` is
`{ id, title, kind, chars, sha256, addedBy, addedAt, synthetic }`. With `?include=text` each entry is the whole `SourceDocument`,
with `text`.

**Errors:** 400 `include must be "text" when given` · with `?include=text`, admin-guard errors.

```bash
curl -s "$BASE/api/sourcebook/sources" | jq '.sources[] | {id, title, kind, chars, sha: .sha256[0:12], synthetic}'
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/sourcebook/sources?include=text" | jq -r '.sources[0].text' | head -5
```

### POST /api/sourcebook/sources

Adds a pasted document (id `SRC-<nnn>`). Line endings are normalized and a leading byte-order mark is dropped; the text is then
hashed (SHA-256) and stored. Nothing is drafted and nothing in the charter changes. A document added here is never marked synthetic.
Appends `sourcebook.source.added` (id, hash, size, kind, synthetic; never the text).

**Body** (route-local, strict): `{ "title": string (1–120), "kind": "procedure" | "interview_notes" | "policy_memo" | "regulation_excerpt", "text": string (1–20,000 after line endings are normalised), "addedBy": string (1–120) }`.

**201** `{ "source": SourceSummary, "message": "Source SRC-003 added (1,634 characters, sha256 …). Nothing is drafted until you ask for it." }`

**Errors:** 400 (missing or blank field, unknown kind, text over 20,000 characters, unknown field, body not JSON or over 256 KiB) ·
admin-guard errors.

```bash
curl -s -X POST "$BASE/api/sourcebook/sources" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"Desk rules","kind":"procedure","text":"A second adjuster must sign off on any payout above $2,500.","addedBy":"process.analyst"}' | jq '.source.id'
```

### POST /api/sourcebook/samples

Adds the two shipped synthetic sample documents ([`samples.ts`](../src/insights/sourcebook/samples.ts)), marked `synthetic: true`.
Idempotent by content hash: a document already on file is returned as it is, and nothing is added twice.

**Body** (route-local, strict): `{ "addedBy": string (1–120) }`.

**200** `{ "sources": SourceSummary[], "message": "Sample sources on file: SRC-001, SRC-002. They are synthetic documents written for this repository." }`

**Errors:** 400 (missing or blank `addedBy`, unknown field) · admin-guard errors.

```bash
curl -s -X POST "$BASE/api/sourcebook/samples" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"addedBy":"process.analyst"}' | jq -r '.message'
```

### POST /api/sourcebook/sources/[id]/draft

Drafts findings from one document: one audited LLM task (`charter.draft_from_source`), made by a rule-based extractor when no model
is configured or the model call falls back, and verified in code either way. Stores one drafting run (id `DRF-<nnn>`) and appends
`llm.generate` and `sourcebook.draft.completed`. It changes nothing in the charter. A document whose text contains what reads like
instructions to a model is drafted all the same, with `injectionSuspected: true` and a note.

**Body** (route-local, strict): `{ "requestedBy": string (1–120) }`.

**201** `{ "run": DraftingRun, "message": "Drafting run DRF-001 from SRC-001: 11 findings kept (9 new, 2 already covered, 0 filed), 1 rejected by the checks; drafted by the rule-based extractor (simulated). Findings are drafts; nothing changed in the charter." }`

`DraftingRun` is `{ id, sourceId, sourceSha256, at, requestedBy, mode: "llm" | "simulated", fallbackReason?, charterVersion,
findings: SourceFinding[], rejected: { reason, count }[] (all six reasons, zeros included), injectionSuspected, notes: string[] }`.
`SourceFinding` is `{ id, kind, step: StepId | null, statement, quote, start, end, controlKind?, regulatoryRef?, status: "new" |
"already_covered" | "filed", coveredBy?, amendmentId? }` ([types](../src/core/types.ts)). `quote` is always `text.slice(start, end)`
of the stored document. The rejection reasons are `quote_not_found`, `ungrounded_number`, `unsafe_text`, `duplicate_in_run`,
`over_limit` and `invalid_step`.

**Errors:** 400 (missing or blank `requestedBy`, unknown field, an id over 64 characters) · 404 `"Source document … not found"` ·
409 `"Source document … no longer matches its recorded hash; …"` · admin-guard errors.

```bash
curl -s -X POST "$BASE/api/sourcebook/sources/SRC-001/draft" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"requestedBy":"process.analyst"}' | jq '{id: .run.id, mode: .run.mode, kept: (.run.findings | length), rejected: [.run.rejected[] | select(.count > 0)]}'
```

### GET /api/sourcebook/drafts

Drafting runs, newest first (by `DRF` number).

**Query:** `sourceId` (optional, at most 64 characters): only the runs of that source; an unknown source gives an empty list.
`include=text` (optional, **admin**): returns each finding whole. Without it, a finding carries its id, kind, step, offsets, status,
control kind, reference and the ids it is linked to, but neither its `quote` nor its `statement`: a quotation is a passage of the
pasted document word for word (up to 25 a run), so a run with its findings is most of the document. Any other `include` value is
400, decided before the guard and the store.

**200** `{ "count": number, "runs": DraftingRunSummary[] }` (findings without `quote` and `statement`), or with `?include=text`
`{ "count": number, "runs": DraftingRun[] }`.

**Errors:** 400 (`sourceId` over 64 characters; `include must be "text" when given`) · with `?include=text`, admin-guard errors.

```bash
curl -s "$BASE/api/sourcebook/drafts?sourceId=SRC-001" | jq '.runs[0].findings[] | {id, kind, step, status, coveredBy, amendmentId}'
```

### POST /api/sourcebook/drafts/[id]/findings/[findingId]/file

Files one verified **control** finding of status `new` as a **proposed** charter amendment of origin `sourcebook`, with id
`AMD-SRC.<STEP>-<nnn>`. The change is always a declared `add_control` whose control id is `CTRL-SRC-<source nnn>-<n>` (never an id
already in the charter or on file), and the amendment carries the document, run, finding, quotation and offsets as `provenance`.
Before filing, the quotation is checked again against the stored document and the statement is put through the text, number and
citation checks again. Appends `charter.amendment.created` with `origin: "sourcebook"`. Nothing is accepted here: a person decides
through [`POST /api/charter/amendments/[id]`](#post-apicharteramendmentsid). An accepted control is declared only: nothing evaluates
it until someone writes an evaluator.

**Body** (route-local, strict): `{ "proposedBy": string (1–120) }`.

**201** `{ "proposal": CharterAmendment, "message": "Filed F-1 of DRF-001 as AMD-SRC.INTAKE-001. It is a proposal: a person must still accept or reject it on the Process Charter page, and an accepted control is declared only." }`

**Errors:**

| Status | When |
|---|---|
| 400 | Missing or blank `proposedBy`; unknown field; an id over 64 characters; a finding that is an exception path or an open question; a finding that is already covered; a control finding with no step or control kind |
| 404 | Unknown drafting run, or a finding not in that run |
| 409 | The finding is already filed; the same passage is already proposed and awaiting a decision; a control in the active charter now covers it; the source document is gone or no longer matches the run; the stored finding no longer passes the checks it was kept under; the active charter has no such step |
| 401 / 403 / 503 | Admin guard |

```bash
curl -s -X POST "$BASE/api/sourcebook/drafts/DRF-001/findings/F-1/file" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"proposedBy":"process.analyst"}' | jq '{id: .proposal.id, status: .proposal.status, control: .proposal.change.control.id, from: .proposal.provenance.sourceId}'
```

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

**200** `{ "metrics": DashboardMetrics }`: `totalClaims`, `byStatus` (every `ClaimStatus`), `straightThroughRate`
(`straightThroughClaims` / `decidedClaims`; 0 when nothing is decided), `straightThroughClaims`, `decidedClaims`, `avgGradeScore`,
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
- `quality.decided` (`claims`, `straightThrough`, `straightThroughRate`) is the AI Operations Straight-through tile: a share of decided
  claims, the same figure as `/api/metrics`. `quality.routing.straightThroughRate` remains a share of routed claims (pre-decision grade).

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

Wipes all data: claims, the audit ledger (a new chain starts), the Calibration Log, charter versions, proving runs, Sourcebook
documents and drafting runs, the cohort marker, and every mock system. No body.

**200** `{ "message": "All data reset. The ledger starts a new chain." }`

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" "$BASE/api/demo/reset"
curl -s -X POST -H "Authorization: Bearer $TOKEN" "$BASE/api/demo/seed" | jq -r .message
```

### POST /api/demo/cohort

**Wipes all data**, then plays the seeded synthetic Proving Cohort through the real pipeline on a simulated clock
([docs/insights/proving-cohort.md](insights/proving-cohort.md), [ADR 0014](adr/0014-synthetic-proving-cohort.md)). The simulated
LLM, mock integrations and the default routing are forced for the run whatever the environment says. A full cohort (70 claims) takes
about a minute locally and may exceed a serverless time limit (`maxDuration = 300`); from a terminal, `npm run cohort` does the same.

**Body** (route-local, strict; all optional; an unknown key such as `wave` is rejected before anything is wiped):

| Field | Type | Notes |
|---|---|---|
| `seed` | integer 0 to 4,294,967,295 | Default 7 |
| `waves` | `1 \| 2` | Default 2. The day-13 threshold amendment needs two waves |
| `sample` | integer 1 to 35 | The first N builders of the canonical list per wave (tests and quick runs). The route accepts up to 1,000; the service refuses anything above the 35 builders with a 400 |

**201** `{ "message": "Loaded the Proving Cohort: 70 synthetic claims, … scripted reviews, … daily sweeps (seed 7). Ledger intact.", "result": CohortResult }`,
where `CohortResult` is `{ "status": CohortStatus, "claims", "reviews", "sweeps", "payoutReversals", "ledgerOk", "elapsedMs" }`
([types](../src/core/types.ts)). Seeding problems, if any, are in `result.status.notes` with the prefix `error: ` (at most 40 listed,
the rest counted in one closing note), and the message counts them.

**Errors:**

| Status | Body | When |
|---|---|---|
| 400 | `validation_error` | Invalid options or an unknown key. Nothing was changed |
| 409 | `conflict` | An integration is live, the data directory is `:memory:`, an offline runtime could not be forced, or another seeding is running. Nothing was changed |
| 500 | `{ "error": "Seeding the Proving Cohort failed part-way. …", "code": "cohort_seeding_failed", "errorId", "store": { "claims", "cohortMarker", "seedingUnfinished" } }` | A failure after the store was wiped. The cause stays opaque (an error id, never a message or a stack); `store` says what the store holds now. The seeder writes a provisional marker right after the wipe, so `seedingUnfinished: true` means the claims on file are labelled as part of a cohort |
| 401 / 403 / 503 | | Admin guard |

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"sample":12,"waves":1}' "$BASE/api/demo/cohort" | jq -r .message
```

## Ops (Vercel)

### GET /api/ops/check

Returns the latest stored ops report. If none exists, it runs a first one outside production; on a production deployment it returns
`report: null` and runs nothing, so an anonymous read writes no report and no `ops.check` event. `?fresh=1` (or any value other than
`0` or `false`) runs a new check, and is **admin**-guarded.

**200** `{ "report": OpsReport | null, "fresh": boolean }`. `OpsReport` = `{ id, at, checks: { name, status: "pass" | "warn" | "fail", detail }[], summary, mode, deployment? }`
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
| 200 | `{ "required": false, "message": "No admin token is configured — every action is allowed (POC mode)." }` | No `MERIDIAN_ADMIN_TOKEN`, in local POC mode (not a production deployment, every integration mocked) |
| 200 | `{ "required": false, "reason": "production", "message": "No admin token is configured, so there is no admin session to start: this deployment is read-only, and actions that change data are refused." }` | No token on a production deployment, including when integrations are also live |
| 200 | `{ "required": false, "reason": "live_integrations", "message": "No admin token is configured, so there is no admin session to start. Live integrations are enabled, so actions that change data are refused until MERIDIAN_ADMIN_TOKEN is set on this server; then sign in with it." }` | No token, live integrations, not a production deployment |
| 200 | `{ "required": true, "message": "Admin session started for 8 hours." }` with `Set-Cookie: meridian_admin=v1.<exp>.<mac>; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800[; Secure]` | Token matches. `Secure` is added when the request arrived over https (including `X-Forwarded-Proto`) |
| 401 | `{ "error": "That admin token is not valid.", "code": "unauthorized" }` | Wrong token |
| 400 | `validation_error` | Missing token, or not JSON |

`reason` is the same as in the admin guard's 503 `admin_token_not_configured` (`adminTokenRequiredReason`). With no token
configured the route answers before reading the body.

### DELETE /api/admin/session

Ends the session by clearing the cookie (`Max-Age=0`). **200** `{ "message": "Admin session ended." }`

---

*How this reference was checked:* every status code and body above was read from the route code. The example bodies were captured by
calling the real route handlers against the real runtime (simulated LLM, mock integrations, an isolated data directory). The Proving
Run, charter version, Dossier, Process insights and Sourcebook sections were checked against the route files and the service
functions they call (`src/insights/`, `src/agents/assayer/charter.ts`) on 2026-11-30, and their example messages against the
terminal demo's output (`npm run demo`); their bodies were not captured from a live server.
