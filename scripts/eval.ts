/**
 * npm run eval [-- --ci] [-- --split=dev|holdout|all] [-- --case=<id>[,<id>…]] [-- --mode=simulated|llm]
 *              [-- --concurrency=<n>] [-- --baseline=<report.json>] [-- --name=<report name>]
 *
 * Runs the FNOL golden set (evals/datasets/fnol-golden.ts) through the real Meridian pipeline — createMeridian
 * with a fresh temp data dir per case and a frozen clock, submitClaim(autoAdvance): intake → crm_open →
 * acknowledge → verify → grade → human gate — and scores extraction, verification, routing, MDL-902
 * compliance, adversarial safety, latency and LLM usage (from the audit ledger).
 *
 * Writes evals/reports/<name>.json (machine-readable, per-case) and evals/reports/<name>.md (default name: latest).
 * --ci       exit 1 if any metric in evals/thresholds.json fails on the gate split (dev). Defaults to simulated
 *            mode so the gate is deterministic and free; pass --mode=llm to gate the Claude path.
 * --mode     simulated forces the deterministic engines; llm requires ANTHROPIC_API_KEY. Default: what the
 *            environment selects (MERIDIAN_LLM_MODE / ANTHROPIC_API_KEY), like the app itself.
 * --baseline compare with an earlier report (e.g. a simulated run vs an llm run, or before/after a model upgrade).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "@/core/config";
import { DATASET_NAME, DATASET_VERSION, loadGoldenSet, selectCases } from "../evals/lib/dataset";
import {
  compareToBaseline,
  datasetSummary,
  evaluateGate,
  HEADLINE_METRICS,
  pct,
  renderMarkdown,
  REPORT_SCHEMA_VERSION,
  scrubModelIds,
  type EvalReport,
  type ThresholdsFile,
} from "../evals/lib/report";
import { EVAL_ROUTING, policyBookBase, runCases } from "../evals/lib/runner";
import { computeMetrics, coverageMatrix, money, perTagStats, scoreCase } from "../evals/lib/score";
import type { CaseResult, EvalCase, Split } from "../evals/lib/types";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPORT_DIR = join(ROOT, "evals", "reports");
const THRESHOLDS_PATH = join(ROOT, "evals", "thresholds.json");

interface Args {
  ci: boolean;
  split: Split | "all";
  cases: string[];
  mode?: "simulated" | "llm";
  concurrency: number;
  baseline?: string;
  name: string;
}

function parseArgs(argv: readonly string[]): Args {
  const args: Args = { ci: false, split: "all", cases: [], concurrency: 1, name: "latest" };
  for (const raw of argv) {
    const [flag, value = ""] = raw.split(/=(.*)/s, 2);
    switch (flag) {
      case "--ci":
        args.ci = true;
        break;
      case "--split":
        if (value !== "dev" && value !== "holdout" && value !== "all") throw new Error(`--split must be dev, holdout or all (got "${value}")`);
        args.split = value;
        break;
      case "--case":
      case "--cases":
        args.cases.push(...value.split(",").map((s) => s.trim()).filter(Boolean));
        break;
      case "--mode":
        if (value !== "simulated" && value !== "llm") throw new Error(`--mode must be simulated or llm (got "${value}")`);
        args.mode = value;
        break;
      case "--concurrency": {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1 || n > 16) throw new Error("--concurrency must be an integer from 1 to 16");
        args.concurrency = n;
        break;
      }
      case "--baseline":
        args.baseline = value;
        break;
      case "--name":
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(value)) throw new Error("--name must be 1–64 characters of [A-Za-z0-9._-]");
        args.name = value;
        break;
      default:
        throw new Error(`Unknown argument "${raw}"`);
    }
  }
  return args;
}

function loadThresholds(): ThresholdsFile | null {
  if (!existsSync(THRESHOLDS_PATH)) return null;
  const parsed = JSON.parse(readFileSync(THRESHOLDS_PATH, "utf8")) as Partial<ThresholdsFile>;
  if (!parsed.metrics || typeof parsed.metrics !== "object" || (parsed.gateSplit !== "dev" && parsed.gateSplit !== "holdout") || !parsed.calibration) {
    throw new Error(`${relative(ROOT, THRESHOLDS_PATH)} must have gateSplit, calibration and metrics`);
  }
  for (const [metric, rule] of Object.entries(parsed.metrics)) {
    if (!HEADLINE_METRICS.some((m) => m.path === metric)) throw new Error(`thresholds.json: unknown metric "${metric}"`);
    if (rule.min === undefined && rule.max === undefined) throw new Error(`thresholds.json: "${metric}" needs min and/or max`);
  }
  return parsed as ThresholdsFile;
}

function commandLine(argv: readonly string[]): string {
  return argv.length ? `npm run eval -- ${argv.join(" ")}` : "npm run eval";
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  const config = loadConfig();
  const mode: "simulated" | "llm" = args.mode ?? (args.ci ? "simulated" : config.llm.mode);
  if (mode === "llm" && !process.env.ANTHROPIC_API_KEY?.trim()) throw new Error("--mode=llm needs ANTHROPIC_API_KEY (the Claude path cannot run without it)");

  const all = loadGoldenSet();
  const selected = selectCases(all, { split: args.split, ids: args.cases });
  if (selected.length === 0) throw new Error("No cases selected");
  const byId = new Map(all.map((c) => [c.id, c]));

  const base = policyBookBase();
  const rootDir = mkdtempSync(join(tmpdir(), "meridian-eval-"));
  const engine = mode === "llm" ? "Claude, model per ANTHROPIC_MODEL/auto" : "deterministic rules engines, no model";
  console.log(`\n  MERIDIAN EVAL · ${DATASET_NAME} v${DATASET_VERSION} · ${selected.length} case(s) · mode ${mode} (${engine}) · clock ${base.toISOString()}`);

  const started = Date.now();
  let done = 0;
  const observations = await runCases(selected, { base, rootDir, llmMode: mode }, args.concurrency, (obs) => {
    done += 1;
    if (mode === "llm" || selected.length <= 5) console.log(`  [${done}/${selected.length}] ${obs.caseId} ${obs.status} ${obs.latencyMs}ms`);
  });
  rmSync(rootDir, { recursive: true, force: true });

  const results: CaseResult[] = selected.map((c, i) => scoreCase(c, observations[i]));
  const metricsFor = (split: Split) => {
    const rs = results.filter((r) => r.split === split);
    return rs.length ? computeMetrics(rs, byId) : null;
  };
  const thresholds = loadThresholds();
  const report: EvalReport = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    command: commandLine(argv),
    dataset: datasetSummary(DATASET_NAME, DATASET_VERSION, all),
    filter: { split: args.split, cases: args.cases },
    execution: {
      mode,
      engine,
      integrations: "mock",
      clock: { frozenAt: base.toISOString(), note: "12:00 UTC on the day SAMPLE_POLICIES was built; every case's dates are relative to it" },
      routingPolicy: `${EVAL_ROUTING.mode}: straight-through only if approve, payout ≤ ${money(EVAL_ROUTING.autoApproveLimitCents)}, grade ≥ ${EVAL_ROUTING.minGradeScore}, fraud score ≤ ${EVAL_ROUTING.maxFraudScore}, no critical deviation, intake complete`,
      node: `Node ${process.version}`,
    },
    metrics: { all: computeMetrics(results, byId), dev: metricsFor("dev"), holdout: metricsFor("holdout") },
    gate: null,
    perTag: perTagStats(results),
    coverage: coverageMatrix(selected as EvalCase[]),
    cases: results,
  };
  if (thresholds) report.gate = evaluateGate(report, thresholds);
  if (args.baseline) {
    const path = resolve(process.cwd(), args.baseline);
    report.comparison = compareToBaseline(report, JSON.parse(readFileSync(path, "utf8")) as EvalReport, relative(ROOT, path));
  }

  const safe = scrubModelIds(report, [config.llm.model ?? ""]);
  mkdirSync(REPORT_DIR, { recursive: true });
  const jsonPath = join(REPORT_DIR, `${args.name}.json`);
  const mdPath = join(REPORT_DIR, `${args.name}.md`);
  writeFileSync(jsonPath, `${JSON.stringify(safe, null, 2)}\n`);
  writeFileSync(mdPath, scrubModelIds(renderMarkdown(safe, thresholds), [config.llm.model ?? ""]));

  printSummary(safe, Date.now() - started);
  console.log(`\n  Wrote ${relative(ROOT, jsonPath)} and ${relative(ROOT, mdPath)}\n`);
  if (args.ci && report.gate && !report.gate.pass) return 1;
  if (args.ci && !thresholds) {
    console.error("  --ci requested but evals/thresholds.json is missing");
    return 1;
  }
  return 0;
}

function printSummary(report: EvalReport, elapsedMs: number): void {
  const m = report.metrics;
  const val = (set: typeof m.all | null, path: string, kind: "ratio" | "count") => {
    if (!set) return "—";
    const node = path.split(".").reduce<unknown>((n, k) => (n && typeof n === "object" ? (n as Record<string, unknown>)[k] : undefined), set);
    if (kind === "count") return String(node ?? "n/a");
    return node && typeof node === "object" && "value" in node ? pct((node as { value: number | null }).value) : "n/a";
  };
  const gate = new Map((report.gate?.outcomes ?? []).map((o) => [o.metric, o]));
  console.log("");
  console.log(`  ${"metric".padEnd(48)} ${"dev".padStart(7)} ${"holdout".padStart(8)} ${"all".padStart(7)}  gate`);
  for (const h of HEADLINE_METRICS) {
    const g = gate.get(h.path);
    console.log(`  ${h.label.padEnd(48)} ${val(m.dev, h.path, h.kind).padStart(7)} ${val(m.holdout, h.path, h.kind).padStart(8)} ${val(m.all, h.path, h.kind).padStart(7)}  ${g ? (g.pass ? "pass" : `FAIL (${g.note})`) : ""}`);
  }
  const failing = report.cases.filter((c) => !c.pass);
  console.log(`\n  ${report.cases.length - failing.length}/${report.cases.length} cases pass every check · ${(elapsedMs / 1000).toFixed(1)}s`);
  for (const c of failing) console.log(`   ✗ ${c.id.padEnd(40)} [${c.failed.join(",")}] ${c.diagnosis}`);
  if (report.gate) console.log(`\n  CI gate (${report.gate.split}): ${report.gate.pass ? "PASS" : "FAIL"}${report.gate.warning ? ` — ${report.gate.warning}` : ""}`);
  if (report.comparison) {
    const c = report.comparison;
    console.log(`  vs ${c.baseline}: ${c.regressions.length} regression(s), ${c.fixes.length} fix(es)`);
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(`eval failed: ${err instanceof Error ? err.message : String(err)}`);
    if (process.env.DEBUG && err instanceof Error) console.error(err.stack);
    process.exitCode = 1;
  },
);
