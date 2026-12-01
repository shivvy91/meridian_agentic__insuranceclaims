/**
 * Server-render smoke test: every ui-shell page renders to HTML against the real runtime (simulated LLM,
 * mock integrations) both empty and after seeding the demo book. Next's client router hooks are stubbed;
 * this does not replace `next build`, but it catches runtime errors in page data access and markup.
 */
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined, replace: () => undefined, back: () => undefined, prefetch: () => undefined }),
  usePathname: () => "/",
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

type AsyncPage = (props: { searchParams: Promise<Record<string, string>> }) => Promise<ReactElement> | ReactElement;

async function render(load: () => Promise<{ default: unknown }>, searchParams: Record<string, string> = {}): Promise<string> {
  const Page = (await load()).default as AsyncPage;
  const element = await Page({ searchParams: Promise.resolve(searchParams) });
  return renderToStaticMarkup(element);
}

const pages = {
  home: () => import("@/app/page"),
  claims: () => import("@/app/claims/page"),
  newClaim: () => import("@/app/claims/new/page"),
  integrations: () => import("@/app/integrations/page"),
  review: () => import("@/app/review/page"),
  audit: () => import("@/app/audit/page"),
  regulatory: () => import("@/app/regulatory/page"),
  notFound: () => import("@/app/not-found"),
  charter: () => import("@/app/charter/page"),
  insightsPaths: () => import("@/app/insights/page"),
  insightsDwell: () => import("@/app/insights/dwell/page"),
  insightsProving: () => import("@/app/insights/proving/page"),
  insightsVersions: () => import("@/app/insights/versions/page"),
  insightsDossier: () => import("@/app/insights/dossier/page"),
  insightsSourcebook: () => import("@/app/insights/sourcebook/page"),
};

const INSIGHT_PAGES = ["insightsPaths", "insightsDwell", "insightsProving", "insightsVersions", "insightsDossier", "insightsSourcebook"] as const;

describe("pages (empty store)", () => {
  it("Command Center shows the first-run empty state", async () => {
    const html = await render(pages.home);
    expect(html).toContain("No claims yet");
    expect(html).toContain("Load demo claims");
    expect(html).toContain("Agent roster");
  });

  it("Claims list shows its empty state", async () => {
    expect(await render(pages.claims)).toContain("No claims on file");
  });

  it("every Process Insights page renders on an empty store, with the section navigation", async () => {
    for (const key of INSIGHT_PAGES) {
      const html = await render(pages[key]);
      expect(html, key).toContain('href="/insights/sourcebook"');
      expect(html, key).not.toContain("not implemented");
    }
  });

  it("Integrations & Ops empty states say what is true here, and label the mock deployment list as simulated", async () => {
    const html = await render(pages.integrations);
    expect(html).toContain("No ops check on record");
    expect(html).toContain("None has run on this server instance yet.");
    expect(html).not.toContain("Run a check to see platform health.");
    // The deployments card names a Vercel project, but the mock adapter's list is not that project's history.
    expect(html).toContain("Simulated by the mock Vercel adapter · Vercel project");
    expect(html).toContain("No simulated deployments on this instance");
    expect(html).toContain("Real deployments of this site are not shown here.");
    expect(html).not.toContain("No deployments yet");
  });

  it("the insights hub offers to load the Proving Cohort when there is nothing to show", async () => {
    const html = await render(pages.insightsPaths);
    expect(html).toContain("No claims yet");
    expect(html).toContain("Load the Proving Cohort");
  });
});

