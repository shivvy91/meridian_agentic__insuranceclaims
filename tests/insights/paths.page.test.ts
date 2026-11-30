/**
 * /insights (Worked Paths) rendered to static markup against the real runtime (simulated LLM, mock integrations):
 * the captioned variant table, the diagram's text equivalent, the non-colour cues for flows that were never taken or
 * are not declared, the honesty copy, and the synthetic banner when the facade reports a cohort.
 *
 * The frame's SyntheticBanner is wrapped (not replaced): the wrapper records the props the page passes and renders
 * the real component inside a marked slot, so the wiring is pinned whether or not the banner prints anything.
 */
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClaimRecord, CohortStatus, PathsReport } from "@/core/types";

const banner = vi.hoisted(() => ({ calls: [] as { cohort: CohortStatus; liveClaims?: number }[] }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined, replace: () => undefined, back: () => undefined, prefetch: () => undefined }),
  usePathname: () => "/insights",
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

vi.mock("@/components/insights/frame", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/insights/frame")>();
  const react = await import("react");
  return {
    ...actual,
    SyntheticBanner: (props: { cohort: CohortStatus; liveClaims?: number }) => {
      banner.calls.push(props);
      return react.createElement("div", { "data-banner-slot": props.cohort.loaded ? "cohort" : "none" }, react.createElement(actual.SyntheticBanner, props));
    },
  };
});

async function renderPage(): Promise<string> {
  const Page = (await import("@/app/insights/page")).default as () => Promise<ReactElement>;
  return renderToStaticMarkup(await Page());
}

/** Page text without stylesheets (CSS legitimately contains "%"). */
const withoutStyles = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "");
const meridian = async () => (await import("@/core/runtime")).getMeridian();

afterEach(() => {
  vi.restoreAllMocks();
  banner.calls.length = 0;
});

describe("/insights on an empty store", () => {
  it("renders the frame, the register strip and an empty state instead of a table", async () => {
    const html = await renderPage();
    expect(html).toContain("Worked Paths");
    expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*href="\/insights"|<a[^>]*href="\/insights"[^>]*aria-current="page"/);
    expect(html).toContain("Trace Register");
    expect(html).toContain("No claims yet");
    expect(html).not.toContain("<caption>");
    expect(html).toContain('href="/api/insights/event-log?format=xes"');
    expect(html).toContain('href="/api/insights/event-log?format=json"');
    expect(html).toContain('data-banner-slot="none"');
  });
});

describe("/insights over the five demo claims", () => {
  it("renders a captioned variant table with shares as counts and no percentage", async () => {
    await (await meridian()).seedDemo();
    const html = await renderPage();
    expect(html).toMatch(/<caption>Path variants: 2 distinct paths across 5 claims \(1 closed\), compared with charter v1\.0\.0\./);
    expect(html).toContain("Each claim is on exactly one path.");
    const text = withoutStyles(html);
    expect(text).toContain("4 of 5");
    expect(text).toContain("1 of 5");
    expect(text).not.toContain("%");
    expect(text).toContain("Small sample: 5 claims.");
    // The path itself is an ordered list of step tokens with text labels for the gate and for open work.
    expect(text).toMatch(/<ol class="wp-path" aria-label="Path 1, steps in order">/);
    expect(text).toContain("straight-through");
    expect(text).toContain("still open");
    expect(text).toContain("Most common path");
    // Each path lists its claims as links to the claim file: 4 on the open path, 1 on the finished one.
    expect(text).toContain("<summary>4 claims on this path</summary>");
    expect(text.match(/<li><a class="mono" href="\/claims\/CLM-\d{4}-\d{6}">/g)).toHaveLength(5);
  });

  it("renders the diagram with a text equivalent and a non-colour cue for the declared flow never taken", async () => {
    const html = await renderPage();
    expect(html).toMatch(/<svg[^>]*role="img"[^>]*aria-labelledby="worked-paths-title worked-paths-desc"/);
    expect(html).toContain("9 of 10 declared flows were taken, 1 never taken, and 0 observed pairs are not declared by the charter.");
    expect(html).toMatch(/<caption>Text equivalent of the diagram: every declared flow and every observed directly-follows pair/);
    // Untraversed: a dotted line class in the drawing, a "0" pill, a legend entry and a status text in the table.
    expect(html).toContain('class="pc-edge pc-edge-idle"');
    expect(html).toContain('<g class="pc-count pc-count-idle">');
    expect(html).toContain("Dotted line marked 0: declared flow, never taken");
    expect(html).toContain("○</span> Declared, never taken");
    expect(html).toContain("✓</span> Declared, taken");
    // decision_notice → crm_settle is the denied branch; nobody has been denied yet.
    expect(html).toMatch(/Written decision notice <span class="pc-id">decision_notice<\/span><\/td><td>Settle system of record <span class="pc-id">crm_settle<\/span><\/td><td class="num">0<\/td>/);
    expect(html).toContain("decision = denied");
    expect(html).toContain("Charter guard (not evaluated)");
    // Nothing undeclared has been observed, so no dashed arc is drawn (the legend swatch is the only one).
    expect(html.match(/class="pc-edge pc-edge-undeclared"/g)).toHaveLength(1);
  });

  it("states what the views cannot tell you, and never says 'happy path' or 'root cause'", async () => {
    const text = withoutStyles(await renderPage());
    expect(text).toContain("Read this as a conformance result, not a discovery");
    expect(text).toContain("can differ only by retries, skips, reopenings and loops at the review gate");
    expect(text).toContain("Tool and model calls inside a step are not events.");
    expect(text).toContain("many events share a timestamp; order is the ledger sequence, never the time.");
    expect(text).toContain("not validated against the official schema. Open it in a mining tool before relying on it.");
    expect(text).toContain("Edge guards are not evaluated here.");
    expect(text.toLowerCase()).not.toContain("happy path");
    expect(text.toLowerCase()).not.toContain("root cause");
  });

  it("passes the facade's cohort status to the banner: nothing is shown when no marker exists", async () => {
    const html = await renderPage();
    expect(banner.calls).toHaveLength(1);
    expect(banner.calls[0].cohort.loaded).toBe(false);
    expect(banner.calls[0].liveClaims).toBe(5);
    expect(html).toContain('<div data-banner-slot="none"></div>');
  });
});

