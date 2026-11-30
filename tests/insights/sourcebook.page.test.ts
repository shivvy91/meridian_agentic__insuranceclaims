/**
 * /insights/sourcebook rendered to static markup.
 *
 * First against a real service (simulated LLM, mock integrations) as documents are loaded, drafted from, filed and
 * accepted; then against a facade that returns hostile stored data, to pin escaping and the states the real
 * extractor does not produce (llm mode, injection suspected, a finding about no step).
 *
 * The frame's SyntheticBanner is wrapped (not replaced), so the wiring is pinned whether or not it prints anything.
 */
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { makeInsightDeps } from "../helpers";
import { DEFAULT_PROCESS_CHARTER } from "@/agents/assayer/charter";
import type { MeridianService } from "@/core/service";
import type { CharterAmendment, CohortStatus, DraftingRun, SourceDocument } from "@/core/types";

const state = vi.hoisted(() => ({ service: undefined as unknown, banner: [] as { cohort: { loaded: boolean }; liveClaims?: number }[] }));

// Keep the real runtime (the helper builds real services from it) and replace only the process singleton.
vi.mock("@/core/runtime", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/core/runtime")>()), getMeridian: () => state.service }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined, replace: () => undefined, back: () => undefined, prefetch: () => undefined }),
  usePathname: () => "/insights/sourcebook",
}));
vi.mock("@/components/insights/frame", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/insights/frame")>();
  const react = await import("react");
  return {
    ...actual,
    SyntheticBanner: (props: { cohort: CohortStatus; liveClaims?: number }) => {
      state.banner.push(props);
      return react.createElement("div", { "data-banner-slot": props.cohort.loaded ? "cohort" : "none" }, react.createElement(actual.SyntheticBanner, props));
    },
  };
});

async function renderPage(): Promise<string> {
  const Page = (await import("@/app/insights/sourcebook/page")).default as () => Promise<ReactElement>;
  return renderToStaticMarkup(await Page());
}

/** Page text without stylesheets. */
const withoutStyles = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "");
const occurrences = (html: string, needle: string) => html.split(needle).length - 1;

const ANALYST = "process.analyst";

afterEach(() => {
  state.banner.length = 0;
});

describe("/insights/sourcebook on an empty store", () => {
  beforeAll(() => {
    state.service = makeInsightDeps().meridian;
  });

  it("renders the frame, an empty state, the sample loader and the add form", async () => {
    const html = await renderPage();
    expect(html).toContain('<h1 class="page-title">Sourcebook</h1>');
    expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*href="\/insights\/sourcebook"|<a[^>]*href="\/insights\/sourcebook"[^>]*aria-current="page"/);
    expect(occurrences(html, 'aria-current="page"')).toBe(1);
    expect(html).toContain("No source documents yet");
    expect(html).not.toContain("<table");
    expect(html).toContain("Load sample sources");
    // The form: title, kind (four options), text, and its limit.
    expect(html).toMatch(/<label class="label" for="[^"]+">Title<\/label><input[^>]*maxLength="120"/);
    expect(html.match(/<option value="(procedure|interview_notes|policy_memo|regulation_excerpt)"/g)).toHaveLength(4);
    expect(html).toMatch(/<textarea[^>]*class="textarea sb-textarea"/);
    expect(html).toContain("of 20,000 characters");
    expect(html).toContain('<button type="submit" class="btn btn-primary" aria-busy="false">Add source</button>');
    expect(html).toContain('<style data-precedence="default" data-href="meridian-insights-sourcebook">');
    expect(html).toContain('data-banner-slot="none"');
    expect(state.banner).toHaveLength(1);
    expect(state.banner[0].cohort.loaded).toBe(false);
  });

  it("states every limit of the feature in the page copy", async () => {
    const text = withoutStyles(await renderPage());
    // A finding is a draft; filing and acceptance are two separate human actions.
    expect(text).toContain("A finding is a draft.");
    expect(text).toMatch(/Nothing in the charter changes until a person files a finding as an amendment <em>and<\/em> a person accepts that\s+amendment/);
    // The quotation proves presence, not truth.
    expect(text).toContain("A verified quotation proves the sentence is in the document, not that the document is right.");
    expect(text).toContain("It does not check that the statement follows from the quotation");
    // Declared only.
    expect(text).toContain("A control accepted from the Sourcebook is declared only.");
    expect(text).toContain("No evaluator checks claims against it until someone writes one");
    // The simulation is rule-based and recall-limited, and labelled.
    expect(text).toContain("Without a model, the drafter is a rule-based extractor with limited recall.");
    expect(text).toContain("simulated (rule-based extractor)");
    // What is not built.
    expect(text).toContain("There is no interview agent, no screen recording and no file upload.");
    expect(text).toContain("it is never taken from the model");
    // House rules for insight pages.
    expect(text.toLowerCase()).not.toContain("happy path");
    expect(text.toLowerCase()).not.toContain("root cause");
    expect(text).not.toContain("%");
  });
});

