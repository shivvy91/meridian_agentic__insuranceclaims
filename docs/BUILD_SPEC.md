# Meridian — Build Spec (module contracts)

> **Historical document.** This is the original build spec the modules were implemented against in parallel. Behavior
> has since changed through independent review (see the commit history, `docs/adr/`, `docs/agents/`, `docs/SAFETY.md`,
> `docs/EVALS.md`). Where this spec and those disagree, the ADRs and agent cards describe the current system — e.g. the
> payout is now `min(max(0, loss − deductible), limit)` with special sub-limits, and the demo time-travels day by day.

Meridian is a proof-of-concept **agentic claims adjudication platform**: an orchestrator executes a governed
**Process Charter** in which AI agents and integration agents each own steps, a **Assayer agent** grades every
run against the charter, humans decide at a review gate, and every action lands in a **hash-chained audit ledger**.

> Meridian is an original, independent POC — no third-party product code, branding, or APIs are used. (Component names in this
> historical spec were later renamed: the grading agent is the **Assayer**, the governed process is the **Process Charter**, and the
> correction record is the **Calibration Log**.)

## 0. Ground rules for every module

- **Language/stack:** TypeScript (strict), Next.js 16 App Router, React 19, Zod 4, Vitest 3, Node ≥ 22. ESM. Path alias `@/` → `src/`.
- **Contracts are fixed.** Read and code against: `src/core/types.ts`, `src/core/agent.ts`, `src/core/integrations.ts`,
  `src/core/config.ts`, `src/core/db.ts`, `src/core/ledger.ts`, `src/core/llm.ts`, `src/core/regulatory.ts`,
  `src/core/service.ts`, `src/agents/registry.ts`, `src/integrations/index.ts`, `src/data/*`.
  Do **not** edit these files. If a contract is truly insufficient, work around it inside your module and say so in your final report.
- **Only write files inside the paths you own** (section 2). Never edit `package.json` (all deps are installed: `@anthropic-ai/sdk`, `zod`, `next`, `react`; dev: `vitest`, `tsx`, `typescript`). No new npm dependencies — use `fetch` for external REST APIs.
- **Offline by default.** Everything must run with no credentials: LLM → simulated, integrations → mock. Tests must never hit the network.
- **Money** is integer cents. **Time**: always use `ctx.now()` inside steps (never `new Date()` directly in step logic) so tests/time-travel work. ISO strings in records.
- **LLM usage** (AI agents only): call `ctx.llm.generate({ agent, task, system, prompt, schema, simulate, effort })`.
  - Output schemas must be structured-output friendly: `z.object/z.string/z.number/z.boolean/z.enum/z.array` only, every field required,
    no `.optional/.nullable/.default/.min/.max/.regex`, no unions/records. Use `""`, `0`, `[]` for "none" and map to domain types after.
  - `system` must be a stable string constant (no ids/timestamps — it is prompt-cached). Put claim facts in `prompt` as compact JSON.
  - `simulate` is a deterministic rules engine producing the same schema — it must be good enough that the POC demo is meaningful offline.
  - Clamp/validate LLM numeric output in code (scores to 0..1, cents ≥ 0, payout ≤ limit, etc.). Never trust the model for arithmetic that
    matters: compute payout math deterministically and let the LLM supply judgment/rationale.
  - Record mode on your output (`mode: result.mode`) and audit the call: `ctx.audit({ action: "llm.generate", category: "llm", mode: result.mode, detail: { task, model: result.model, fallbackReason: result.fallbackReason, usage: result.usage, latencyMs: result.latencyMs } })`.
- **Audit**: every meaningful action → `ctx.audit({...})` with a dotted action (`crm.claim.created`, `email.sent`, `payment.created`), the right
  `category`, `mode`, and `regulatoryRefs` where applicable (use constants from `MDL_902` in `src/core/regulatory.ts`). The ledger sanitizes PII,
  but don't put free-text bodies in `detail` anyway.
- **Step handlers** mutate `ctx.claim` (a draft) and return a `StepOutcome`. They must be **idempotent** on retry (check for existing results /
  external ids before creating things again). Throwing is allowed — the orchestrator converts exceptions into `failed`.
- **No secrets in logs or audit.** Never log API keys/tokens.
- **Tests** live in `tests/<module>/*.test.ts` (Vitest, `import { describe, it, expect } from "vitest"`). `tests/setup.ts` already isolates
  `MERIDIAN_DATA_DIR` per file and forces simulated/mock mode. Use `getDatabase(":memory:")` for unit tests where convenient.
  For a unit-test AgentContext, build one by hand (see §3.9 `makeTestContext` in `tests/helpers.ts`, owned by core-runtime — but you may
  construct your own minimal context inline if that file does not exist yet).
- **Style:** small pure functions, explicit types on exports, comments only where they add information (regulatory reasoning, non-obvious math).

## 1. Process (default Process Charter) and step semantics

`STEP_ORDER` (src/agents/registry.ts): `intake → crm_open → acknowledge → verify → grade → human_review → decision_notice → payment → crm_settle → compliance_close`.

