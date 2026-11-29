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
| Dashboard | `npm run dev` → http://localhost:3000 |

Use an isolated data dir when experimenting: `MERIDIAN_DATA_DIR=$(mktemp -d) npm run demo`.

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

## Definition of done

Typecheck clean · `npm test` green with a regression test for every fix · `npm run eval:ci` passes · docs/ADRs updated
when behavior changes · no secrets or model ids in diffs.

<!-- The block below is maintained by Next.js (`next dev` re-adds it). Keep it. -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.
