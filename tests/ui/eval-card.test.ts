/**
 * The AI Operations "Offline evaluation" card (src/components/ai/EvalCard.tsx) says what each figure covers: the case
 * count spans every split, the failing cases are located by split, and the threshold verdicts are the gated split's.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EvalCard } from "@/components/ai/EvalCard";
import { parseEvalReport } from "@/core/telemetry";

const REPORT_PATH = "evals/reports/latest.json";

function render(raw: unknown): string {
  const report = parseEvalReport(raw);
  if (!report) throw new Error("fixture did not parse");
  return renderToStaticMarkup(createElement(EvalCard, { load: { status: "ok", report }, reportPath: REPORT_PATH }));
}

const outcome = (metric: string, value: number, rule: { min?: number; max?: number }) => ({ metric, value, rule, pass: true });

/** Shaped like evals/lib/report.ts writes it: run over every split, gate on dev, the failures in holdout. */
const harnessReport = (cases: { split: string; pass: boolean }[]) => ({
  generatedAt: "2026-11-29T16:38:30.845Z",
  filter: { split: "all", cases: [] },
  execution: { mode: "simulated" },
  metrics: { all: {}, dev: {}, holdout: {} },
  gate: { split: "dev", pass: true, outcomes: [outcome("casePassRate", 1, { min: 0.95 }), outcome("routing.straightThroughFalsePositives", 0, { max: 0 })] },
  cases: cases.map((c, i) => ({ id: `c${i}`, ...c })),
});

describe("EvalCard", () => {
  it("labels the gated split, the all-splits case count and where the failures are", () => {
    const html = render(
      harnessReport([
        { split: "dev", pass: true },
        { split: "dev", pass: true },
        { split: "holdout", pass: true },
        { split: "holdout", pass: false },
        { split: "holdout", pass: false },
      ]),
    );
    expect(html).toContain("Mode: simulated");
    expect(html).not.toContain("Split:");
    expect(html).toContain("All thresholds met (dev split)");
    expect(html).toContain("5 cases across all splits (dev 2 · holdout 3)");
    expect(html).toContain("· 2 failing, all in holdout");
    expect(html).toContain(
      "The gate scores the <strong>dev</strong> split only (2 of 2 cases pass), so every thresholded row below is a dev result. Other splits are reported, not gated: holdout 1 of 3 cases pass.",
    );
    expect(html).toContain("Headline metrics · thresholds scored on the dev split");
    // The gate's own values and verdicts are shown unchanged.
    expect(html).toContain("100.0%");
    expect(html).toContain("≤ 0");
  });

  it("splits the failing count when failures fall in more than one split", () => {
    const html = render(
      harnessReport([
        { split: "dev", pass: false },
        { split: "holdout", pass: false },
        { split: "holdout", pass: false },
      ]),
    );
    expect(html).toContain("· 3 failing: dev 1 · holdout 2");
    expect(html).toContain("(0 of 1 cases pass)");
  });

  it("adds no split wording to a report that records no gate split", () => {
    const html = render({ mode: "simulated", metrics: { routingAccuracy: 0.95 }, thresholds: { routingAccuracy: { min: 0.9 } }, cases: [{ pass: true }, { pass: false }] });
    expect(html).toContain("All thresholds met<");
    expect(html).toContain("2 cases");
    expect(html).toContain("· 1 failing");
    expect(html).not.toContain("The gate scores");
    expect(html).not.toContain("thresholds scored on");
  });

  it("describes a run over one split by that split", () => {
    const html = render({ ...harnessReport([{ split: "holdout", pass: true }]), filter: { split: "holdout", cases: [] } });
    expect(html).toContain("1 holdout case<");
    expect(html).toContain("The gate scores the <strong>dev</strong> split only");
  });
});