| Step | Owner | Does | Sets on claim | Notes |
|---|---|---|---|---|
| intake | intake-agent (AI) | Extract structured claim from FNOL narrative + fields; resolve policy (number, else holder email/name); flag missing info | `intake`; `compliance` via `rebaseJurisdiction` once policy state known | completeness < 0.6 is allowed (flows on; HITL will request info) |
| crm_open | crm-agent | Upsert Account (holder), find/link InsurancePolicy, create Claim, ClaimParticipant (claimant), ClaimItem per damaged item | `crm.*` | idempotent via external id = claim.id |
| acknowledge | comms-agent (AI) | Send MDL-902 acknowledgment: claim number, adjuster contact, forms + instructions (§6D), what to expect | push `communications`; satisfy `ack_15d` | no email on file → record a dated claim-file notation instead (§6A) and still satisfy the clock |
| verify | verification-agent (AI) | Policy in force at loss date; coverage match by peril; limits/deductible; exclusions; doc checks; fraud/duplicate signals; reserve; recommendation | `verification`; call `markProofOfLoss` when `proofOfLossComplete` | payout = max(0, min(loss, limit) − deductible) |
| grade | assayer-agent | Conformance of trace vs map, six-dimension grade, routing decision | push `grades` (stage `pre_decision`, with `routing`) | routing rules §3.3 |
| human_review | core (HITL gate) | If routing = straight_through → auto-decide; else `waiting` until `recordHumanReview` | `review`, `decision`, status | see §3.1 |
| decision_notice | comms-agent | Written acceptance (amount) or denial citing the specific provision (§7A) | push `communications`; satisfy `decision_21d`; close `status_45d` | denial without provision → `failed` (control violation) |
| payment | payment-agent | If approved & payout > 0: ensure recipient, create outbound payment (idempotency key = `claim.id:payout:v1`), poll once; send payment confirmation | `payment`, status `paid` when posted | skipped on denial / $0 |
| crm_settle | crm-agent | Update Claim status; create ClaimCoverage (reserve/coverage); ClaimPaymentSummary when paid | `crm.*` | |
| compliance_close | compliance-agent (+ assayer final grade) | Evaluate all MDL-902 controls, verify ledger, attest, final grade | `compliance.findings`, `compliance.attestation`, push final grade, status `closed` | |

Claim status: `received` (created) → `in_progress` (running) → `awaiting_human` | `info_requested` → `approved` | `denied` → `paid` (posted payout) → `closed`. `failed` on step failure (retry via `advance`).

## 2. Module ownership & exported contracts

### 2.1 core-runtime — owns `src/core/{runtime,orchestrator,hitl,policy-repo,claim-factory,metrics}.ts`, `tests/helpers.ts`, `tests/core/**`, `tests/e2e/**`, `scripts/{demo,sla-sweep,verify-ledger}.ts`
- `src/core/runtime.ts`:
  - `export function createMeridian(opts?: { config?: Partial<AppConfig>; dataDir?: string; now?: () => Date }): MeridianService` — fresh instance (tests).
  - `export function getMeridian(): MeridianService` — process singleton (globalThis) built from `loadConfig()`; used by API routes/pages/scripts.
  - Wires: `loadConfig()` → `getDatabase(dataDir)` → `createLedger(db)` (ONE ledger per db — cache it alongside the db) → `createLlmClient(config)`
    wrapped so every call is audited? (No — agents audit their own LLM calls.) → `createIntegrations(config, db)` → policy repo → orchestrator.
  - Implements every `MeridianService` method. `agents()` returns `AGENT_ROSTER`. `integrationStatus()` reports anthropic/stripe/salesforce/email/vercel
    with mode + missing env names (never values). `metrics()` computes `DashboardMetrics`. `seedDemo()` submits each `DEMO_SCENARIOS[i].buildSubmission(now)`
    with autoAdvance. `reset()` wipes db (and re-seeds mock CRM policies lazily — see 2.5).
  - `slaSweep(asOf)`: for every claim without a communicated decision and not closed: `refreshClockStatuses(clocks, asOf)`; if the open `status_45d`
    clock is due within 3 days of `asOf` (or overdue) send `sendCommunication(ctx, "status_update", { reason })` from `@/agents/comms`; collect breaches;
    persist; audit `compliance.sla_sweep` (actor system "cron").
  - `applyPayoutUpdate(id, status, reason)`: find claim by `payment.outboundPaymentId`, update payment status; posted → claim status `paid` (if not closed);
    failed/returned → finding + status stays approved; audit `payment.status_changed`.
  - `runOpsCheck()` / `triggerDeployment()` / `listDeployments()` delegate to `@/agents/ops` (2.7).
  - `crmRecords(claimId)`: for each id in `claim.crm` (accountId → Account, policyId → InsurancePolicy, claimId → Claim, participantIds → ClaimParticipant, claimItemIds → ClaimItem,
    claimCoverageIds → ClaimCoverage, paymentSummaryId → ClaimPaymentSummary, caseId → Case) call `integrations.crm.findOne(sobject, { Id: id })`; return found records.
