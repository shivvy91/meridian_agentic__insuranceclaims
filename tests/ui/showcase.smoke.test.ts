/**
 * Public showcase (ADR 0016), UI side: the read-only notice is shown only to anonymous visitors of a production
 * deployment, and every page renders over a store hydrated from a snapshot built by scripts/build-showcase.ts, with
 * the cohort's forward-dated claims read against its simulated clock rather than "received in 34 days".
 */
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { BuildShowcaseResult } from "../../scripts/build-showcase";
import { SNAPSHOT_TIMEOUT_MS, buildTestSnapshot } from "../fixtures/showcase";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cookieJar = vi.hoisted(() => ({ value: undefined as string | undefined }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined, replace: () => undefined, back: () => undefined, prefetch: () => undefined }),
  usePathname: () => "/",
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "meridian_admin" && cookieJar.value !== undefined ? { name, value: cookieJar.value } : undefined) }),
}));

import { ShowcaseNotice, ShowcaseNoticeView, quickStartUrl, showcaseNoticeVisible } from "@/components/ShowcaseNotice";
import { issueAdminSession } from "@/app/api/_lib/http";
import { insightsAsOf } from "@/insights/format";
import { formatDate } from "@/lib/format";

type AsyncPage = (props: { searchParams: Promise<Record<string, string>>; params: Promise<Record<string, string>> }) => Promise<ReactElement> | ReactElement;

async function render(load: () => Promise<{ default: unknown }>, params: Record<string, string> = {}): Promise<string> {
  const Page = (await load()).default as AsyncPage;
  return renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}), params: Promise.resolve(params) }));
}

