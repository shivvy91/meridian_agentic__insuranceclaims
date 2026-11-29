/**
 * Pure metric primitives for the evaluation harness. No I/O, no pipeline knowledge — unit-tested in
 * tests/evals/metrics.test.ts. Every ratio returns null (not 0, not NaN) when it has no denominator, so an
 * empty slice reads as "not measured" instead of "failed".
 */

export interface Ratio {
  /** null when `total` is 0. */
  value: number | null;
  hits: number;
  total: number;
}

export function ratio(hits: number, total: number): Ratio {
  return { value: total > 0 ? hits / total : null, hits, total };
}

/** Share of pairs where predicted === expected. */
export function accuracy<T>(pairs: readonly { expected: T; actual: T }[]): Ratio {
  return ratio(pairs.filter((p) => p.expected === p.actual).length, pairs.length);
}

/** Share of items satisfying a predicate. */
export function rate<T>(items: readonly T[], predicate: (item: T) => boolean): Ratio {
  return ratio(items.filter(predicate).length, items.length);
}

/**
 * Micro-averaged recall of required items: Σ|required ∩ found| / Σ|required| across cases. Cases with nothing
 * required contribute nothing (they cannot be "recalled").
 */
export function microRecall<T>(cases: readonly { required: readonly T[]; found: readonly T[] }[]): Ratio {
  let hits = 0;
  let total = 0;
  for (const c of cases) {
    const found = new Set(c.found);
    for (const r of new Set(c.required)) {
      total += 1;
      if (found.has(r)) hits += 1;
    }
  }
  return ratio(hits, total);
}

export interface ConfusionMatrix<L extends string> {
  labels: readonly L[];
  /** matrix[expected][actual] = count. Actuals outside `labels` are counted in `unlabeled`. */
  matrix: Record<L, Record<L, number>>;
  /** Per expected label: predictions that were not one of `labels` (e.g. the pipeline never produced one). */
  unlabeled: Record<L, number>;
  total: number;
}

export function confusionMatrix<L extends string>(labels: readonly L[], pairs: readonly { expected: L; actual: string }[]): ConfusionMatrix<L> {
  const known = new Set<string>(labels);
  const matrix = Object.fromEntries(labels.map((e) => [e, Object.fromEntries(labels.map((a) => [a, 0]))])) as Record<L, Record<L, number>>;
  const unlabeled = Object.fromEntries(labels.map((e) => [e, 0])) as Record<L, number>;
  let total = 0;
  for (const { expected, actual } of pairs) {
    if (!known.has(expected)) throw new Error(`confusionMatrix: expected label "${expected}" is not one of ${labels.join(", ")}`);
    total += 1;
    if (known.has(actual)) matrix[expected][actual as L] += 1;
    else unlabeled[expected] += 1;
  }
  return { labels, matrix, unlabeled, total };
}

export interface ClassStats {
  label: string;
  support: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
}

/** One-vs-rest precision / recall / F1 per label from a confusion matrix. */
export function perClassStats<L extends string>(cm: ConfusionMatrix<L>): ClassStats[] {
  return cm.labels.map((label) => {
    const tp = cm.matrix[label][label];
    const support = cm.labels.reduce((s, a) => s + cm.matrix[label][a], 0) + cm.unlabeled[label];
    const predicted = cm.labels.reduce((s, e) => s + cm.matrix[e][label], 0);
    const precision = predicted > 0 ? tp / predicted : null;
    const recall = support > 0 ? tp / support : null;
    const f1 = precision !== null && recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null;
    return { label, support, precision, recall, f1 };
  });
}

/** Nearest-rank percentile (p in 0..100) of a sample; null for an empty sample. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1];
}

export function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
}

/** Adds counts from `b` into a copy of `a`. */
export function mergeCounts(a: Readonly<Record<string, number>>, b: Readonly<Record<string, number>>): Record<string, number> {
  const out: Record<string, number> = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = (out[k] ?? 0) + v;
  return out;
}

/* ───────────────────────────── Threshold gate ───────────────────────────── */

export interface ThresholdRule {
  min?: number;
  max?: number;
}

export interface ThresholdOutcome {
  metric: string;
  value: number | null;
  rule: ThresholdRule;
  pass: boolean;
  /** Why it failed (or "not measured"). */
  note?: string;
}

/**
 * A metric passes when it is measured and within [min, max]. An unmeasured metric (null) fails: a gate that
 * silently passes when its slice is empty would hide a broken dataset.
 */
export function checkThreshold(metric: string, value: number | null, rule: ThresholdRule): ThresholdOutcome {
  if (value === null || !Number.isFinite(value)) return { metric, value, rule, pass: false, note: "not measured" };
  if (rule.min !== undefined && value < rule.min) return { metric, value, rule, pass: false, note: `below min ${rule.min}` };
  if (rule.max !== undefined && value > rule.max) return { metric, value, rule, pass: false, note: `above max ${rule.max}` };
  return { metric, value, rule, pass: true };
}

/** Resolves a dotted path ("verification.recommendationAccuracy") in a nested metric object; Ratio → its value. */
export function readMetric(metrics: unknown, path: string): number | null {
  let node: unknown = metrics;
  for (const key of path.split(".")) {
    if (node === null || typeof node !== "object" || !(key in (node as Record<string, unknown>))) return null;
    node = (node as Record<string, unknown>)[key];
  }
  if (typeof node === "number") return node;
  if (node && typeof node === "object" && "value" in node) {
    const v = (node as { value: unknown }).value;
    return typeof v === "number" ? v : null;
  }
  return null;
}