- `src/core/orchestrator.ts`: `export class Orchestrator { constructor(deps: OrchestratorDeps); advance(claimId: string): Promise<ClaimRecord> }`
  - Loads claim, iterates `STEP_ORDER`, skips `completed|skipped` steps, builds `AgentContext` per step (agent = handler.agent, `audit()` scoped to claim+step+agent),
    marks `running`, runs handler with try/catch, records `StepState` (attempts++, timestamps, mode, summary, error), appends to `run.trace`,
    audits `step.started` / `step.completed|waiting|skipped|failed` (category workflow), persists after **every** step, stops on `waiting`/`failed`.
  - Per-claim in-process mutex so concurrent `advance()` calls on the same claim serialize.
  - Sets claim.status: `in_progress` while running; `awaiting_human` on waiting (unless already `info_requested`); `failed` on failure.
  - Uses the active charter from `getActiveCharter(db)` (assayer) and stamps `run.charterVersion` at creation.
- `src/core/claim-factory.ts`: `export async function createClaimRecord(db, submission, map, now): Promise<ClaimRecord>` — id `CLM-<YYYY>-<6-digit seq>` via
  `db.nextSequence("claim")`, steps from `STEP_ORDER` all `pending` (agent from `STEP_HANDLERS`), `crm: { participantIds: [], claimItemIds: [], claimCoverageIds: [], warnings: [] }`,
  `compliance: initComplianceState({ notificationAt: submission.receivedAt, jurisdiction })` (jurisdiction from the policy if `submission.policyNumber` resolves).
  Validate submission with a Zod schema (non-empty narrative ≤ 20k chars, valid ISO receivedAt, etc.) and throw a typed `ValidationError` (exported) on bad input.
- `src/core/hitl.ts`:
  - `export const humanReviewStep: StepHandler` (agent `"human"`): reads latest `pre_decision` grade routing.
    straight_through → `review = { requestedAt, reasons: [], history: [], straightThrough: { at, reasons } }`, `decision = { outcome: "approved", payoutCents: verification.recommendedPayoutCents, decidedAt, decidedBy: { type: "system", id: "straight-through-policy" } }`, status `approved`, outcome completed (mode system).
    Otherwise: ensure `review` exists with reasons = routing reasons, return `waiting` (mode human). If `review.final` already exists (resume), apply it and complete.
  - `export async function applyHumanReview(deps, claim, input): Promise<ClaimRecord>` used by `recordHumanReview`: claim must be `awaiting_human|info_requested`
    else throw `ConflictError`. Validate: `deny` requires non-empty `denialProvision`; `adjust` requires `approvedPayoutCents` ≥ 0 and ≤ matched coverage limit;
    `request_info` requires non-empty `infoRequested`; reviewer non-empty. Push to `history`.
    `request_info` → `sendCommunication(ctx, "info_request", { infoRequested })`, status `info_requested`, stays waiting.
    approve/adjust/deny → set `review.final`, `decision` (approve: payout = approvedPayoutCents ?? recommended; deny: payout 0 + provision),
    status approved/denied, call `recordHumanDecision(ctx, finalReview)` from `@/agents/assayer` (calibration log + possible charter amendment),
    audit `review.decided` (category decision, actor human), mark the `human_review` step completed, then `orchestrator.advance()`.
  - Export `ValidationError`, `ConflictError`, `NotFoundError` classes from `src/core/errors.ts` (also owned by core-runtime) — API routes map them to 400/409/404.
- `src/core/policy-repo.ts`: `export function createPolicyRepository(): PolicyRepository` over `SAMPLE_POLICIES` (case-insensitive number match; holder email exact; name fuzzy).
- `src/core/metrics.ts`: pure `computeMetrics(claims, decisions, ledgerOk): DashboardMetrics`.
- `tests/helpers.ts`: `export function makeTestContext(overrides?): AgentContext` (in-memory db, simulated llm, mock integrations, sample policies, default charter, fixed clock) and
  `export function makeClaim(scenarioId): Promise<ClaimRecord>`.
- `scripts/demo.ts`: `npm run demo [-- --keep]` resets data (unless `--keep`), runs every scenario end-to-end, applies `scriptedReview`s, then runs `slaSweep(now + 46 days)`
  to show §7B status letters, verifies the ledger, and prints a clear summary table (claim, scenario, path, decision, payout, grade, SLA status, CRM ids, payout id). Exit 1 on ledger failure.
- `scripts/sla-sweep.ts` (`--as-of=YYYY-MM-DD`), `scripts/verify-ledger.ts`.
- E2E tests: every scenario reaches its `expectedPath` (straight-through closes & pays; deny writes denial letter citing the provision; request_info sends info letter
  and stays `info_requested`; ledger verifies; tampering with one stored audit event makes `verifyLedger()` fail).

### 2.2 intake-verification — owns `src/agents/intake/**`, `src/agents/verification/**`, `tests/agents/intake*.test.ts`, `tests/agents/verification*.test.ts`
- `src/agents/intake/index.ts`: `export const intakeStep: StepHandler` (agent `intake-agent`). LLM extraction with simulated fallback (regex/keyword extraction:
  money amounts, loss type keywords → normalized lossType, police report numbers, injuries, dates, items). Merge structured FNOL fields (they win over extraction).
  Resolve policy via `ctx.policies.get(number)` else `findByHolder`; set `intake.policyNumber`/`lineOfBusiness`; call `rebaseJurisdiction(ctx.claim.compliance, policy.state)`.
  `missingInformation` must list concrete gaps (no policy, no loss date, no estimate, no police report for theft, no photos for physical damage, no proof of loss).
