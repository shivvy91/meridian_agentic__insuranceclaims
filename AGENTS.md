# AGENTS.md — guide for AI coding agents working in this repo

Meridian was built by a human architect directing parallel AI coding agents against fixed contracts, then hardened
through independent AI reviews. This file is the operating manual those agents follow. Humans: start with
[README.md](README.md) and [docs/README.md](docs/README.md).

## Commands

| Task | Command |
|---|---|
| Typecheck | `npm run typecheck` |
| Unit + integration + e2e + red-team tests | `npm test` |
| Offline eval gate (golden FNOL dataset vs `evals/thresholds.json`) | `npm run eval:ci` |
| Everything CI runs | `npm run check` (then `npm run build`) |
| End-to-end demo in the terminal | `npm run demo` |
| Proving Cohort (resets the store, seeds ~70 synthetic claims, prints every insights section) | `npm run cohort` |
| Dashboard | `npm run dev` → http://localhost:3000 |
| What Vercel builds (showcase snapshot into `showcase/`, then `next build`; ADR 0016) | `npm run vercel-build` |

Use an isolated data dir when experimenting: `MERIDIAN_DATA_DIR=$(mktemp -d) npm run demo` (same for `npm run cohort`).

## Contracts (change deliberately, update every consumer)

`src/core/types.ts` (domain), `src/core/agent.ts` (AgentContext, StepHandler, LlmClient), `src/core/integrations.ts`
(adapter interfaces), `src/core/service.ts` (MeridianService facade), `src/agents/registry.ts` (step order + handlers).

## Invariants — do not break these

1. **Code owns the numbers.** Coverage, payout (`min(max(0, loss − deductible), limit)` with special sub-limits),
   deadlines and routing thresholds are computed in code. LLM output may add judgment, extraction, rationale and
   prose — never amounts, never a raised grade. Clamp every numeric model output.
2. **Every LLM task has a deterministic simulation** returning the same schema (`ctx.llm.generate({ simulate })`),
   so the system runs offline and falls back audibly. Output schemas: `z.object/string/number/boolean/enum/array`
   only, all fields required.
3. **Claimant text is untrusted.** Fence it with `wrapUntrusted` (`src/core/guardrails.ts`) in every prompt; screen
   model-written prose with `screenModelText` before it reaches a letter.
4. **No model identifiers in the repo.** The model comes from `ANTHROPIC_MODEL` or Models-API discovery.
5. **Use `ctx.now()`** inside step logic (time travel and tests depend on it). Money is integer cents.
6. **Audit every meaningful action** via `ctx.audit(...)`; the ledger is append-only and hash-chained — never edit it.
   Don't put free text, letter bodies, or full emails in audit details.
7. **Steps are idempotent** on retry (upserts by external id, idempotency keys, check-before-create).
8. **Integrations are mock by default**; live adapters require credentials *and* `MERIDIAN_LIVE_INTEGRATIONS`.
9. **Regulatory statements must be sourced.** NAIC MDL-902 facts live in `src/core/regulatory.ts`; non-model state
   profiles stay flagged `needs_legal_review`. Never invent statutes, deadlines or phone numbers.
10. **Evals are not tuning targets.** Fix engines, never labels; never tune against holdout or `post-fix-blind` cases.

## src/insights rules

Process Insights ([docs/insights/README.md](docs/insights/README.md)) is built from read models over the store and the
ledger.

- **Derived read models never write claims.** The event log, paths, dwell, drivers, redline, cohorts, dossier,
  fineness and hallmarks are pure functions of claims, ledger events and charter versions. The only writes are
  proving runs, Sourcebook sources and drafting runs, proposed amendments, the dossier publication event and
  cohort seeding, and each one is audited.
- **Modules never import the runtime.** They take `InsightDeps` (`src/insights/deps.ts`) as an argument. Never import
  `@/core/runtime`, the `@/agents/assayer` barrel or `@/agents/registry` from `src/insights`; import assayer functions
  from their own files. Scripts and tests get deps with `insightDepsOf(service)` or `makeInsightDeps()`.
- **Pass `asOf` and injected clocks.** Use `deps.now()`, pass `ts` on every `deps.ledger.append`, and pass `asOf`
  (`insightsAsOf`) to anything that evaluates open clocks. Cohort data is forward-dated, so the wall clock misreports it.
- **Shares are counts under 30 claims.** Print through `formatShare` ("k of n"; a percentage only from `MIN_RATE_N` =
  30). Driver rows under `MIN_SUPPORT` = 5 on a side are anecdotal. Never print "root cause" or "happy path".
- **Audit details carry ids, hashes and counts only.** No document text, quotations, prompts or file contents.
- **Threshold amendments only tighten.** Filing refuses a value that does not tighten the routing in force, and
  acceptance re-checks against the charter (`assertThresholdStillTightens`, 409 when stale). A Sourcebook finding can
  only ever become `add_control`, never `adjust_threshold`.

## Definition of done

Typecheck clean · `npm test` green with a regression test for every fix · `npm run eval:ci` passes · docs/ADRs updated
when behavior changes · no secrets or model ids in diffs.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
