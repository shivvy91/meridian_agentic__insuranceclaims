# Security policy

Meridian is a **proof of concept** that runs on synthetic data. It is not hardened for production use and must not
process real claimant data, real payments or real policyholder records without the production work listed under
[Known POC limitations](#known-poc-limitations).

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

- **Preferred:** use GitHub's private vulnerability reporting for this repository (**Security → Report a
  vulnerability**), if the maintainers have enabled it.
- **Otherwise:** email **`security@<maintainer-domain>`**. *(Placeholder: the repository owner replaces this with a
  monitored address before publishing.)*

Include the affected version or commit, the component (for example `src/core/ledger.ts` or
`src/app/api/webhooks/stripe/route.ts`), reproduction steps, and the impact you observed. Proof-of-concept code is
welcome. Please use only the synthetic data shipped in the repository, and never real credentials or personal data.

What to expect (best effort; this is a volunteer-maintained POC):

| Step | Target |
|---|---|
| Acknowledgment of your report | within 5 business days |
| Initial assessment and severity | within 10 business days |
| Fix or documented mitigation for confirmed issues | depends on severity; coordinated with you before any disclosure |

We are glad to credit reporters in the [CHANGELOG](CHANGELOG.md) unless you prefer to stay anonymous.

## Supported versions

| Version | Supported |
|---|---|
| 0.1.x (`main`) | ✅ security fixes |
| anything older | ❌ |

## Security design summary

The threat model, attack-by-attack controls and the adversarial test suite are documented in
[docs/SAFETY.md](docs/SAFETY.md). The AI-governance view is in [docs/AI_GOVERNANCE.md](docs/AI_GOVERNANCE.md).
In brief:

**Safe defaults**
- **Offline by default.** With no configuration, the LLM runs in deterministic simulation and every integration runs
  against an in-process mock. A live adapter needs **both** its credentials **and** an explicit opt-in in
  `MERIDIAN_LIVE_INTEGRATIONS` (`src/core/config.ts`).
- **Secrets stay out of logs and the ledger.** Integration status reports only the *names* of missing environment
  variables, never values. Live adapters redact API keys and bearer tokens from error messages
  (`src/integrations/stripe/`, `src/integrations/vercel/`).

**AI-specific controls**
- **Code owns the numbers.** Coverage, payout (`min(max(0, loss − deductible), limit)`, with special sub-limits), deadlines and routing are computed
  in code. Model output is schema-validated (structured outputs plus a second Zod `safeParse`), clamped, and limited:
  it can escalate approve to investigate, add risk signals, or deduct up to 15 grade points. It can never approve,
  deny, raise a grade, or set an amount.
- **Letters come from code.** The skeleton of every claimant letter is a code template. The model writes at most one
  opening paragraph, which is screened (no amounts, deadlines, identifiers, links or markup) and replaced by the
  template opening if it fails (`src/agents/comms/prompt.ts`).
- **Prompt-injection defenses.** Claimant-provided text is fenced as untrusted data in LLM prompts. Injection
  attempts raise a deterministic high-severity `PROMPT_INJECTION_ATTEMPT` signal, which forces human review, and
  model-written letter text passes an outbound screen (`src/core/guardrails.ts`). The adversarial tests are in
  `tests/redteam/`.
- **Audible fallback.** Refusals, timeouts and invalid output fall back to the simulation, and the reason is
  recorded in the audit ledger (`src/core/llm.ts`).

**Human gate**
- No claim is denied without a person, and a denial must cite a policy provision.
- Straight-through approval is limited to low-value, clean, low-risk claims. The review gate re-checks those limits
  independently of the grading agent (`src/core/hitl.ts`).

**Records**
- **Tamper-evident audit trail.** The ledger is append-only and SHA-256 hash-chained. `npm run ledger:verify`
  detects any edited, deleted or reordered event.
- **PII minimization.** On append, emails are masked, free-text fields are redacted, and strings are capped at 400
  characters (`sanitizeDetail` in `src/core/ledger.ts`).

**API and webhook surface**
- **Admin and cron routes.** Mutating routes require `MERIDIAN_ADMIN_TOKEN` (bearer or `meridian_admin` cookie,
  compared timing-safely) when it is set. `/api/cron/sla-sweep` requires `Authorization: Bearer $CRON_SECRET`, and
  production fails closed when no secret is configured (`src/agents/ops/cron-auth.ts`).
- **Stripe webhooks.** HMAC-SHA256 signature verification with timestamp tolerance and constant-time comparison.
  Events are rejected while Stripe is live and no webhook secret is set. Payout status transitions are monotonic, so
  replayed or reordered events cannot move a payout backwards (`src/integrations/stripe/webhook.ts`,
  `isAllowedPayoutTransition` in `src/core/runtime.ts`).
- **Injection and XSS.** Salesforce SOQL string literals are escaped and field names validated against an identifier
  pattern (`src/integrations/salesforce/soql.ts`). Letter HTML is rendered in the UI inside a sandboxed iframe
  (`sandbox=""`), with no scripts, no same-origin access and no forms.
- **Input limits.** Request bodies are capped at 256 KB (`src/app/api/_lib/http.ts`). FNOL narratives are capped at
  20,000 characters, and all input is Zod-validated (`src/core/claim-factory.ts`).

## Known POC limitations

These are known and accepted for a proof of concept. Reports that only restate them are welcome as discussion but are
not treated as vulnerabilities.

- **No real authentication or authorization.** There is an optional single admin token, no SSO and no role-based
  access. With no token configured, every route is open (local POC mode). Reviewer identity is a free-text handle.
- **Storage is a local JSON document store** (ephemeral `/tmp` on Vercel). It is unencrypted, with no retention
  policy. The hash chain shows tampering but cannot prevent it, and someone with write access to the store could
  rewrite the entire chain. Production needs WORM or object-lock storage with external anchoring of the head hash.
- **No rate limiting** or abuse protection on public routes, and no per-tenant isolation.
- **Model governance:** when `ANTHROPIC_MODEL` is unset, the model is auto-discovered, so it can change without a
  release. Pin it in any controlled deployment.
- **Integrations:** Stripe recipient onboarding is not implemented (a pre-onboarded sandbox recipient is used).
  Salesforce field names are best-effort and validated at runtime. Always set `MERIDIAN_EMAIL_REDIRECT_TO` when
  sending live email in a demo.
- **Regulatory logic** is illustrative and not legal advice. Non-model state profiles are flagged
  `needs_legal_review`.