- `src/agents/verification/index.ts`: `export const verifyStep: StepHandler` (agent `verification-agent`). Deterministic rules in `rules.ts` compute the facts
  (policy found/in force at loss date, coverage by peril, exclusions by trigger keywords in narrative, deductible/limit math, document checks, fraud signals:
  loss within 30 days of inception, theft without police report, ≥2 prior same-type claims in 24 months, no forced entry on theft, high value without receipts,
  loss date after notification, amount mismatch between narrative and declared estimate, duplicate open claim (same policy + loss date + loss type in db));
  the LLM adds judgment (recommendation, rationale, extra signals) but **code computes payout/coverage math**. Recommendation: not covered / not in force → `deny`
  (with `exclusionsTriggered` or a policy-period provision); fraudScore ≥ 0.5 or high-severity signal → `investigate`; else `approve`.
  `proofOfLossComplete` = proof_of_loss attachment present OR (estimate + photo for physical damage). If true → `markProofOfLoss(ctx.claim.compliance, ctx.now().toISOString())`.
- Unit tests for rules (coverage math, in-force check, each fraud signal, exclusion trigger), and both steps against the demo scenarios.

### 2.3 assayer — owns `src/agents/assayer/**`, `tests/agents/assayer*.test.ts`
- `charter.ts`: `export const DEFAULT_PROCESS_CHARTER: ProcessCharter` (version "1.0.0", 10 nodes matching STEP_ORDER with lanes, descriptions, controls with MDL-902 refs:
  e.g. CTRL-ACK-15D (sla, §6A), CTRL-FORMS-6D (evidence, §6D), CTRL-POL-INFORCE (precondition), CTRL-FOUR-EYES-HIGH-VALUE (four_eyes: > auto-approve limit needs human),
  CTRL-DENIAL-PROVISION (evidence, §7A), CTRL-DECISION-21D (sla, §7A), CTRL-STATUS-45D (sla, §7B), CTRL-PAY-AFTER-DECISION (segregation_of_duties: payment only after decision),
  CTRL-FILE-RECONSTRUCTABLE (evidence, §4)); edges incl. conditional (`decision_notice → payment` "decision = approved", `decision_notice → crm_settle` "decision = denied").
  `export async function getActiveCharter(db: Database): Promise<ProcessCharter>` (stored in `charters` collection id "active"; seeds DEFAULT if absent).
  `export async function resolveAmendment(db, ledger, id, status, reviewer, now): Promise<CharterAmendment>` — accepted → apply `change` to the active charter
  (supported change kinds: `{ kind: "add_control", node, control }`, `{ kind: "adjust_threshold", key, from, to }`), bump minor version, append changelog, audit `charter.amendment.resolved` + `charter.version.bumped`.
- `conformance.ts`: `export function checkConformance(claim: ClaimRecord, map: ProcessCharter, asOf: Date, upTo?: StepId): ConformanceDeviation[]` — token-replay style over `run.trace`
  vs `STEP_ORDER`/edges: missing steps (before `upTo`), out-of-order, unexpected repeats (rework), control violations (e.g. payment without decision, denial without provision,
  high value straight-through, ack missing), SLA breaches from `compliance.clocks`.
- `grading.ts`: `export async function gradeClaim(ctx: AgentContext, stage: "pre_decision" | "final"): Promise<GradeReport>` — computes the six dimensions
  (weights: conformance .25, timeliness .15, data_quality .15, decision_quality .20, compliance .15, explainability .10), per-agent scores, letter (A ≥ 90, B ≥ 80, C ≥ 70, D ≥ 60, else F),
  routing (pre_decision only): `human_review` if routing.mode = always_human, recommendation ≠ approve, payout > autoApproveLimitCents, score < minGradeScore,
  fraudScore > maxFraudScore, any critical deviation, or intake.missingInformation non-empty; else `straight_through`. Reasons must be specific strings.
  The LLM (optional) writes `narrative` + `recommendations` and can lower (never raise) `decision_quality` / `explainability` within ±15 points of the rules score. Pushes onto `ctx.claim.grades`, audits `grading.completed` (category grading).
- `calibration-log.ts`: `export async function recordHumanDecision(ctx: AgentContext, review: HumanReviewInput & { decidedAt: string }): Promise<{ entry: CalibrationEntry; proposal?: CharterAmendment }>`
  — compare agent recommendation (verification + latest grade) vs human; store entry in `decisions`; when the human disagrees (deny vs approve, or |payout delta| > 5%),
  create/merge a `CharterAmendment` (source human_correction) keyed by `reasonCode` (merge evidence claim ids for repeats), e.g. BETTERMENT_REMOVED → `add_control` on `verify`
  "Detect betterment in estimates"; DUTIES_AFTER_LOSS → `adjust_threshold` on fraud routing. Audit `calibration.recorded`.