describe("/insights/sourcebook as documents are loaded, drafted from, filed and decided", () => {
  let meridian: MeridianService;
  let memo: SourceDocument;
  let notes: SourceDocument;

  beforeAll(async () => {
    meridian = makeInsightDeps().meridian;
    state.service = meridian;
    [memo, notes] = await meridian.loadSampleSources(ANALYST);
  });

  it("lists the documents with title, kind, size, fingerprint, synthetic flag and who added them", async () => {
    const html = await renderPage();
    expect(html).toContain("<caption>2 source documents, oldest first.");
    expect(html).toMatch(/<th scope="row"><span class="mono sb-nowrap">SRC-001<\/span><span class="sb-sub sb-title">Claims desk procedure memo<\/span><\/th><td>Procedure<\/td>/);
    expect(html).toMatch(/<span class="mono sb-nowrap">SRC-002<\/span><span class="sb-sub sb-title">Adjuster interview notes<\/span><\/th><td>Interview notes<\/td>/);
    expect(html).toContain(`<td class="num">${memo.chars.toLocaleString("en-US")}</td>`);
    expect(html).toContain(`<code class="mono sb-nowrap" title="${memo.sha256}">${memo.sha256.slice(0, 12)}</code>`);
    expect(html).not.toContain(memo.sha256.slice(0, 13) + "<");
    expect(occurrences(html, ">Synthetic</span>")).toBe(2);
    expect(occurrences(html, `<span class="mono sb-nowrap">${ANALYST}</span><span class="sb-sub"><time dateTime="${memo.addedAt}">`)).toBe(2);
    expect(occurrences(html, "Not drafted yet")).toBe(2);
    expect(occurrences(html, ">Draft findings</button>")).toBe(2);
    expect(html).toContain("No document has been drafted from yet.");
    // The document text is not on the page until a finding quotes it.
    expect(html).not.toContain("annual privacy training");
  });

  it("shows the latest run per source: mode, findings by charter step, statuses, quotations and the rejected summary", async () => {
    const first = await meridian.draftFromSource(memo.id, ANALYST);
    await meridian.draftFromSource(notes.id, ANALYST);
    const html = await renderPage();
    const text = withoutStyles(html);

    expect(html).toContain('<section class="card" id="draft-SRC-001" aria-labelledby="draft-SRC-001-title">');
    expect(html).toContain('<section class="card" id="draft-SRC-002"');
    expect(occurrences(html, '<span class="badge badge-neutral badge-keepcase" title="Drafted by fixed patterns, not by a model. Recall is limited.">simulated (rule-based extractor)</span>')).toBe(2);
    expect(html).toContain('<span class="badge badge-neutral badge-keepcase">charter v1.0.0</span>');
    expect(html).toMatch(/<a class="mono sb-nowrap" href="#draft-SRC-001">DRF-001<\/a><span class="sb-sub">11 findings kept<\/span>/);
    expect(occurrences(html, ">Draft again</button>")).toBe(2);

    // Grouped by charter step, in charter order, with the step id.
    const steps = [...html.matchAll(/<h3 class="sb-step">([^<]+)<span class="mono">([a-z_]+)<\/span>/g)].map((m) => m[2]);
    expect(steps.slice(0, 7)).toEqual(["intake", "acknowledge", "verify", "human_review", "decision_notice", "payment", "compliance_close"]);
    expect(html).toMatch(/<section aria-label="Findings for Acknowledge &amp; send forms"><h3 class="sb-step">Acknowledge &amp; send forms<span class="mono">acknowledge<\/span><span class="small muted">3 findings<\/span>/);

    // Statuses.
    expect(html).toContain('<span class="badge badge-neutral badge-keepcase" title="Near-identical wording to a control the charter already declares">already covered by CTRL-ACK-15D</span>');
    expect(html).toContain("already covered by CTRL-POL-INFORCE");
    expect(occurrences(html, ">New</span>")).toBe(first.findings.filter((f) => f.status === "new").length + 10);
    // Kinds, with the control kind next to a control.
    expect(html).toMatch(/<span class="mono">F-6<\/span><span class="badge badge-accent">Control<\/span><span class="badge badge-neutral">four-eyes<\/span>/);
    expect(html).toContain('<span class="badge badge-warning">Exception path</span>');
    expect(html).toContain('<span class="badge badge-info">Open question</span>');

    // Statement, then the quotation with its offsets.
    const f6 = first.findings[5];
    expect(html).toContain(`<p class="sb-statement">${f6.statement}</p><blockquote class="sb-quote"><p>${f6.quote}</p><footer>Quoted from <span class="mono">SRC-001</span>, characters <span class="tabular">${f6.start}</span>–<span class="tabular">${f6.end}</span>.`);
    // The registry reference, attached by code.
    expect(html).toMatch(/title="Attached by code because the quotation cites this entry of the regulatory registry; never taken from the model">NAIC MDL-902 §6C<\/span>/);
    // A company deadline without a registry reference says so.
    expect(occurrences(text, "A deadline with no entry of the regulatory registry behind it")).toBe(1);

    // "File as amendment" only on new control findings: 7 in the memo, 6 in the notes.
    expect(occurrences(html, ">File as amendment</button>")).toBe(13);
    expect(occurrences(text, "Only a control finding can be filed as an amendment.")).toBe(6);

    // The rejected summary: six reasons with their labels; the memo has one obligation on no step.
    for (const label of ["quote not found in source", "number not in quote", "unsafe text", "duplicate", "over limit", "invalid step"]) expect(occurrences(html, `<dt>${label}</dt>`)).toBe(2);
    expect(html).toContain('<div class="sb-hit"><dt>invalid step</dt><dd>1</dd></div>');
    expect(text).toContain("1 drafted entry was rejected and is not shown.");
    expect(text).toContain("No drafted entry was rejected in this run.");
    expect(text).toContain("Drafted by the rule-based extractor, not by a model.");
    expect(text).not.toContain("%");
  });

  it("shows a filed finding with a link to its amendment, and then the decision", async () => {
    const [, memoRun] = await meridian.listDraftingRuns();
    expect(memoRun.sourceId).toBe(memo.id);
    const amendment = await meridian.fileFinding(memoRun.id, "F-1", ANALYST);

    let html = await renderPage();
    expect(html).toContain('<span class="badge badge-success badge-keepcase">filed as AMD-SRC.INTAKE-001</span><a class="small" href="/charter#proposal-AMD-SRC.INTAKE-001">proposed, awaiting a decision</a>');
    expect(occurrences(html, ">File as amendment</button>")).toBe(12);
    expect(html).not.toContain("the active charter is v1.1.0");

    await meridian.resolveAmendment(amendment.id, "accepted", "governance.lead");
    html = await renderPage();
    expect(html).toContain('href="/charter#proposal-AMD-SRC.INTAKE-001">accepted by governance.lead</a>');
    expect(html).toContain('<span class="badge badge-accent badge-keepcase">v1.1.0</span>');
    // Both runs were drafted against the earlier version: the page says the statuses are from then.
    expect(occurrences(withoutStyles(html), "Drafted against charter v1.0.0; the active charter is v1.1.0.")).toBe(2);
  });

  it("shows only the latest run of a source and counts the earlier ones", async () => {
    const again = await meridian.draftFromSource(memo.id, ANALYST);
    const html = await renderPage();
    expect(html).toContain(`<span class="mono">${again.id}</span>`);
    expect(html).toContain("; 1 earlier run on file");
    expect(html).toMatch(/<a class="mono sb-nowrap" href="#draft-SRC-001">DRF-003<\/a><span class="sb-sub">11 findings kept, 2 runs on file<\/span>/);
    // The accepted control now covers its own sentence.
    expect(html).toContain("already covered by CTRL-SRC-001-1");
    expect(occurrences(html, 'id="draft-SRC-001"')).toBe(1);
  });
});

