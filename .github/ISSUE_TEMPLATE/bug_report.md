---
name: Bug report
about: Something in Meridian behaves differently from what the code, docs or tests say it should
title: "fix: <short description>"
labels: bug
assignees: ""
---

<!--
Security issue? Do NOT file it here. Follow SECURITY.md (private reporting).
Use synthetic data only. Never paste real claimant data, real policy numbers, or credentials.
-->

## What happened

A clear description of the bug.

## What you expected

What should have happened instead. Link the doc, test or code comment that describes it, if any.

## Steps to reproduce

1. Configuration (e.g. `MERIDIAN_DATA_DIR=/tmp/meridian-bug npm run demo`, or the env vars you set — names only, never values)
2. Scenario or input (scenario id from `src/data/scenarios.ts`, or a minimal FNOL JSON)
3. Command, page or API route (e.g. `POST /api/claims/:id/review`)
4. What you saw

## Evidence

- Claim id(s) and the step that misbehaved (e.g. `verify`, `human_review`, `payment`)
- Relevant audit events (`GET /api/audit?claimId=…`), with action, step, mode and `fallbackReason` if it was an LLM call
- `npm run ledger:verify` output, if this concerns the audit trail
- Error output or stack trace

```text
paste here
```

## Environment

- Commit / version:
- Node.js version (`node -v`):
- LLM mode: `simulated` / `llm`
- Live integrations (`MERIDIAN_LIVE_INTEGRATIONS`): none / stripe / salesforce / email / vercel
- Where it runs: local `npm run dev` / `npm run demo` / Vercel

## Impact

- [ ] Wrong payout, coverage or routing decision
- [ ] Regulatory clock, letter or citation wrong (MDL-902)
- [ ] Audit ledger or audit pack wrong
- [ ] Integration (Stripe / Salesforce / email / Vercel)
- [ ] Dashboard / API only
- [ ] Docs or tests disagree with the code