describe("/insights after a payout reversal", () => {
  it("marks the undeclared step order in the table and the diagram without relying on colour", async () => {
    const svc = await meridian();
    const auto = (await svc.listClaims()).find((c) => c.submission.scenario === "clean-auto") as ClaimRecord;
    await svc.applyPayoutUpdate(auto.payment?.outboundPaymentId ?? "", "returned", "Account closed");
    expect((await svc.advance(auto.id)).status).toBe("closed");

    const html = await renderPage();
    // Variant table: a rework marker and an order-not-declared marker, both as text.
    expect(html).toContain("1 claim repeated a step");
    expect(html).toContain("!</span> Order not declared");
    expect(html).toContain("rework: payment ×2, crm_settle ×2, compliance_close ×2");
    // Diagram: one dashed arc beyond the legend swatch, labelled "! 1"; table: the pair with its status text.
    expect(html.match(/class="pc-edge pc-edge-undeclared"/g)).toHaveLength(2);
    expect(html).toMatch(/<g class="pc-count pc-count-undeclared"><title>Attest &amp; close to Disburse payment: observed 1 time, not declared by the charter<\/title>/);
    expect(html).toContain(">! 1</text>");
    expect(html).toContain("!</span> Observed, not declared by the charter");
    expect(html).toContain("Dashed arc marked “!”: observed order the charter does not declare");
    expect(html).toContain("1 observed pair is not declared by the charter");
  });
});

describe("/insights with a synthetic cohort", () => {
  const cohort: CohortStatus = {
    loaded: true,
    generator: "proving-cohort/1",
    seed: 7,
    waves: 2,
    claims: 70,
    dayZero: "2026-11-29T12:00:00.000Z",
    endsAt: "2027-01-18T12:00:00.000Z",
    plantedEffects: ["3 reviews decided after the decision clock"],
  };

  it("renders the synthetic banner when the cohort marker exists, with live and synthetic claims counted separately", async () => {
    const svc = await meridian();
    const { DEMO_SCENARIOS } = await import("@/data/scenarios");
    const base = DEMO_SCENARIOS.find((s) => s.id === "lapsed-policy")?.buildSubmission(new Date());
    if (!base) throw new Error("scenario missing");
    await svc.submitClaim({ ...base, scenario: "cohort:probe-001" });
    vi.spyOn(svc, "cohortStatus").mockResolvedValue(cohort);

    const html = await renderPage();
    expect(banner.calls).toHaveLength(1);
    expect(banner.calls[0].cohort).toEqual(cohort);
    // Five demo claims are live; the sixth carries a "cohort:" scenario.
    expect(banner.calls[0].liveClaims).toBe(5);
    expect(html).toContain('data-banner-slot="cohort"');
    // Whatever the frame's banner prints for a loaded cohort is on the page, in the slot.
    const { SyntheticBanner } = await vi.importActual<typeof import("@/components/insights/frame")>("@/components/insights/frame");
    const own = withoutStyles(renderToStaticMarkup(createElement("div", { "data-banner-slot": "cohort" }, createElement(SyntheticBanner, { cohort, liveClaims: 5 }))));
    const text = withoutStyles(html);
    expect(text).toContain(own);
    // …and it is a real banner, not an empty slot: it names the seed and lists the planted effects.
    expect(own).not.toBe('<div data-banner-slot="cohort"></div>');
    expect(own).toMatch(/seed\W{0,3}7\b/i);
    expect(own).toContain("3 reviews decided after the decision clock");
    // The register strip reports the synthetic share as counts, next to the live count.
    expect(text).toContain("Synthetic cases");
    expect(text).toContain("1 of 6");
    expect(text).toContain("5 claims not from the Proving Cohort");
  });
});