describe("/insights/sourcebook over hostile stored data", () => {
  const AT = "2026-11-30T12:00:00.000Z";
  const XSS = '<script>alert("x")</script>';
  const source: SourceDocument = { id: "SRC-001", title: `${XSS} "><img src=x onerror=alert(1)>`, kind: "policy_memo", text: "irrelevant", chars: 10, sha256: "f".repeat(64), addedBy: `<b>${ANALYST}</b>`, addedAt: AT, synthetic: false };
  const run: DraftingRun = {
    id: "DRF-009",
    sourceId: "SRC-001",
    sourceSha256: "f".repeat(64),
    at: AT,
    requestedBy: "<i>someone</i>",
    mode: "llm",
    charterVersion: "1.0.0",
    findings: [
      { id: "F-1", kind: "control", step: "payment", statement: `Pay now ${XSS}`, quote: `Quoted </blockquote>${XSS}`, start: 3, end: 40, controlKind: "precondition", status: "new" },
      { id: "F-2", kind: "open_question", step: null, statement: "Who decides this is not known.", quote: "Who decides?", start: 41, end: 53, status: "new" },
      { id: "F-3", kind: "control", step: "payment", statement: "Filed one.", quote: "Filed one.", start: 60, end: 70, controlKind: "evidence", status: "filed", amendmentId: 'AMD-SRC.PAYMENT-001"><script>' },
    ],
    rejected: [
      { reason: "quote_not_found", count: 3 },
      { reason: "ungrounded_number", count: 2 },
      { reason: "unsafe_text", count: 4 },
      { reason: "duplicate_in_run", count: 0 },
      { reason: "over_limit", count: 175 },
      { reason: "invalid_step", count: 1 },
    ],
    injectionSuspected: true,
    notes: [`A note with ${XSS}`],
  };
  const fake = {
    listSources: async () => [source],
    listDraftingRuns: async () => [run],
    getCharter: async () => structuredClone(DEFAULT_PROCESS_CHARTER),
    cohortStatus: async (): Promise<CohortStatus> => ({ loaded: true, generator: "proving-cohort/1", seed: 7, waves: 2, claims: 70, dayZero: AT, endsAt: AT, plantedEffects: ["3 late reviews"] }),
    listAmendments: async (): Promise<CharterAmendment[]> => [],
  };

  beforeAll(() => {
    state.service = fake;
  });

  it("escapes every stored string and never emits a script element", async () => {
    const html = await renderPage();
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<i>someone</i>");
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(html).toContain("Quoted &lt;/blockquote&gt;");
    expect(occurrences(html, "<blockquote")).toBe(3);
    // A hostile amendment id cannot leave the href.
    expect(html).toContain('href="/charter#proposal-AMD-SRC.PAYMENT-001%22%3E%3Cscript%3E"');
  });

  it("labels a model-drafted run, the injection flag, a finding about no step and the rejected counts", async () => {
    const html = await renderPage();
    const text = withoutStyles(html);
    expect(html).toContain('<span class="badge badge-accent badge-keepcase" title="Drafted by the configured model">llm</span>');
    expect(text).toContain("<strong>Injection suspected.</strong>");
    expect(text).toMatch(/drafting still ran, and nothing a document says can\s+do more than produce findings that pass the checks below/);
    expect(html).toMatch(/<section aria-label="Findings for No charter step"><h3 class="sb-step">No charter step<span class="small muted">1 finding<\/span>/);
    expect(text).toContain("185 drafted entries were rejected and are not shown.");
    expect(html).toContain('<div class="sb-hit"><dt>over limit</dt><dd>175</dd></div>');
    expect(html).toContain("<div><dt>duplicate</dt><dd>0</dd></div>");
    expect(html).toContain(">Pasted</span>");
    // One new control finding, so one file button; the filed one links out without a known status.
    expect(occurrences(html, ">File as amendment</button>")).toBe(1);
    expect(text).toContain("open on the Process Charter page");
  });

  it("passes the facade's cohort status to the banner", async () => {
    const html = await renderPage();
    expect(html).toContain('data-banner-slot="cohort"');
    expect(state.banner[0].cohort.loaded).toBe(true);
    expect(html).toContain("Synthetic cohort");
  });
});
