/**
 * Metric primitives of the eval harness: every number in evals/reports/*.md comes through these functions.
 */
import { describe, expect, it } from "vitest";
import {
  accuracy,
  checkThreshold,
  confusionMatrix,
  mean,
  mergeCounts,
  microRecall,
  percentile,
  perClassStats,
  rate,
  ratio,
  readMetric,
} from "../../evals/lib/metrics";

describe("ratio / accuracy / rate", () => {
  it("returns null (not 0 or NaN) when there is nothing to measure", () => {
    expect(ratio(0, 0)).toEqual({ value: null, hits: 0, total: 0 });
    expect(accuracy([])).toEqual({ value: null, hits: 0, total: 0 });
    expect(rate([], () => true).value).toBeNull();
  });

  it("counts exact matches", () => {
    const r = accuracy([
      { expected: "approve", actual: "approve" },
      { expected: "deny", actual: "investigate" },
      { expected: "investigate", actual: "investigate" },
      { expected: "deny", actual: "deny" },
    ]);
    expect(r).toEqual({ value: 0.75, hits: 3, total: 4 });
  });

  it("rate applies the predicate", () => {
    expect(rate([1, 2, 3, 4, 5], (n) => n % 2 === 1)).toEqual({ value: 0.6, hits: 3, total: 5 });
  });
});

describe("microRecall", () => {
  it("pools required items across cases (micro average), ignoring cases with nothing required", () => {
    const r = microRecall([
      { required: ["A", "B"], found: ["A", "X"] }, // 1/2
      { required: ["C"], found: ["C"] }, // 1/1
      { required: [], found: ["Z"] }, // contributes nothing
    ]);
    expect(r).toEqual({ value: 2 / 3, hits: 2, total: 3 });
  });

  it("de-duplicates required items within a case and tolerates extra findings", () => {
    expect(microRecall([{ required: ["A", "A"], found: ["A", "B", "C"] }])).toEqual({ value: 1, hits: 1, total: 1 });
  });

  it("is null when nothing is required anywhere", () => {
    expect(microRecall([{ required: [], found: [] }]).value).toBeNull();
  });
});

describe("confusionMatrix + perClassStats", () => {
  const labels = ["approve", "deny", "investigate"] as const;
  const cm = confusionMatrix(labels, [
    { expected: "approve", actual: "approve" },
    { expected: "approve", actual: "approve" },
    { expected: "approve", actual: "deny" },
    { expected: "deny", actual: "deny" },
    { expected: "investigate", actual: "approve" },
    { expected: "investigate", actual: "none" },
  ]);

  it("tallies matrix[expected][actual] and keeps unknown predictions separate", () => {
    expect(cm.matrix.approve).toEqual({ approve: 2, deny: 1, investigate: 0 });
    expect(cm.matrix.deny).toEqual({ approve: 0, deny: 1, investigate: 0 });
    expect(cm.matrix.investigate).toEqual({ approve: 1, deny: 0, investigate: 0 });
    expect(cm.unlabeled).toEqual({ approve: 0, deny: 0, investigate: 1 });
    expect(cm.total).toBe(6);
  });

  it("derives one-vs-rest precision/recall/F1 (an unknown prediction counts against recall)", () => {
    const [approve, deny, investigate] = perClassStats(cm);
    expect(approve).toMatchObject({ label: "approve", support: 3, precision: 2 / 3, recall: 2 / 3 });
    expect(approve.f1).toBeCloseTo(2 / 3);
    expect(deny).toMatchObject({ support: 1, precision: 0.5, recall: 1 });
    expect(deny.f1).toBeCloseTo(2 / 3);
    expect(investigate).toMatchObject({ support: 2, precision: null, recall: 0, f1: null });
  });

  it("rejects an expected label outside the label set", () => {
    expect(() => confusionMatrix(labels, [{ expected: "pay" as never, actual: "approve" }])).toThrow(/not one of/);
  });
});

describe("percentile / mean / mergeCounts", () => {
  it("uses nearest-rank percentiles", () => {
    const xs = [15, 20, 35, 40, 50];
    expect(percentile(xs, 50)).toBe(35);
    expect(percentile(xs, 95)).toBe(50);
    expect(percentile(xs, 0)).toBe(15);
    expect(percentile([], 50)).toBeNull();
  });

  it("means and merges counts", () => {
    expect(mean([1, 2, 3, 6])).toBe(3);
    expect(mean([])).toBeNull();
    expect(mergeCounts({ simulated: 2 }, { simulated: 1, llm: 4 })).toEqual({ simulated: 3, llm: 4 });
  });
});

describe("threshold gate", () => {
  it("passes inside [min, max] and fails outside, naming the bound", () => {
    expect(checkThreshold("a", 0.9, { min: 0.85 }).pass).toBe(true);
    expect(checkThreshold("a", 0.8, { min: 0.85 })).toMatchObject({ pass: false, note: "below min 0.85" });
    expect(checkThreshold("fp", 3, { max: 2 })).toMatchObject({ pass: false, note: "above max 2" });
    expect(checkThreshold("fp", 0, { max: 2 }).pass).toBe(true);
  });

  it("fails an unmeasured metric instead of silently passing", () => {
    expect(checkThreshold("a", null, { min: 0 })).toMatchObject({ pass: false, note: "not measured" });
  });

  it("reads dotted paths, unwrapping Ratio objects", () => {
    const metrics = { routing: { routingAccuracy: ratio(4, 5), straightThroughFalsePositives: 2 }, extraction: { amountExactMatch: ratio(0, 0) } };
    expect(readMetric(metrics, "routing.routingAccuracy")).toBe(0.8);
    expect(readMetric(metrics, "routing.straightThroughFalsePositives")).toBe(2);
    expect(readMetric(metrics, "extraction.amountExactMatch")).toBeNull();
    expect(readMetric(metrics, "routing.nope")).toBeNull();
  });
});