- `overlay.ts`: `export interface CharterOverlay { nodes: { id: StepId; status: StepStatus | "not_reached"; deviations: ConformanceDeviation[]; mode?: ExecutionMode }[]; edges: { from: StepId; to: StepId; traversed: boolean; condition?: string }[] }`
  and `export function buildCharterOverlay(claim: ClaimRecord, map: ProcessCharter): CharterOverlay`.
  Also `export function aggregateConformance(claims: ClaimRecord[], map: ProcessCharter): { step: StepId; deviations: number; avgDurationMins: number | null; executions: number }[]` for the heatmap.
- `index.ts`: re-export the above and `export const gradeStep: StepHandler` (agent `assayer-agent`, stage pre_decision, upTo "grade").

### 2.4 payment — owns `src/integrations/stripe/**`, `src/agents/payment/**`, `src/app/api/webhooks/stripe/route.ts`, `tests/integrations/stripe*.test.ts`, `tests/agents/payment*.test.ts`
- `src/integrations/stripe/index.ts`: `export function createPaymentRail(config: AppConfig, db: Database): PaymentRail`.
- Mock (`mock.ts`): simulates Stripe **Global Payouts v2** objects persisted in `stripe_objects`: recipient Account (`acct_mock_…`, recipient configuration),
  payout method (`usba_mock_…`), OutboundPayment (`obp_mock_…`) with lifecycle `processing → posted` (on the first `getPayout` after creation); idempotency-key replay returns the
  same OutboundPayment; amounts must be > 0 integer cents. Deterministic failure hook: recipient email containing `+fail` → payout `failed` with `failureReason`.
- Live (`live.ts`): `fetch` to `https://api.stripe.com` with `Authorization: Bearer <secret>`, `Stripe-Version: <config.stripe.apiVersion>` (required in live mode — throw a clear error if missing),
  `Idempotency-Key`, JSON bodies for v2. `createPayout` → `POST /v2/money_management/outbound_payments` with
  `{ from: { financial_account: <STRIPE_FINANCIAL_ACCOUNT_ID>, currency: "usd" }, to: { recipient, payout_method, currency: "usd" }, amount: { value, currency: "usd" }, description }`.
  `getPayout` → `GET /v2/money_management/outbound_payments/{id}`. `ensureRecipient`: use `STRIPE_DEFAULT_RECIPIENT_ID`/`STRIPE_DEFAULT_PAYOUT_METHOD_ID` when set (sandbox demo);
  otherwise throw an explicit "recipient onboarding not implemented in POC — create a v2 Account with recipient configuration + payout method (Outbound Setup Intents) and set STRIPE_DEFAULT_*"
  error. Map Stripe status strings to `PayoutStatus` defensively. Never log the key.
- `webhook.ts`: `export function verifyStripeSignature(payload: string, header: string | null, secret: string, toleranceSec = 300, nowSec?: number): boolean` — parse `t=` and `v1=` from
  `Stripe-Signature`, HMAC-SHA256 of `${t}.${payload}`, constant-time compare (`timingSafeEqual`), timestamp tolerance. `export function parseOutboundPaymentEvent(body: unknown): { outboundPaymentId: string; status: PayoutStatus; failureReason?: string } | null`
  — accept event types like `v2.money_management.outbound_payment.{posted,failed,returned,canceled,updated}` (thin events carry `related_object.id`; snapshot events carry `data.object`); unknown → null.
- Route `src/app/api/webhooks/stripe/route.ts` (POST, `runtime = "nodejs"`): raw body via `await req.text()`, verify with `config.stripe.webhookSecret` (if no secret configured: accept only when
  `!config.stripe.live` — mock/dev mode — and say so in the response), parse, `getMeridian().applyPayoutUpdate(...)`, return 200 JSON; 400 on bad signature.
- `src/agents/payment/index.ts`: `export const paymentStep: StepHandler` (agent `payment-agent`): skip unless `decision.outcome === "approved"` and payout > 0; idempotent (existing payment → re-poll only);
  `ensureRecipient` (claimant from intake/policy), `createPayout` (idempotency key `${claim.id}:payout:v1`, statement descriptor `MERIDIAN CLM`), `getPayout` once; set `claim.payment`; posted → status `paid`;
  then `sendCommunication(ctx, "payment_confirmation")` from `@/agents/comms` (only once). failed → step `failed` with reason (and a compliance finding). Audit `payment.recipient.ensured`, `payment.created`, `payment.status`.

### 2.5 crm (Salesforce FSC) — owns `src/integrations/salesforce/**`, `src/agents/crm/**`, `tests/integrations/salesforce*.test.ts`, `tests/agents/crm*.test.ts`
- `src/integrations/salesforce/index.ts`: `export function createCrmClient(config: AppConfig, db: Database): CrmClient`.
- `field-map.ts`: the intended FSC field mapping per sObject (Account, InsurancePolicy, Claim, ClaimParticipant, ClaimItem, ClaimCoverage, ClaimPaymentSummary, Case).
  Field API names are **best-effort and unverified against a live org** — the live adapter calls describe and drops fields the org does not expose (reported in `droppedFields` → `crm.warnings`).
  Use a configurable external id field (`config.salesforce.externalIdField`, default `Meridian_External_Id__c`) for idempotent upserts. Comment clearly which names need org verification.