describe("pages (seeded demo)", () => {
  beforeAll(async () => {
    const { getMeridian } = await import("@/core/runtime");
    await getMeridian().seedDemo();
  });

  it("Command Center renders KPIs, roster, flow, feed, and the review callout", async () => {
    const html = await render(pages.home);
    expect(html).toContain("Ledger integrity");
    expect(html).toContain("Verified");
    expect(html).toContain("waiting for a human decision");
    expect(html).toContain("STEP 10");
    for (const name of ["Submission Agent", "Verification Agent", "Assayer Agent", "Salesforce FSC Agent", "Communications Agent", "Stripe Payment Agent", "Compliance Agent", "Vercel Ops Agent"]) {
      expect(html).toContain(name);
    }
    expect(html).toMatch(/<code class="mono">[a-z_]+\.[a-z_.]+<\/code>/);
    expect(html).toContain("clock due in");
    // The straight-through KPI shows its counts; the ledger count is formatted like /audit's.
    const { getMeridian } = await import("@/core/runtime");
    const [metrics, ledger] = await Promise.all([getMeridian().metrics(), getMeridian().verifyLedger()]);
    expect(html).toContain(`${metrics.straightThroughClaims} of ${metrics.decidedClaims} decided claims`);
    expect(html).toContain(`${ledger.count.toLocaleString("en-US")} events · head`);
    // No cohort: the feed is "Latest activity" and every event on these real claims shows an age, not a date.
    expect(html).toContain("Latest activity");
    expect(html).not.toContain("Live activity");
    expect(html).not.toContain("simulated date");
    expect(html).not.toMatch(/class="feed-time"[^>]*>[A-Z][a-z]{2} \d{1,2}, \d{4}</);
  });

  it("Claims list renders every claim and filters by status", async () => {
    const html = await render(pages.claims);
    expect(html.match(/href="\/claims\/CLM-/g)?.length).toBe(5);
    expect(html).toContain("clean-auto");
    const awaiting = await render(pages.claims, { status: "awaiting_human" });
    expect(awaiting).not.toContain("clean-auto");
    const searched = await render(pages.claims, { q: "whitfield" });
    expect(searched.match(/href="\/claims\/CLM-/g)?.length).toBe(1);
  });

  it("FNOL form renders scenario presets and the policy datalist", async () => {
    const html = await render(pages.newClaim);
    expect(html).toContain("Rear-end collision, clean file");
    expect(html).toContain("AUTO-TX-100245");
    expect(html).toContain("Submit FNOL");
  });

  it("Integrations & Ops renders adapters, ops, sweep, and deployments", async () => {
    const html = await render(pages.integrations);
    for (const label of ["Stripe Global Payouts", "Salesforce Financial Services Cloud", "Email (Resend)", "Vercel deployments", "Run ops check", "Deploy preview", "Run SLA sweep"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain("MERIDIAN_LIVE_INTEGRATIONS=stripe");
  });

  it("Review Queue and Audit Ledger use the nav's names and the Assayer's", async () => {
    const review = await render(pages.review);
    expect(review).toContain('<h1 class="page-title">Review Queue</h1>');
    expect(review).toContain("Claims the Assayer routed to a person");
    expect(review).toContain("routed by the Assayer");
    expect(review).not.toMatch(/\bthe assayer\b/);
    const audit = await render(pages.audit);
    expect(audit).toContain('<h1 class="page-title">Audit Ledger</h1>');
    // The demo book runs on the wall clock: no cohort clock to explain.
    expect(audit).not.toContain("Cohort events carry the simulated clock");
  });

  it("Regulatory renders controls, profiles with verification flags, and the disclaimer", async () => {
    const html = await render(pages.regulatory);
    expect(html).toContain("NAIC MDL-902 §7A");
    expect(html).toContain("Needs legal review");
    expect(html).toContain("Model text");
    expect(html).toContain("not legal advice");
  });

  it("Process Charter renders the charter, the Calibration Log and the proving-run state of each open amendment", async () => {
    const html = await render(pages.charter);
    expect(html).toContain("Calibration Log");
    expect(html).toContain("Charter amendments");
  });

  it("every Process Insights page renders over the demo book with no percentage for a five-claim sample", async () => {
    const titles: Record<(typeof INSIGHT_PAGES)[number], string> = {
      insightsPaths: "Worked Paths",
      insightsDwell: "Dwell",
      insightsProving: "Proving Runs",
      insightsVersions: "Charter Versions",
      insightsDossier: "Charter Dossier",
      insightsSourcebook: "Sourcebook",
    };
    for (const key of INSIGHT_PAGES) {
      const html = await render(pages[key]);
      expect(html, key).toContain(titles[key]);
      expect(html, key).not.toContain("not implemented");
      expect(html.toLowerCase(), key).not.toContain("root cause");
      expect(html.toLowerCase(), key).not.toContain("happy path");
    }
    // Five demo claims: shares are counts ("1 of 5"), never a percentage of claims.
    const paths = await render(pages.insightsPaths);
    expect(paths).toMatch(/1 of 5/);
    expect(paths).not.toMatch(/\d of 5 \(\d+%\)/);
  });

  it("not-found renders", async () => {
    expect(await render(pages.notFound)).toContain("Not found");
  });
});
