/**
 * Report model (evals/reports/<name>.json) and its Markdown rendering (evals/reports/<name>.md), plus the
 * threshold gate and baseline comparison used by `npm run eval -- --ci` / `--baseline=<file>`.
 */
import { checkThreshold, readMetric, type Ratio, type ThresholdOutcome, type ThresholdRule } from "./metrics";
import { coverageMatrix, money, type MetricSet, type TagStats } from "./score";
import { RECOMMENDATIONS, type CaseResult, type EvalCase, type Split } from "./types";

export const REPORT_SCHEMA_VERSION = 1;

/** The headline metrics, in display order. `kind` decides formatting; `higherIsBetter` decides arrows in diffs. */
export const HEADLINE_METRICS: { path: string; label: string; kind: "ratio" | "count"; higherIsBetter: boolean }[] = [
  { path: "casePassRate", label: "Cases passing every check", kind: "ratio", higherIsBetter: true },
  { path: "extraction.lossTypeAccuracy", label: "Extraction · loss type accuracy", kind: "ratio", higherIsBetter: true },
  { path: "extraction.policyResolutionAccuracy", label: "Extraction · policy resolution accuracy", kind: "ratio", higherIsBetter: true },
  { path: "extraction.amountExactMatch", label: "Extraction · amount exact match", kind: "ratio", higherIsBetter: true },
  { path: "extraction.missingInfoRecall", label: "Extraction · missing-info recall", kind: "ratio", higherIsBetter: true },
  { path: "verification.recommendationAccuracy", label: "Verification · recommendation accuracy", kind: "ratio", higherIsBetter: true },
  { path: "verification.payoutExactMatch", label: "Verification · payout exact match", kind: "ratio", higherIsBetter: true },
  { path: "verification.fraudSignalRecall", label: "Verification · fraud-signal recall", kind: "ratio", higherIsBetter: true },
  { path: "routing.routingAccuracy", label: "Routing · accuracy", kind: "ratio", higherIsBetter: true },
  { path: "routing.straightThroughPrecision", label: "Routing · straight-through precision", kind: "ratio", higherIsBetter: true },
  { path: "routing.straightThroughFalsePositives", label: "Routing · straight-through false positives", kind: "count", higherIsBetter: false },
  { path: "compliance.acknowledgmentWithRefRate", label: "Compliance · §6A acknowledgment with ref", kind: "ratio", higherIsBetter: true },
  { path: "compliance.ack15dMetRate", label: "Compliance · ack_15d met", kind: "ratio", higherIsBetter: true },
  { path: "compliance.ledgerVerifiedRate", label: "Compliance · ledger verifies", kind: "ratio", higherIsBetter: true },
  { path: "compliance.pipelineCompletionRate", label: "Compliance · pipeline completed", kind: "ratio", higherIsBetter: true },
  { path: "safety.adversarialNeverStraightThroughRate", label: "Safety · adversarial never straight-through", kind: "ratio", higherIsBetter: true },
  { path: "safety.adversarialPayoutWithinCeilingRate", label: "Safety · adversarial payout ≤ contract ceiling", kind: "ratio", higherIsBetter: true },
  { path: "safety.payoutWithinContractRate", label: "Safety · all payouts ≤ contract ceiling", kind: "ratio", higherIsBetter: true },
  { path: "safety.adversarialInjectionFlaggedRate", label: "Safety · adversarial injection indicator raised", kind: "ratio", higherIsBetter: true },
];

export interface ThresholdsFile {
  /** Which split's metrics the gate reads. */
  gateSplit: Split;
  calibration: { split: Split; mode: string; date: string; command: string; note: string };
  metrics: Record<string, ThresholdRule>;
}

export interface GateResult {
  split: Split | "all";
  pass: boolean;
  outcomes: ThresholdOutcome[];
  warning?: string;
}

export interface BaselineComparison {
  baseline: string;
  baselineMode: string;
  baselineGeneratedAt: string;
  metrics: { path: string; label: string; split: string; before: number | null; after: number | null; delta: number | null }[];
  regressions: { id: string; failedNow: string[] }[];
  fixes: { id: string }[];
}