describe("read-only notice", () => {
  const TOKEN = "showcase-admin-token-0123456789";
  const now = Date.parse("2026-12-01T12:00:00Z");

  it("shows only to visitors without an admin session on a production deployment", () => {
    const prod = { VERCEL_ENV: "production" };
    const session = issueAdminSession(TOKEN, 3600, now);
    expect(showcaseNoticeVisible({ env: prod, adminToken: TOKEN, sessionCookie: undefined, nowMs: now })).toBe(true);
    expect(showcaseNoticeVisible({ env: prod, adminToken: TOKEN, sessionCookie: session, nowMs: now })).toBe(false);
    expect(showcaseNoticeVisible({ env: prod, adminToken: TOKEN, sessionCookie: "v1.9999999999.forged", nowMs: now })).toBe(true);
    expect(showcaseNoticeVisible({ env: prod, adminToken: TOKEN, sessionCookie: session, nowMs: now + 7200_000 })).toBe(true); // expired
    expect(showcaseNoticeVisible({ env: prod, adminToken: undefined, sessionCookie: session, nowMs: now })).toBe(true); // no token: nobody is admin
    expect(showcaseNoticeVisible({ env: { MERIDIAN_DEPLOYMENT: "production" }, adminToken: TOKEN, sessionCookie: undefined, nowMs: now })).toBe(true);
    // Preview deployments and local runs are not the public showcase.
    expect(showcaseNoticeVisible({ env: { VERCEL_ENV: "preview" }, adminToken: TOKEN, sessionCookie: undefined, nowMs: now })).toBe(false);
    expect(showcaseNoticeVisible({ env: {}, adminToken: undefined, sessionCookie: undefined, nowMs: now })).toBe(false);
    // A local run with a live integration and no token is refused (503 reason "live_integrations"), but it is not the
    // public demo: no notice, and the refusal names the token to set instead.
    expect(showcaseNoticeVisible({ env: { MERIDIAN_LIVE_INTEGRATIONS: "email" }, adminToken: undefined, sessionCookie: undefined, nowMs: now })).toBe(false);
    // On a production deployment the 503's reason is "production" even with live integrations, and the notice shows.
    expect(showcaseNoticeVisible({ env: { ...prod, MERIDIAN_LIVE_INTEGRATIONS: "email" }, adminToken: undefined, sessionCookie: undefined, nowMs: now })).toBe(true);
  });

  it("links the README quick start of the repository Vercel built, and says how the owner signs in", () => {
    expect(quickStartUrl({ VERCEL_GIT_PROVIDER: "github", VERCEL_GIT_REPO_OWNER: "acme", VERCEL_GIT_REPO_SLUG: "meridian" })).toBe("https://github.com/acme/meridian#quick-start--fully-offline-no-keys");
    expect(quickStartUrl({ VERCEL_GIT_PROVIDER: "github", VERCEL_GIT_REPO_OWNER: "a/b", VERCEL_GIT_REPO_SLUG: "x" })).toBe(
      "https://github.com/shivvy91/meridian_agentic__insuranceclaims#quick-start--fully-offline-no-keys",
    );
    const html = renderToStaticMarkup(ShowcaseNoticeView({ quickStart: "https://example.test/#qs", adminConfigured: true }));
    expect(html).toContain("Read-only public demo.");
    expect(html).toContain("synthetic");
    expect(html).toContain('href="https://example.test/#qs"');
    expect(html).toContain('href="/integrations"');
    expect(html).toContain("need an admin session");
    expect(html).toContain("callout callout-info");
    // No cohort clock to name: the notice keeps the general sentence.
    expect(html).toContain("on a simulated clock that runs ahead of today.");
    // No admin token configured: nobody can hold a session, so actions are simply switched off.
    const noToken = renderToStaticMarkup(ShowcaseNoticeView({ quickStart: "#", adminConfigured: false }));
    expect(noToken).not.toContain('href="/integrations"');
    expect(noToken).toContain("Actions that change data are switched off here");
  });

  it("names the simulated clock's today when one is given, so absolute dates and relative ages reconcile", () => {
    const html = renderToStaticMarkup(ShowcaseNoticeView({ quickStart: "#", adminConfigured: false, simulatedToday: "2027-01-20T12:00:00.000Z" }));
    expect(html).toContain('whose “today” is <time dateTime="2027-01-20T12:00:00.000Z">Jan 20, 2027</time>; ages and countdowns on these claims count from that day.');
    expect(html).not.toContain("runs ahead of today");
  });

  it("the layout component reads the admin cookie on production and renders nothing elsewhere", async () => {
    // The notice reads the cohort through getMeridian(); drop the service it creates over this file's empty store so
    // the hydrated-store tests below build their own.
    const g = globalThis as { __meridianService?: unknown };
    const saved = { env: process.env.VERCEL_ENV, token: process.env.MERIDIAN_ADMIN_TOKEN, service: g.__meridianService };
    try {
      delete process.env.VERCEL_ENV;
      process.env.MERIDIAN_ADMIN_TOKEN = TOKEN;
      expect(await ShowcaseNotice()).toBeNull();

      process.env.VERCEL_ENV = "production";
      cookieJar.value = undefined;
      const anonymous = await ShowcaseNotice();
      const html = anonymous && renderToStaticMarkup(anonymous);
      expect(html).toContain("Read-only public demo.");
      // An empty store has no cohort: the general sentence stays.
      expect(html).toContain("on a simulated clock that runs ahead of today.");

      cookieJar.value = issueAdminSession(TOKEN, 3600);
      expect(await ShowcaseNotice()).toBeNull();
    } finally {
      cookieJar.value = undefined;
      g.__meridianService = saved.service;
      if (saved.env === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = saved.env;
      if (saved.token === undefined) delete process.env.MERIDIAN_ADMIN_TOKEN;
      else process.env.MERIDIAN_ADMIN_TOKEN = saved.token;
    }
  });
});

describe("pages over a hydrated showcase store", () => {
  let snapshot: BuildShowcaseResult;
  let synthetic: string;

  beforeAll(async () => {
    snapshot = await buildTestSnapshot();
    process.env.MERIDIAN_DATA_DIR = join(mkdtempSync(join(tmpdir(), "meridian-showcase-pages-")), "data");
    process.env.MERIDIAN_SHOWCASE = "on";
    process.env.MERIDIAN_SHOWCASE_DIR = snapshot.outDir;
    const { getMeridian } = await import("@/core/runtime");
    const claims = await getMeridian().listClaims();
    expect(claims.length).toBe(snapshot.manifest.claims);
    synthetic = claims[0].id;
  }, SNAPSHOT_TIMEOUT_MS);

  afterAll(() => {
    process.env.MERIDIAN_SHOWCASE = "off";
  });

  it("the read-only notice names the simulated clock's today: the cohort's end", async () => {
    const { getMeridian } = await import("@/core/runtime");
    const cohort = await getMeridian().cohortStatus();
    expect(cohort.loaded).toBe(true);
    const today = insightsAsOf(new Date(), cohort);
    expect(today.getTime()).toBeGreaterThan(Date.now()); // the cohort runs ahead of the wall clock
    const saved = { env: process.env.VERCEL_ENV, token: process.env.MERIDIAN_ADMIN_TOKEN };
    try {
      process.env.VERCEL_ENV = "production";
      delete process.env.MERIDIAN_ADMIN_TOKEN;
      const notice = await ShowcaseNotice();
      const html = notice ? renderToStaticMarkup(notice) : "";
      expect(html).toContain(`whose “today” is <time dateTime="${today.toISOString()}">${formatDate(today.toISOString())}</time>`);
      expect(html).not.toContain("runs ahead of today");
      expect(html).toContain("Actions that change data are switched off here");
    } finally {
      if (saved.env === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = saved.env;
      if (saved.token === undefined) delete process.env.MERIDIAN_ADMIN_TOKEN;
      else process.env.MERIDIAN_ADMIN_TOKEN = saved.token;
    }
  });

  it("Command Center is populated, verified, and reads synthetic dates on the simulated clock", async () => {
    const html = await render(() => import("@/app/page"));
    expect(html).not.toContain("No claims yet");
    expect(html).toContain("Verified");
    expect(html).toContain("waiting for a human decision");
    // The feed's latest events are dated at the end of the cohort: never "in N days" from today.
    expect(html).not.toMatch(/class="feed-time"[^>]*>in \d/);
    // Nor "just now" on every visit: while the cohort's clock is ahead of the wall clock, cohort events show their date.
    expect(html).toContain("Latest activity");
    expect(html).not.toMatch(/class="feed-time"[^>]*>just now</);
    const { getMeridian } = await import("@/core/runtime");
    const [cohort, ledger] = await Promise.all([getMeridian().cohortStatus(), getMeridian().verifyLedger()]);
    if (cohort.endsAt && Date.parse(cohort.endsAt) > Date.now()) {
      expect(html).toContain("synthetic cohort events show their simulated date");
      expect(html).toMatch(/class="feed-time"[^>]*>[A-Z][a-z]{2} \d{1,2}, \d{4}</);
    }
    expect(html).toContain(`${ledger.count.toLocaleString("en-US")} events · head`);
  });

  it("Claims, the review queue and a claim file never say a claim was received in the future", async () => {
    const claims = await render(() => import("@/app/claims/page"));
    expect(claims.match(/href="\/claims\/CLM-/g)?.length).toBe(snapshot.manifest.claims);
    expect(claims).not.toMatch(/>in \d+ (?:hours?|days?|months?)</);
    const review = await render(() => import("@/app/review/page"));
    expect(review).not.toMatch(/Received in \d/);
    const file = await render(() => import("@/app/claims/[id]/page"), { id: synthetic });
    expect(file).toContain(synthetic);
  });

  it("every Process Insights page, the charter, the audit ledger and AI Ops render with the cohort and the Sourcebook activity", async () => {
    const pages: Record<string, () => Promise<{ default: unknown }>> = {
      paths: () => import("@/app/insights/page"),
      dwell: () => import("@/app/insights/dwell/page"),
      proving: () => import("@/app/insights/proving/page"),
      versions: () => import("@/app/insights/versions/page"),
      dossier: () => import("@/app/insights/dossier/page"),
      sourcebook: () => import("@/app/insights/sourcebook/page"),
    };
    for (const [key, load] of Object.entries(pages)) {
      const html = await render(load);
      expect(html, key).toContain('aria-label="Synthetic cohort"');
      expect(html, key).not.toContain("Load the Proving Cohort");
      expect(html.toLowerCase(), key).not.toContain("root cause");
    }
    expect(await render(pages.sourcebook)).toContain(snapshot.filedAmendmentId);
    expect(await render(pages.proving)).toContain(snapshot.provingRunId);
    expect(await render(() => import("@/app/charter/page"))).toContain(snapshot.filedAmendmentId);
    const audit = await render(() => import("@/app/audit/page"));
    expect(audit).toContain("Intact");
    // Hundreds of events at 12:00:00 on the same day are the cohort's clock, not a hand-made ledger: the page says so.
    const { getMeridian } = await import("@/core/runtime");
    const cohort = await getMeridian().cohortStatus();
    expect(audit).toContain(
      `Cohort events carry the simulated clock, one tick per day at 12:00 UTC (${formatDate(cohort.dayZero)} to ${formatDate(cohort.endsAt)}), so many share a timestamp; their order is the ledger sequence.`,
    );
    expect(await render(() => import("@/app/ai-ops/page"))).toBeTruthy();
  });

  it("the governance pages state the routing in force and say what their counts are", async () => {
    const { getMeridian } = await import("@/core/runtime");
    const { formatCents } = await import("@/lib/format");
    // The cohort's day-14 amendment tightens the straight-through limit below the operator setting.
    const { operator, effective, charterVersion } = await getMeridian().routingInForce();
    expect(effective.autoApproveLimitCents).toBeLessThan(operator.autoApproveLimitCents);
    const regulatory = (await render(() => import("@/app/regulatory/page"))).replace(/\s+/g, " ");
    expect(regulatory).toContain(
      `payout ≤ ${formatCents(effective.autoApproveLimitCents)} (Process Charter v${charterVersion}; operator setting ${formatCents(operator.autoApproveLimitCents)} — the stricter applies)`,
    );
    expect(regulatory).not.toContain(`payout ≤ ${formatCents(operator.autoApproveLimitCents)}`);

    // The heatmap counts handler attempts; "Executions" (completions) is the Dwell & Rework column.
    const charter = await render(() => import("@/app/charter/page"));
    expect(charter).toContain(">Attempts<");
    expect(charter).toContain(">Per attempt<");
    expect(charter).not.toContain("Executions");

    const banner = await render(() => import("@/app/insights/page"));
    expect(banner).toContain("Operator routing while seeding");
    expect(banner).toContain("the charter&#x27;s applies");
  });
});