- Mock (`mock.ts`): an in-process FSC org in `sf_records` with realistic 18-char-style ids per object prefix (e.g. Account `001…`, Claim `0Zu…` style — just make them look plausible and unique),
  `describeFields` returning the field-charter's fields (+ standard Id/Name), upsert-by-external-id semantics, `findOne` equality match (the key `Id` matches the record id), and seeding of `InsurancePolicy` records from `SAMPLE_POLICIES` on first use.
- Live (`live.ts`): OAuth 2.0 client-credentials token from `POST {instanceUrl}/services/oauth2/token` (form-encoded `grant_type=client_credentials&client_id&client_secret`), cached until expiry;
  REST `{instanceUrl}/services/data/{apiVersion}/sobjects/{Obj}` create (POST) / update (PATCH `/{id}`) / upsert (PATCH `/{Obj}/{extField}/{extId}`) / describe (GET `/{Obj}/describe`, cache createable/updateable field names);
  `findOne` via `/query?q=` SOQL with **escaped string literals** (backslash and single quote) and field names validated against `^[A-Za-z_][A-Za-z0-9_]*$` (prevent SOQL injection). Parse Salesforce error arrays into readable errors.
- `src/agents/crm/index.ts`: `export const crmOpenStep: StepHandler`, `export const crmSettleStep: StepHandler` (agent `crm-agent`) per §1; store ids in `claim.crm`; merge dropped-field warnings;
  audit `crm.account.upserted`, `crm.policy.linked`, `crm.claim.created`, `crm.participant.created`, `crm.items.created`, `crm.claim.updated`, `crm.coverage.created`, `crm.payment_summary.created`.
  Claim Status mapping: approved → "Approved", denied → "Denied", paid → "Paid", awaiting review → "Under Review" (document as illustrative picklist values).

### 2.6 comms + compliance — owns `src/integrations/email/**`, `src/agents/comms/**`, `src/agents/compliance/**`, `tests/integrations/email*.test.ts`, `tests/agents/comms*.test.ts`, `tests/agents/compliance*.test.ts`
- `src/integrations/email/index.ts`: `export function createEmailSender(config: AppConfig, db: Database): EmailSender`. Mock = local outbox (`outbox` collection; provider "outbox").
  Live = Resend REST (`POST https://api.resend.com/emails`, Bearer key, JSON `{ from, to: [to], subject, html, text, reply_to }`), honoring `config.email.redirectAllTo` (and prefix subject with `[redirected from …]`).
- `src/agents/comms/templates.ts`: pure letter builders for every `CommunicationKind` returning `{ subject, text, html, regulatoryRefs }`. Letters must be genuinely good, plain-language,
  and regulation-aware:
  - **acknowledgment** (§6A, §6D): claim number, date notice received, policy number (masked except last 4), loss summary, assigned adjuster/desk + phone/email/hours,
    enclosed/linked forms (proof of loss form), instructions & documents needed (derived from `intake.missingInformation`), what happens next and the 21-day decision standard after
    proofs of loss, how to reach the insurer; a fraud warning line is optional. Include insurer name/NAIC code/address from `config.insurer`.
  - **info_request** (§6D, §7B): itemized list of what is needed and why; how to submit.
  - **status_update** (§7B): reasons more time is needed; next status letter no later than 45 days.
  - **decision_acceptance** (§7A): approved amount, breakdown (loss, limit, deductible), payment method/timing.
  - **decision_denial** (§7A): written denial **quoting the specific policy provision/condition/exclusion relied on**, facts relied on, right to submit additional information,
    and a generic notice that the claimant may contact their state insurance department (do not invent department phone numbers).
  - **payment_confirmation**: amount, payout reference, expected arrival.
  HTML: simple, inline-styled, accessible (no external assets). Always also produce text.
- `src/agents/comms/index.ts`:
  - `export async function sendCommunication(ctx: AgentContext, kind: CommunicationKind, opts?: { infoRequested?: string[]; reason?: string }): Promise<CommunicationRecord>` —
    builds the letter (template; if llm mode, the LLM may write a short personalized summary paragraph that is inserted into the template — the regulatory skeleton always comes from code),
    sends via `ctx.integrations.email` (to = claimant email from intake/submission/policy; if none → no send, create a `CommunicationRecord` with provider "claim-file-notation" and `to: "(no email on file)"`),
    pushes to `ctx.claim.communications`, updates clocks: acknowledgment → `satisfyClock(..., "ack_15d", at)`; decision letters → `satisfyClock(..., "decision_21d", at)` (open the clock first via `markProofOfLoss` if absent) and `closeClock(..., "status_45d")`;
    status_update → `rearmStatusClock`. Audit `email.sent` / `claim_file.notation` with `regulatoryRefs`.
  - `export const acknowledgeStep: StepHandler` (agent `comms-agent`) — idempotent (skip if an acknowledgment already exists).
  - `export const decisionNoticeStep: StepHandler` — requires `claim.decision`; denial without `decision.provision` → `failed` with control violation CTRL-DENIAL-PROVISION; idempotent.