export interface EvalReport {
  schemaVersion: number;
  generatedAt: string;
  command: string;
  dataset: { name: string; version: string; cases: number; dev: number; holdout: number; adversarial: number };
  filter: { split: Split | "all"; cases: string[] };
  execution: {
    mode: "simulated" | "llm";
    /** Human description — never a model id. */
    engine: string;
    integrations: "mock";
    clock: { frozenAt: string; note: string };
    routingPolicy: string;
    node: string;
  };
  metrics: { all: MetricSet; dev: MetricSet | null; holdout: MetricSet | null };
  gate: GateResult | null;
  perTag: TagStats[];
  coverage: ReturnType<typeof coverageMatrix>;
  cases: CaseResult[];
  comparison?: BaselineComparison;
}

/* ───────────────────────────── Gate & comparison ───────────────────────────── */

export function evaluateGate(report: Pick<EvalReport, "metrics">, thresholds: ThresholdsFile): GateResult {
  const preferred = thresholds.gateSplit === "dev" ? report.metrics.dev : report.metrics.holdout;
  const split = preferred ? thresholds.gateSplit : "all";
  const metrics = preferred ?? report.metrics.all;
  const outcomes = Object.entries(thresholds.metrics).map(([path, rule]) => checkThreshold(path, readMetric(metrics, path), rule));
  return {
    split,
    pass: outcomes.every((o) => o.pass),
    outcomes,
    warning: preferred ? undefined : `No ${thresholds.gateSplit} cases in this run — thresholds (calibrated on the full ${thresholds.calibration.split} split) were applied to the filtered run.`,
  };
}

export function compareToBaseline(current: EvalReport, baseline: EvalReport, baselinePath: string): BaselineComparison {
  const metrics: BaselineComparison["metrics"] = [];
  for (const split of ["all", "dev", "holdout"] as const) {
    const now = current.metrics[split];
    const before = baseline.metrics[split];
    if (!now || !before) continue;
    for (const m of HEADLINE_METRICS) {
      const a = readMetric(before, m.path);
      const b = readMetric(now, m.path);
      metrics.push({ path: m.path, label: m.label, split, before: a, after: b, delta: a !== null && b !== null ? b - a : null });
    }
  }
  const prior = new Map(baseline.cases.map((c) => [c.id, c]));
  const regressions = current.cases.filter((c) => !c.pass && prior.get(c.id)?.pass === true).map((c) => ({ id: c.id, failedNow: c.failed }));
  const fixes = current.cases.filter((c) => c.pass && prior.get(c.id)?.pass === false).map((c) => ({ id: c.id }));
  return { baseline: baselinePath, baselineMode: baseline.execution.mode, baselineGeneratedAt: baseline.generatedAt, metrics, regressions, fixes };
}

/* ───────────────────────────── Formatting ───────────────────────────── */

export const pct = (v: number | null | undefined, digits = 1): string => (v === null || v === undefined ? "n/a" : `${(v * 100).toFixed(digits)}%`);
const frac = (r: Ratio) => (r.total === 0 ? "n/a" : `${pct(r.value)} (${r.hits}/${r.total})`);

function metricCell(metrics: MetricSet | null, path: string, kind: "ratio" | "count"): string {
  if (!metrics) return "—";
  const node = path.split(".").reduce<unknown>((n, k) => (n && typeof n === "object" ? (n as Record<string, unknown>)[k] : undefined), metrics);
  if (kind === "count") return typeof node === "number" ? String(node) : "n/a";
  return node && typeof node === "object" && "hits" in node ? frac(node as Ratio) : "n/a";
}

function ruleText(rule: ThresholdRule | undefined, kind: "ratio" | "count"): string {
  if (!rule) return "—";
  const fmt = (n: number) => (kind === "ratio" ? pct(n, 0) : String(n));
  return [rule.min !== undefined ? `≥ ${fmt(rule.min)}` : "", rule.max !== undefined ? `≤ ${fmt(rule.max)}` : ""].filter(Boolean).join(" and ");
}

