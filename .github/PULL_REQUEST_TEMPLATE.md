## Summary

<!-- What changes and why. Link the issue (Fixes #123) and any ADR. -->

## Type of change

- [ ] Bug fix
- [ ] Feature (agent, step, control, integration, page, API)
- [ ] Regulatory logic (MDL-902 clocks, profiles, letters)
- [ ] Governance / model authority / routing policy
- [ ] Docs only
- [ ] Tooling / CI / dependencies

## Checklist

- [ ] **Typecheck:** `npm run typecheck` reports no errors
- [ ] **Tests:** `npm test` is green; new behavior and every bug fix have a test (offline — no network calls)
- [ ] **Eval gate:** `npm run eval:ci` passes; any metric movement is explained below and no threshold was lowered to make this pass
- [ ] `npm run demo` still completes and verifies the ledger (for changes touching agents, orchestration, or the ledger)
- [ ] **Docs** updated where behavior changed (README, `docs/`, agent cards, API reference, `CHANGELOG.md` → Unreleased)
- [ ] **ADR** added in `docs/adr/` if this is architectural (new agent/step/external system, contract change in `src/core/*`, model authority, routing policy, storage/ledger)
- [ ] Code owns the numbers: any LLM output is schema-validated, clamped, and has a deterministic `simulate()` fallback; the call is audited
- [ ] No secrets, real personal data, or model identifier strings added; ledger `detail` stays PII-minimized
- [ ] Integrations remain mock-by-default (live only with credentials **and** `MERIDIAN_LIVE_INTEGRATIONS`)

## Evidence

<!-- Paste relevant output: test summary, eval summary table, demo summary, audit events. -->

```text

```

## Risk and rollback

<!-- What could go wrong in a governed deployment, and how to undo it. -->