- `src/agents/compliance/index.ts`:
  - `export function evaluateCompliance(claim: ClaimRecord, asOf: Date): ComplianceFinding[]` — ack sent & on time, decision on time vs 21-day clock, denial cites provision,
    status letters cadence, every completed step has audit evidence (pass the step list), payment only after decision, high-value approvals had a human (four-eyes).
  - `export const complianceCloseStep: StepHandler` (agent `compliance-agent`): refresh clocks, `evaluateCompliance`, `ctx.ledger.verify()`, set `compliance.findings` and
    `compliance.attestation = { at, by: "compliance-agent", ledgerHeadHash, eventCount, passed: no critical findings && ledger ok }`, call `gradeClaim(ctx, "final")` from `@/agents/assayer`,
    set status `closed`, audit `compliance.attested` (refs §4).
  - `export function buildAuditPack(claim: ClaimRecord, events: AuditEvent[], verification: LedgerVerification): Record<string, unknown>` — examiner-ready export (claim file timeline, letters metadata, clocks, findings, chain proof).

### 2.7 ops (Vercel) — owns `src/integrations/vercel/**`, `src/agents/ops/**`, `src/app/api/cron/**`, `src/app/api/ops/**`, `vercel.json`, `docs/DEPLOY_VERCEL.md`, `.github/workflows/ci.yml`, `tests/integrations/vercel*.test.ts`, `tests/agents/ops*.test.ts`
- `src/integrations/vercel/index.ts`: `export function createDeployClient(config: AppConfig, db: Database): DeployClient`. Mock simulates deployments in `deployments`
  (QUEUED → BUILDING → READY over successive `getDeployment` calls; url `meridian-claims-<hash>.vercel.app` marked as mock). Live: `POST https://api.vercel.com/v13/deployments?teamId=` with
  `{ name: projectName, project: projectId, target, gitSource: { type: "github", repo, ref, org } }` (derive org/repo from `VERCEL_GIT_REPO` "owner/repo"), `GET /v13/deployments/{id}`, `GET /v6/deployments?projectId=&limit=`. Bearer token; never log it.
- `src/agents/ops/index.ts`: `export interface OpsDeps { config: AppConfig; db: Database; ledger: AuditLedger; integrations: Integrations; listClaims: () => Promise<ClaimRecord[]>; now: () => Date }`,
  `export async function runOpsCheck(deps: OpsDeps): Promise<OpsReport>` (checks: ledger integrity, data dir writable, each integration mode, LLM mode, SLA backlog (open breached clocks),
  stuck claims (in_progress/failed), Vercel env sanity (VERCEL, CRON_SECRET set when on Vercel)); stores report in `ops_reports`; audits `ops.check` (actor ops-agent).
  `export async function triggerDeployment(deps, target, reason): Promise<DeploymentRecord>` — production requires the latest ops check to have no `fail` (else throw); audits `ops.deploy.triggered`.
  `export async function listDeployments(deps): Promise<DeploymentRecord[]>`.
- `vercel.json`: framework nextjs; cron `{ "path": "/api/cron/sla-sweep", "schedule": "0 13 * * *" }` (daily — Hobby-plan compatible).
- `src/app/api/cron/sla-sweep/route.ts` (GET): require `Authorization: Bearer ${CRON_SECRET}` when `CRON_SECRET` is set (Vercel Cron sends it); if not set, allow only outside production
  (`process.env.VERCEL_ENV !== "production"`). Calls `getMeridian().slaSweep()`; returns JSON. `export const dynamic = "force-dynamic"`.
- `src/app/api/ops/check/route.ts` (GET/POST), `src/app/api/ops/deploy/route.ts` (POST `{ target, reason }`, admin-guarded via `requireAdmin` from `@/app/api/_lib/http` — owned by UI; import it),
  `src/app/api/ops/deployments/route.ts` (GET).
- `.github/workflows/ci.yml`: Node 22, `npm ci`, `npm run typecheck`, `npm test`, `npm run build`.
- `docs/DEPLOY_VERCEL.md`: step-by-step deploy (import repo, env vars table, cron, CRON_SECRET, /tmp ephemerality caveat → use Postgres/KV in production, webhook URL for Stripe).

### 2.8 dashboard UI — owns `src/app/**` (except `api/webhooks/**`, `api/cron/**`, `api/ops/**`), `src/components/**`, `tests/ui/**`
- `src/app/api/_lib/http.ts`: `export function json(data, init?)`, `export function handleError(err): Response` (maps `ValidationError` 400 / `NotFoundError` 404 / `ConflictError` 409 / else 500 without leaking stack),
  `export function requireAdmin(req: Request): Response | null` (if `MERIDIAN_ADMIN_TOKEN` set: require `Authorization: Bearer` or cookie `meridian_admin`; else allow — POC mode), `export async function readJson<T>(req, schema)`.
