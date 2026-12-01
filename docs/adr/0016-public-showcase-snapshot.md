# ADR 0016 — A deploy-time showcase snapshot hydrates each empty Vercel instance, behind a read-only notice

- **Status:** Accepted (for the POC's public deployment)
- **Applies to:** Meridian v0.1.0 (proof of concept)
- **Related:** [ADR 0004](0004-hash-chained-audit-ledger.md) · [ADR 0012](0012-nextjs-vercel-cron-json-store.md) · [ADR 0014](0014-synthetic-proving-cohort.md) · [ADR 0015](0015-sourcebook-grounded-drafting.md) · [docs/DEPLOY_VERCEL.md § 14](../DEPLOY_VERCEL.md#14-public-showcase)

## Context

The deployed site is how most people meet Meridian, often for a minute and without credentials. Three earlier decisions combine
badly for that visitor:

- the store is JSON files under `/tmp/meridian`, per instance and ephemeral ([ADR 0012](0012-nextjs-vercel-cron-json-store.md));
- on a production deployment every mutating route fails closed without an admin session, so a visitor cannot load demo data
  (`requireAdmin` in [`src/app/api/_lib/http.ts`](../../src/app/api/_lib/http.ts));
- Process Insights needs the 70-claim Proving Cohort to show anything ([ADR 0014](0014-synthetic-proving-cohort.md)), and seeding it
  takes about a minute, longer than a request should run.

The result was an empty dashboard on a public URL. Opening the guard to anonymous visitors would let anyone reset or rewrite the
store, and a durable database would contradict "clone and run offline".

## Decision

1. **Build a snapshot at deploy time.** [`scripts/build-showcase.ts`](../../scripts/build-showcase.ts) runs as the first half of
   `npm run vercel-build` (`tsx scripts/build-showcase.ts && next build`), which [`vercel.json`](../../vercel.json) pins as the build
   command. Into a throwaway data dir, through the public `MeridianService` facade, with the simulated LLM and mock integrations forced
   by a config patch whatever the build environment holds, it:
   - seeds the Proving Cohort (default seed; the same plan as `npm run cohort -- --no-sections`);
   - loads both Sourcebook samples, drafts both, and files one control finding that is not a deadline as a proposed amendment;
   - records a proving run on an open amendment (a proposed threshold change when one exists, else the filed finding);
   - records a what-if proving run that halves the straight-through limit, so the Proving Runs page has a measurable result
     (a what-if that is not measurable fails the build);
   - verifies the ledger, then writes each collection file plus `showcase.json` (byte count and sha256 per file, ledger event count
     and head hash, cohort day range) into `showcase/`.

   A seeding error, a refused step or a ledger that does not verify exits 1 and fails the deployment. `showcase/` is a build artifact
   (gitignored). [`next.config.ts`](../../next.config.ts) ships it with every server route through `outputFileTracingIncludes`
   (`"/**"`: every route can be the first to open the store, and `"/*"` would not match `/`). Local `npm run build` and CI are unchanged.
2. **Hydrate an empty store on first use.** `getMeridian()` calls `hydrateFromShowcase(dataDir)`
   ([`src/core/showcase.ts`](../../src/core/showcase.ts)) before it opens the store:
   - only when no collection file in the data dir holds a document (an unreadable file counts as data), so nothing is overwritten;
   - every file is checked against the manifest before any is copied; each is staged under a temporary name and renamed into place;
   - an exclusive marker (`.showcase-hydration`, `O_EXCL`) makes it once per data dir: concurrent cold starts copy once and the others
     wait for the outcome; a store an admin later resets stays empty on that instance;
   - the ledger is copied byte for byte with its persisted head (`meta.json`), so it is the same hash chain and verifies;
   - `MERIDIAN_SHOWCASE=off` disables it; `MERIDIAN_SHOWCASE_DIR` overrides `<cwd>/showcase`. `createMeridian()` never hydrates, so
     tests and scripts keep their isolated stores.
3. **Say it is read-only.** On a production deployment (`isProductionDeployment`, the admin guard's own test), a visitor without a valid
   admin session sees a small notice above every page ([`src/components/ShowcaseNotice.tsx`](../../src/components/ShowcaseNotice.tsx)):
   a read-only public demo on synthetic data, with the simulated clock's “today” named; actions need an admin session (switched off
   when no token is configured); run it locally (the README quick start) to try everything. Admin-session visitors do not see it.
   Buttons stay visible and their refusals explain themselves: [`src/lib/api-client.ts`](../../src/lib/api-client.ts) words the
   guard's 401 and its 503 `admin_token_not_configured` for the visitor (the 503 by the `reason` it carries, so only a production
   deployment is called read-only; a run refused for live integrations is told to set the token), rather than adding a second,
   client-side notion of who may act. `POST /api/admin/session` with no token configured answers by the same `reason`: on a
   production deployment, that there is no session to start and actions are refused, not that every action is allowed. An anonymous `GET /api/ops/check` on a production deployment never runs a check (it answers `{ report: null, fresh: false }`
   when none is stored), so a visitor's read writes no report and no ledger event.
4. **Measure synthetic dates on the cohort's clock.** The cohort is forward-dated: day 0 is the build day and it runs about seven weeks
   ahead. Operational pages (Command Center, claims, review queue, claim file) take "now" per claim from
   [`src/lib/display-clock.ts`](../../src/lib/display-clock.ts): a synthetic claim, and its ledger events, read against
   `insightsAsOf` (the later of the wall clock and the cohort's end); every other claim reads against the wall clock. On the Command
   Center's Latest activity feed, an event measured from a simulated present ahead of the wall clock shows its date (for example
   "Jan 20, 2027") instead of an age, and `/audit` says that cohort events carry the simulated clock, one tick a day at 12:00 UTC.
   The SLA sweep itself keeps the wall clock.

## Consequences

**Positive**

- A visitor sees every page populated, Process Insights included, with no credentials and no write access.
- The snapshot is produced by the real pipeline and the same seeder as `npm run cohort`; nothing is hand-written, and the ledger the
  visitor sees is a verified chain.
- No new runtime dependency, no database, no change to the admin guard. A local `npm run vercel-build && npm start` reproduces the deployment.

**Negative**

- Every instance starts from the same snapshot and diverges from there: what an admin does on one instance is invisible to the others
  and lost on recycle. Vercel can also serve pages and API routes from separate functions, each with its own copy, so an admin's
  change through one route can be missing from a page another function serves. This is ADR 0012's per-instance store, made visible.
- The build takes about three minutes longer on Vercel's standard build machine (about one on a laptop), and each server function
  carries about 10 MB of JSON.
- **Time.** The daily cron on a hydrated instance sweeps as of the real clock. While the deployment is younger than the cohort's
  simulated span (about seven weeks from the build day), the cohort's running clocks are all due later, so it changes no claim and
  sends nothing. On an older deployment the sweep treats the open cohort claims like any other open claim: it records their breaches
  and sends their §7B status letters (to the mock outbox; live email must stay off on the showcase), and the ledger still verifies.
  Redeploy to rebuild the snapshot from the new build day. Each sweep's `compliance.sla_sweep` event is dated today and, on a
  young deployment, follows events that carry the cohort's later simulated dates. Ledger order is by sequence ([ADR 0013](0013-insights-as-derived-read-models.md)), so this reads oddly in `/audit`
  but breaks nothing. Clamping the sweep to the cohort's end was rejected: a claim an admin files on the site would then have its
  deadlines judged weeks early.
- The sample policy book is rebuilt relative to each instance's start day, so on an old snapshot a policy's displayed dates drift by the
  days since the build. The claim file displays those dates; the proving replay reads only the holder email. Redeploying rebuilds.
- A snapshot is synthetic history. Live integrations must not be enabled on the showcase.

## Alternatives considered

| Option | Why not |
|---|---|
| Open the mutating routes to anonymous visitors on the showcase | Anyone could reset or rewrite the demo; every safety argument in ADR 0012 depends on the guard failing closed. |
| Seed on the first request | The full cohort takes about a minute; a visitor would wait or time out, and concurrent cold starts would each seed. |
| Commit the snapshot to the repository | 10 MB of generated JSON in git, stale dates, and a second source of truth that could drift from the seeder. |
| A durable hosted database | The production answer (ADR 0012's migration path), but it ends "clone and run offline" and is more than a showcase needs. |
| A static export of the pages | Loses the live API, the claim files' interactive parts, and the honest "this is the running system". |

## Code references

- [`scripts/build-showcase.ts`](../../scripts/build-showcase.ts): `buildShowcase`
- [`src/core/showcase.ts`](../../src/core/showcase.ts): `hydrateFromShowcase`, `showcaseSettings`, `isStoreEmpty`, `readShowcaseManifest`
- [`src/core/runtime.ts`](../../src/core/runtime.ts): `getMeridian`
- [`src/components/ShowcaseNotice.tsx`](../../src/components/ShowcaseNotice.tsx), [`src/app/layout.tsx`](../../src/app/layout.tsx), [`src/lib/api-client.ts`](../../src/lib/api-client.ts)
- [`src/app/api/ops/check/route.ts`](../../src/app/api/ops/check/route.ts)
- [`src/lib/display-clock.ts`](../../src/lib/display-clock.ts)
- [`next.config.ts`](../../next.config.ts), [`vercel.json`](../../vercel.json), `package.json` (`vercel-build`)
- Tests: [`tests/core/showcase.test.ts`](../../tests/core/showcase.test.ts), [`tests/ui/showcase.smoke.test.ts`](../../tests/ui/showcase.smoke.test.ts), [`tests/ui/display-clock.test.ts`](../../tests/ui/display-clock.test.ts)
