# Contributing to Meridian

Thanks for your interest. Meridian is a proof of concept for governed, agentic insurance-claims adjudication. It is
small enough to read end to end, and contributions are judged first on **correctness, auditability and honesty**,
and only then on features.

## Ground rules

- **Synthetic data only.** Never commit real policyholder data, real claims, real credentials or personal data. The
  insurer and every person in `src/data/` are fictitious.
- **Offline by default.** Everything must run with no credentials: the LLM simulated, every integration mocked.
  **Tests must never hit the network.**
- **No new runtime dependencies** without an issue that discusses why first. Use `fetch` for external REST APIs.
- **Don't hard-code model identifiers.** Refer to "Claude" in prose. The model comes from `ANTHROPIC_MODEL`, or is
  discovered via the Models API (`src/core/llm.ts`).
- **Report security issues privately.** See [SECURITY.md](SECURITY.md). Follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Setup

Requirements: **Node.js ≥ 22.12** (see `engines` in `package.json`) and npm.

```bash
npm ci                 # or: npm install
npm run demo           # runs all 5 scenarios end to end offline and verifies the ledger
npm run dev            # http://localhost:3000 → "Load demo claims"
```

Configuration is optional and documented in [`.env.example`](.env.example). To keep your experiments separate from
the default `./.data` directory, point `MERIDIAN_DATA_DIR` at a scratch directory.

> **Next.js note:** this repository uses Next.js 16, whose APIs differ from older versions (for example, route
> handler `ctx.params` is a Promise). Read the guide under `node_modules/next/dist/docs/` before changing anything in
> `src/app/` (see [AGENTS.md](AGENTS.md)).

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` / `build` / `start` | Next.js dev server, production build, production server |
| `npm run typecheck` | `tsc --noEmit` (TypeScript strict) |
| `npm test` | `vitest run`: unit, integration and end-to-end tests |
| `npm run test:watch` | Vitest in watch mode |
| `npm run demo` | Every demo scenario end to end, scripted human reviews, a time-travel §7B sweep, ledger verification. Add `-- --keep` to keep existing data. Exits 1 on ledger failure or a missed path |
| `npm run sla:sweep -- --as-of=YYYY-MM-DD` | The MDL-902 timeliness sweep (what Vercel Cron runs daily) |
| `npm run ledger:verify` | Recomputes the audit ledger's hash chain; exits 1 if it is broken |
| `npm run eval` | Runs the labeled evaluation dataset through the real pipeline and writes a report. See [docs/EVALS.md](docs/EVALS.md) |
| `npm run eval:ci` | Same, but exits 1 when any metric falls below `evals/thresholds.json` |
| `npm run check` | **Pre-PR gate:** `typecheck` + `test` + `eval:ci` |

## Tests

- Tests live in `tests/<area>/*.test.ts` (Vitest, `import { describe, it, expect } from "vitest"`).
  `tests/setup.ts` gives every test file a fresh `MERIDIAN_DATA_DIR`, forces simulated LLM mode and removes live
  credentials.
- For an agent unit test, build a context with `makeTestContext()` from `tests/helpers.ts`, or use
  `getDatabase(":memory:")`. To run a full scenario, use `makeClaim(scenarioId)` or `createMeridian()` with a
  temporary data dir.
- **Time:** step logic uses `ctx.now()`, never `new Date()`, so tests can pin the clock (`fixedClock()` in the
  helpers).
- **Test behavior, not implementation:** regulatory outcomes (clocks met or breached, provision cited), ledger
  integrity, idempotency on retry, and the limits on model authority.
- A bug fix comes with a test that fails before the fix.

## The eval gate

`npm run eval:ci` compares the pipeline against labeled cases and fails the build when a metric drops below
`evals/thresholds.json`.

- **Never lower a threshold just to get a change through.** If a change legitimately moves a metric, say so in the
  pull request and explain why.
- **Never tune rules to individual eval cases.** Dataset labels reflect what a competent adjuster would decide, not
  what the code currently outputs. Prefer fixes that generalize, and keep the holdout split honest.
- If you have `ANTHROPIC_API_KEY`, you can also score the Claude path. Do not commit model identifiers in reports.

## Code conventions

These follow the module contracts in [docs/BUILD_SPEC.md](docs/BUILD_SPEC.md):

- **TypeScript strict, ESM, Zod 4.** Import path alias `@/` → `src/`. Use small pure functions and explicit types on
  exports. Comment only where it adds information (regulatory reasoning, non-obvious math).
- **Contracts are shared.** `src/core/types.ts`, `agent.ts`, `service.ts`, `llm.ts`, `ledger.ts`, `regulatory.ts`
  and `src/agents/registry.ts` are cross-module contracts. Changing one is a cross-module change: update every
  consumer and record an ADR.
- **Money is integer cents. Timestamps are ISO-8601 UTC strings.**
- **Code owns the numbers.** Coverage math, payouts, deadlines and routing thresholds are deterministic code. LLM
  output supplies extraction, judgment, rationale and prose, and is clamped and validated before use.
- **LLM calls go through `ctx.llm.generate`.** Each call has:
  - a stable `system` string (it is prompt-cached, so no ids or timestamps);
  - claim facts in `prompt`;
  - a structured-output-friendly schema (`z.object`, `string`, `number`, `boolean`, `enum` and `array` only; every
    field required; no `.optional()`, `.nullable()`, `.min()` or `.max()`, and no unions);
  - an explicit `effort`;
  - a deterministic `simulate()` that returns the same shape.

  Record `mode` on the output, and audit the call with its task, model, fallback reason, usage and latency.
- **Audit every meaningful action** with `ctx.audit({...})`: a dotted action name, the right category and mode, and
  `regulatoryRefs` from `MDL_902` where they apply. Never put free-text bodies, full emails or secrets in `detail`.
- **Step handlers are idempotent.** Check for existing results or external ids before creating anything again.
  Throwing is allowed; the orchestrator records the step as `failed`.
- **Integrations stay mock by default.** A live adapter runs only with credentials **and** an opt-in via
  `MERIDIAN_LIVE_INTEGRATIONS`. Never log keys or tokens.

## Documentation and ADRs

- Update the docs your change affects: `README.md`, `docs/ARCHITECTURE.md`, agent cards in `docs/agents/`, the API
  reference, and `CHANGELOG.md` under **Unreleased**.
- **Architectural changes need an ADR** in `docs/adr/` (MADR style: Status, Context, Decision, Consequences,
  Alternatives). This covers a new agent or step, a contract change, a new external system, a change to model
  authority or routing policy, and a storage or ledger change.
- Every number in the docs must come from running the code. Name the command you ran.

## Commits and pull requests

- Use **[Conventional Commits](https://www.conventionalcommits.org/)**: `feat(verification): detect betterment line
  items`, `fix(ledger): serialize concurrent appends`, `docs(governance): add MDL-902 matrix`, `test(redteam): …`,
  `chore(deps): …`. Use an agent or module name as the scope where it fits.
- Keep pull requests focused. Fill in the [pull request template](.github/PULL_REQUEST_TEMPLATE.md), and run
  `npm run check` before asking for review. CI runs typecheck, tests and the Next.js build offline
  ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)).
- Rebase on `main`, and don't mix refactors with behavior changes.