- API routes (all `runtime = "nodejs"`, `dynamic = "force-dynamic"`; Next 16: `ctx.params` is a **Promise** — `const { id } = await ctx.params`):
  `GET/POST /api/claims` (POST validates FnolSubmission with Zod; `receivedAt` defaults to now), `GET /api/claims/[id]`, `POST /api/claims/[id]/advance`, `POST /api/claims/[id]/review`,
  `GET /api/claims/[id]/audit-pack` (uses `buildAuditPack`), `GET /api/review-queue`, `GET /api/audit` (`?claimId=&limit=`), `GET /api/audit/verify`, `GET /api/charter`,
  `POST /api/charter/amendments/[id]` (`{ status, reviewer }`), `GET /api/calibration`, `GET /api/communications` (`?claimId=`), `GET /api/integrations`, `GET /api/metrics`,
  `POST /api/sla-sweep` (`{ asOf? }`, admin), `POST /api/demo/seed`, `POST /api/demo/reset` (admin). Mutating routes call `requireAdmin`.
- Pages (server components reading `getMeridian()` directly; `export const dynamic = "force-dynamic"`; client components for interactions that call the API then `router.refresh()`):
  - `/` **Command Center**: KPI tiles (claims, straight-through rate, avg grade, human–agent agreement, SLA met rate, total paid, ledger integrity), agent roster cards
    (name, kind, role, mode badge simulated/llm/mock/live, steps), live activity feed (latest audit events), "Load demo claims" + "Reset" buttons.
  - `/claims` list (status chips, grade letter, SLA countdown, amount) + `/claims/new` FNOL form (prefill from a scenario picker).
  - `/claims/[id]` **Claim file**: header (status, policy, claimant, amounts), the run as a horizontal stepper with per-step agent, mode, duration, summary; **Charter overlay**
    (SVG process charter with traversed path & deviations) via `buildCharterOverlay`; panels: Intake, Verification (coverage math, fraud signals, doc checks), Assayer grades
    (dimension bars, deviations, routing reasons, narrative), **Human review panel** (when awaiting: approve / adjust amount / deny with required provision / request info with checklist),
    Communications (rendered letter HTML in a sandboxed `<iframe srcDoc>` with `sandbox=""`), Payment (Stripe ids, status), Salesforce FSC records (object, id, key fields),
    Compliance (clocks with countdown/met/breached, findings, attestation), and the claim's audit events with hashes; "Download audit pack".
  - `/review` **Human-in-the-loop queue**: waiting claims sorted by SLA urgency, reasons, quick-open.
  - `/charter` **Assayer**: full Process Charter SVG (lanes as swimlanes, nodes with controls, edges with conditions), conformance heatmap (`aggregateConformance`),
    Calibration Log table (agent vs human, agreed?), Charter amendments with accept/reject, charter changelog/version.
  - `/audit` **Audit ledger**: chain verification banner (ok/broken + head hash), filterable event table (claim, actor, action, category, mode, refs, hash prefix).
  - `/integrations` **Integrations & Ops**: each integration's mode/config status/missing env, LLM mode + model, Vercel deployments + "Run ops check" + "Deploy preview",
    "Run SLA sweep" with optional as-of date (time-travel demo).
  - `/regulatory` short page explaining the MDL-902 controls implemented, the profiles from `REGULATORY_PROFILES` (with `verification` flag), and the not-legal-advice disclaimer.
- Design: polished, enterprise, dark-sidebar layout; CSS in `src/app/globals.css` with CSS variables (light + dark via `prefers-color-scheme`), no CSS framework, no external fonts/CDNs;
  responsive down to 375px; accessible (labels, focus rings, contrast, `aria-live` for action results). Reusable components in `src/components/` (Badge, Card, KpiTile, StepRail, CharterCanvas,
  DimensionBars, EventTable, ClockList, JsonDetails, ActionButton).
- Format money with `Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })`; dates in a readable form; relative SLA countdowns.

## 3. Shared semantics

### 3.1 HITL decisions
`approve` (payout = recommended), `adjust` (payout = reviewer amount), `deny` (requires provision), `request_info` (sends info letter; stays waiting). Every final decision
is compared with the agent recommendation in the Calibration Log.

### 3.2 Idempotency keys
Payout: `${claimId}:payout:v1`. CRM external id: claim id (Claim), `${claimId}:participant:claimant`, `${claimId}:item:${n}`, policy number (InsurancePolicy), holder email (Account).

### 3.3 Routing (assayer pre-decision)
See §2.3. Defaults: `autoApproveLimitCents = 500000` ($5,000), `minGradeScore = 85`, `maxFraudScore = 0.25`, mode `risk_based`.

### 3.4 Demo expectations (`src/data/scenarios.ts`)
- clean-auto → straight-through; payout = $3,180 − $500 deductible = $2,680.00; closed & paid.
- water-damage-home → human (payout $17,500 > limit); scripted adjust $16,200; paid; calibration-log disagreement → proposal BETTERMENT_REMOVED.
- suspicious-theft → investigate (early loss after inception, no police report, prior thefts, no forced entry, no receipts); scripted deny citing Duties After Loss.
- lapsed-policy → deny recommendation (not in force at loss); scripted deny citing Policy Period.
- incomplete-renters → missing policy number & loss date; policy resolved by holder email; human request_info; stays info_requested; §7B status letter in the 46-day sweep.