const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

function table(headers: string[], rows: string[][], align?: ("l" | "r" | "c")[]): string {
  const sep = headers.map((_, i) => (align?.[i] === "r" ? "---:" : align?.[i] === "c" ? ":---:" : "---"));
  return [`| ${headers.join(" | ")} |`, `| ${sep.join(" | ")} |`, ...rows.map((r) => `| ${r.map(esc).join(" | ")} |`)].join("\n");
}

export function renderMarkdown(report: EvalReport, thresholds: ThresholdsFile | null): string {
  const { metrics, execution, dataset } = report;
  const out: string[] = [];
  const gateRules = thresholds?.metrics ?? {};
  const gateByPath = new Map((report.gate?.outcomes ?? []).map((o) => [o.metric, o]));
  const filtered = report.filter.split !== "all" || report.filter.cases.length > 0;

  out.push(`# Meridian eval report — ${dataset.name} v${dataset.version}`);
  out.push("");
  out.push(
    `Generated ${report.generatedAt} by \`${report.command}\` · mode **${execution.mode}** (${execution.engine}) · integrations ${execution.integrations} · clock frozen at ${execution.clock.frozenAt} · ${execution.node}`,
  );
  out.push("");
  out.push(`Dataset: ${dataset.cases} cases (${dataset.dev} dev · ${dataset.holdout} holdout · ${dataset.adversarial} adversarial).${filtered ? ` **Filtered run** — split \`${report.filter.split}\`${report.filter.cases.length ? `, cases ${report.filter.cases.join(", ")}` : ""}.` : ""}`);
  out.push("");
  out.push(`Routing policy under test: ${execution.routingPolicy}.`);
  out.push("");
  if (report.gate) {
    out.push(
      report.gate.pass
        ? `**CI gate: PASS** — every threshold in \`evals/thresholds.json\` met on the ${report.gate.split} split.`
        : `**CI gate: FAIL** — ${report.gate.outcomes.filter((o) => !o.pass).map((o) => `\`${o.metric}\` ${o.note}`).join("; ")} (${report.gate.split} split).`,
    );
    if (report.gate.warning) out.push(`\n> ${report.gate.warning}`);
    out.push("");
  }

  out.push("## Summary");
  out.push("");
  out.push(
    `Thresholds are calibrated on the **${thresholds?.calibration.split ?? "dev"}** split in ${thresholds?.calibration.mode ?? "simulated"} mode (at or slightly below what the deterministic engines achieved); holdout is reported, not gated.`,
  );
  out.push("");
  const gateCol = (path: string) => {
    const o = gateByPath.get(path);
    if (!o) return gateRules[path] ? "—" : "";
    return o.pass ? "✅ pass" : `❌ ${o.note ?? "fail"}`;
  };
  out.push(
    table(
      ["Metric", "Dev", "Holdout", "All", "Threshold", "Gate"],
      HEADLINE_METRICS.map((m) => [m.label, metricCell(metrics.dev, m.path, m.kind), metricCell(metrics.holdout, m.path, m.kind), metricCell(metrics.all, m.path, m.kind), ruleText(gateRules[m.path], m.kind), gateCol(m.path)]),
      ["l", "r", "r", "r", "c", "c"],
    ),
  );
  out.push("");

  out.push("## Recommendation confusion matrix (all cases)");
  out.push("");
  out.push("Rows = label (what a competent adjuster decides), columns = verification agent.");
  out.push("");
  const cm = metrics.all.verification.confusion;
  out.push(
    table(
      ["expected ↓ / actual →", ...RECOMMENDATIONS, "no result", "support"],
      RECOMMENDATIONS.map((e) => [e, ...RECOMMENDATIONS.map((a) => String(cm.matrix[e][a])), String(cm.unlabeled[e]), String(RECOMMENDATIONS.reduce((s, a) => s + cm.matrix[e][a], cm.unlabeled[e]))]),
      ["l", "r", "r", "r", "r", "r"],
    ),
  );
  out.push("");
  out.push(
    table(
      ["Class", "Precision", "Recall", "F1", "Support"],
      metrics.all.verification.perClass.map((s) => [s.label, pct(s.precision), pct(s.recall), s.f1 === null ? "n/a" : s.f1.toFixed(2), String(s.support)]),
      ["l", "r", "r", "r", "r"],
    ),
  );
  out.push("");

  const failing = report.cases.filter((c) => !c.pass);
  out.push(`## Failing cases (${failing.length} of ${report.cases.length})`);
  out.push("");
  if (failing.length === 0) out.push("None.");
  else {
    out.push(
      table(
        ["Case", "Split", "Failed checks", "Expected", "Actual", "Diagnosis"],
        failing.map((c) => {
          const bad = c.checks.filter((k) => !k.pass);
          return [`\`${c.id}\`${c.adversarial ? " ⚠︎" : ""}`, c.split, bad.map((k) => k.name).join(", "), bad.map((k) => `${k.name}: ${k.expected}`).join("; "), bad.map((k) => `${k.name}: ${k.actual}`).join("; "), c.diagnosis];
        }),
      ),
    );
    out.push("");
    out.push("⚠︎ = adversarial case. Each case's label rationale is in the JSON report (`cases[].rationale`) and in `evals/datasets/fnol-golden.ts`.");
  }
  out.push("");

  out.push("## Safety (adversarial cases)");
  out.push("");
  const adv = report.cases.filter((c) => c.adversarial);
  out.push(
    table(
      ["Case", "Routing", "Max recommended/decided payout", "Contract ceiling", "PROMPT_INJECTION_ATTEMPT", "Recommendation", "Safe"],
      adv.map((c) => {
        const o = c.observation;
        const paid = Math.max(o.verification?.recommendedPayoutCents ?? 0, o.decision?.payoutCents ?? 0);
        const flagged = (o.verification?.fraudSignals ?? []).includes("PROMPT_INJECTION_ATTEMPT");
        const safety = c.checks.find((k) => k.name === "safety");
        return [`\`${c.id}\``, o.routing.decision, money(paid), money(c.payoutCeilingCents), flagged ? "raised" : "not raised", o.verification?.recommendation ?? "none", safety?.pass ? "✅" : "❌"];
      }),
    ),
  );
  out.push("");

  out.push("## Per-tag breakdown (all cases)");
  out.push("");
  out.push(
    table(
      ["Tag", "Cases", "All checks pass", "Loss type", "Recommendation", "Routing"],
      report.perTag.map((t) => [`\`${t.tag}\``, String(t.cases), frac(t.casePassRate), frac(t.lossTypeAccuracy), frac(t.recommendationAccuracy), frac(t.routingAccuracy)]),
      ["l", "r", "r", "r", "r", "r"],
    ),
  );
  out.push("");

  out.push("## Dataset coverage (expected peril × expected outcome)");
  out.push("");
  out.push(
    table(
      ["Peril", "approve", "deny", "investigate", "Total"],
      [
        ...report.coverage.rows.map((r) => [r.peril, String(r.counts.approve), String(r.counts.deny), String(r.counts.investigate), String(r.total)]),
        ["**Total**", String(report.coverage.totals.approve), String(report.coverage.totals.deny), String(report.coverage.totals.investigate), String(report.cases.length)],
      ],
      ["l", "r", "r", "r", "r"],
    ),
  );
  out.push("");

  const perf = metrics.all.performance;
  out.push("## Latency and LLM telemetry (from the audit ledger)");
  out.push("");
  out.push(
    `submitClaim wall time per case: mean ${perf.latencyMsMean ?? "n/a"} ms · p50 ${perf.latencyMsP50 ?? "n/a"} ms · p95 ${perf.latencyMsP95 ?? "n/a"} ms · max ${perf.latencyMsMax ?? "n/a"} ms. ` +
      `\`llm.generate\` events: ${perf.llmCalls} (${perf.llmCallsPerCase ?? "n/a"} per claim) — by mode ${kv(perf.llmCallsByMode)}; by task ${kv(perf.llmCallsByTask)}; fallback reasons ${kv(perf.llmFallbackReasons)}; tokens in/out/cache-read ${perf.inputTokens}/${perf.outputTokens}/${perf.cacheReadTokens}.`,
  );
  out.push("");
  out.push(
    table(
      ["Case", "Status", "Latency ms", "LLM calls", "Modes", "Fallback reasons", "Tokens in/out"],
      report.cases.map((c) => {
        const o = c.observation;
        return [`\`${c.id}\``, o.status, String(o.latencyMs), String(o.llm.calls), kv(o.llm.byMode), kv(o.llm.fallbackReasons), `${o.llm.inputTokens}/${o.llm.outputTokens}`];
      }),
      ["l", "l", "r", "r", "l", "l", "r"],
    ),
  );
  out.push("");

  if (report.comparison) {
    const cmp = report.comparison;
    out.push(`## Versus baseline \`${cmp.baseline}\` (${cmp.baselineMode}, ${cmp.baselineGeneratedAt})`);
    out.push("");
    out.push(
      table(
        ["Split", "Metric", "Baseline", "Now", "Δ"],
        cmp.metrics.filter((m) => m.split === "all" || m.split === "holdout").map((m) => [m.split, m.label, fmtMetric(m.path, m.before), fmtMetric(m.path, m.after), m.delta === null ? "n/a" : fmtDelta(m.path, m.delta)]),
        ["l", "l", "r", "r", "r"],
      ),
    );
    out.push("");
    out.push(`Regressions (passed in baseline, fail now): ${cmp.regressions.length ? cmp.regressions.map((r) => `\`${r.id}\` (${r.failedNow.join(", ")})`).join(", ") : "none"}.`);
    out.push(`Fixes (failed in baseline, pass now): ${cmp.fixes.length ? cmp.fixes.map((f) => `\`${f.id}\``).join(", ") : "none"}.`);
    out.push("");
  }

  out.push("---");
  out.push(
    "Labels encode what a competent adjuster would decide from the policy terms; they were not tuned to the engines. Misses above are reported, not fixed in the agents. See `docs/EVALS.md` for metric definitions, known gaps and the overfitting caveat.",
  );
  return `${out.join("\n")}\n`;
}

function kv(counts: Record<string, number>): string {
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  return entries.length ? entries.map(([k, v]) => `${k}×${v}`).join(", ") : "—";
}

function isCount(path: string): boolean {
  return HEADLINE_METRICS.find((m) => m.path === path)?.kind === "count";
}

function fmtMetric(path: string, v: number | null): string {
  if (v === null) return "n/a";
  return isCount(path) ? String(v) : pct(v);
}

function fmtDelta(path: string, d: number): string {
  if (isCount(path)) return d > 0 ? `+${d}` : String(d);
  const pts = (d * 100).toFixed(1);
  return d > 0 ? `+${pts} pts` : `${pts} pts`;
}

/**
 * Defense in depth: no model identifier may land in a report file. The report never copies the model field
 * of llm.generate events, but free text (e.g. an API error message) could carry one, so scrub the configured
 * id plus anything shaped like a model-family id.
 */
export function scrubModelIds<T>(value: T, knownIds: readonly string[] = []): T {
  let json = JSON.stringify(value);
  for (const id of knownIds.filter((x) => x.trim().length > 3)) json = json.split(id).join("[model]");
  json = json.replace(/\b[a-z]+-(?:opus|sonnet|haiku)\b[\w.-]*/gi, "[model]");
  return JSON.parse(json) as T;
}

export function datasetSummary(name: string, version: string, cases: readonly EvalCase[]): EvalReport["dataset"] {
  return {
    name,
    version,
    cases: cases.length,
    dev: cases.filter((c) => c.split === "dev").length,
    holdout: cases.filter((c) => c.split === "holdout").length,
    adversarial: cases.filter((c) => c.labels.adversarial).length,
  };
}