describe("/insights with a claim the ledger cannot account for", () => {
  it("lists the degraded case in a warning, and escapes its id", async () => {
    const svc = await meridian();
    const { insightDepsOf } = await import("@/core/runtime");
    const [template] = await svc.listClaims();
    const hostileId = `CLM-<img src=x onerror=alert(1)>`;
    const orphan: ClaimRecord = {
      ...structuredClone(template),
      id: hostileId,
      run: { ...structuredClone(template.run), trace: [{ step: "intake", status: "completed", at: "2026-11-29T12:00:00.000Z" }] },
    };
    await insightDepsOf(svc).db.collection<ClaimRecord>("claims").upsert(orphan);

    const html = await renderPage();
    expect(html).toContain("1 claim with no step rows in the ledger");
    expect(html).toContain("flagged rather than merged silently");
    expect(html).toContain("1 degraded case without ledger step rows");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("CLM-&lt;img src=x onerror=alert(1)&gt;");
  });
});

/* ───────────────────────────── Components over crafted reports ───────────────────────────── */

describe("WorkedPathsTable and PathsCanvas over crafted reports", () => {
  const variant = (key: string, cases: number, extra: Partial<PathsReport["variants"][number]> = {}) => ({
    key,
    tokens: key.split(">"),
    cases,
    caseIds: Array.from({ length: cases }, (_, i) => `CLM-${key.length}-${i}`),
    closedCases: cases,
    medianCycleMs: 90 * 60_000,
    outcomes: { approved: cases, denied: 0, open: 0 },
    reworkCases: 0,
    declared: true,
    ...extra,
  });

  async function load() {
    const [{ WorkedPathsTable }, { PathsCanvas }, { DEFAULT_PROCESS_CHARTER }] = await Promise.all([
      import("@/components/insights/WorkedPathsTable"),
      import("@/components/insights/PathsCanvas"),
      import("@/agents/assayer/charter"),
    ]);
    return { WorkedPathsTable, PathsCanvas, charter: DEFAULT_PROCESS_CHARTER };
  }

  it("prints a percentage only once the sample reaches 30 claims", async () => {
    const { WorkedPathsTable, charter } = await load();
    const big: PathsReport = { caseCount: 40, closedCaseCount: 40, variants: [variant("intake>human_review:auto", 30), variant("intake>human_review:human", 10)], edges: [], untraversed: [] };
    const small: PathsReport = { caseCount: 12, closedCaseCount: 12, variants: [variant("intake>human_review:auto", 9), variant("intake>human_review:human", 3)], edges: [], untraversed: [] };
    const bigText = withoutStyles(renderToStaticMarkup(createElement(WorkedPathsTable, { report: big, charter })));
    expect(bigText).toContain("30 of 40 (75%)");
    expect(bigText).toContain("10 of 40 (25%)");
    expect(bigText).toContain("1.5 h");
    const smallText = withoutStyles(renderToStaticMarkup(createElement(WorkedPathsTable, { report: small, charter })));
    expect(smallText).toContain("9 of 12");
    expect(smallText).not.toContain("%");
  });

  it("badges a single most common path, and says so instead when paths tie", async () => {
    const { WorkedPathsTable, charter } = await load();
    const clear: PathsReport = { caseCount: 5, closedCaseCount: 5, variants: [variant("intake>human_review:auto", 3), variant("intake>human_review:human", 2)], edges: [], untraversed: [] };
    const tied: PathsReport = { caseCount: 4, closedCaseCount: 4, variants: [variant("intake>human_review:auto", 2), variant("intake>human_review:human", 2)], edges: [], untraversed: [] };
    expect(renderToStaticMarkup(createElement(WorkedPathsTable, { report: clear, charter })).match(/Most common path/g)).toHaveLength(1);
    const tiedHtml = renderToStaticMarkup(createElement(WorkedPathsTable, { report: tied, charter }));
    expect(tiedHtml).not.toContain(">Most common path<");
    expect(tiedHtml).toContain("No single most common path: 2 paths of closed claims tie at 2 claims each.");
  });

  it("labels skipped steps, pending information requests and open work in words", async () => {
    const { WorkedPathsTable, charter } = await load();
    const report: PathsReport = {
      caseCount: 2,
      closedCaseCount: 1,
      variants: [
        variant("grade>human_review:human+info>decision_notice>payment~>crm_settle", 1, { outcomes: { approved: 0, denied: 1, open: 0 } }),
        variant("grade>human_review+info>(open)", 1, { closedCases: 0, medianCycleMs: null, outcomes: { approved: 0, denied: 0, open: 1 } }),
      ],
      edges: [],
      untraversed: [],
    };
    const html = renderToStaticMarkup(createElement(WorkedPathsTable, { report, charter }));
    expect(html).toContain("human decision, after information request");
    expect(html).toMatch(/<li class="wp-tok wp-tok-skipped"[^>]*><span class="wp-tok-step">payment<\/span><span class="wp-tok-note">skipped<\/span><\/li>/);
    expect(html).toContain("information requested, undecided");
    expect(html).toContain("still open");
    expect(html).toContain("not closed");
    expect(html).toContain("1 undecided");
    expect(html).toContain("1 denied");
  });

  it("draws a self-loop and a back-edge as dashed arcs, and still lists a pair whose step the charter lacks", async () => {
    const { PathsCanvas, charter } = await load();
    const report: PathsReport = {
      caseCount: 3,
      closedCaseCount: 3,
      variants: [variant("payment>payment>crm_settle", 3, { declared: false, reworkCases: 3 })],
      edges: [
        { from: "payment", to: "payment", count: 3, declared: false },
        { from: "payment", to: "crm_settle", count: 3, declared: true },
        { from: "crm_settle", to: "decision_notice", count: 2, declared: false },
        { from: "payment", to: "ghost_step" as never, count: 1, declared: false },
      ],
      untraversed: [],
    };
    const html = renderToStaticMarkup(createElement(PathsCanvas, { charter, report, idPrefix: "t" }));
    // Legend swatch + two drawable arcs; the pair with an unknown step cannot be drawn.
    expect(html.match(/class="pc-edge pc-edge-undeclared"/g)).toHaveLength(3);
    expect(html).toContain(">! 3</text>");
    expect(html).toContain(">! 2</text>");
    expect(html).not.toContain(">! 1</text>");
    // …but it is in the text equivalent, so nothing is only in the drawing or only missing from it.
    expect(html).toMatch(/ghost_step <span class="pc-id">ghost_step<\/span><\/td><td class="num">1<\/td>/);
    expect(html.match(/Observed, not declared by the charter/g)).toHaveLength(3);
    // The self-loop is a curve above the card (no straight segments); every path has finite coordinates.
    const arcs = [...html.matchAll(/class="pc-edge pc-edge-undeclared" d="([^"]+)"/g)].map((m) => m[1]);
    expect(arcs.some((d) => /^M[\d.]+,[\d.]+ C/.test(d))).toBe(true);
    for (const d of arcs) expect(d).not.toMatch(/NaN|undefined|Infinity/);
    expect(html).toContain("3 done");
    expect(html).toContain("0 done");
  });

  it("links at most 20 claims per path and says how many are left, with ids escaped in the URL", async () => {
    const { WorkedPathsTable, charter } = await load();
    const many = variant("intake>human_review:auto", 23);
    many.caseIds = [`CLM "x"/<y>`, ...many.caseIds.slice(1)];
    const html = renderToStaticMarkup(createElement(WorkedPathsTable, { report: { caseCount: 23, closedCaseCount: 23, variants: [many], edges: [], untraversed: [] }, charter }));
    expect(html.match(/href="\/claims\//g)).toHaveLength(20);
    expect(html).toContain("and 3 more");
    expect(html).toContain('href="/claims/CLM%20%22x%22%2F%3Cy%3E"');
    expect(html).not.toContain("<y>");
  });

  it("renders an empty state for an empty report", async () => {
    const { WorkedPathsTable, charter } = await load();
    const html = renderToStaticMarkup(createElement(WorkedPathsTable, { report: { caseCount: 0, closedCaseCount: 0, variants: [], edges: [], untraversed: [] }, charter }));
    expect(html).toContain("No paths yet");
    expect(html).not.toContain("<table");
  });
});
