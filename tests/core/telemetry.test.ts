/**
 * AI observability (src/core/telemetry.ts): percentile math, fallback classification and histogram, per-agent /
 * per-task / per-claim grouping, opt-in cost, the eval-report reader — and a real demo-pipeline run whose summary
 * must reconcile exactly with the hash-chained ledger it was computed from.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createMeridian } from "@/core/runtime";
import { computeMetrics } from "@/core/metrics";
import {
  classifyFallbackReason,
  estimateLlmCost,
  extractLlmCalls,
  llmTaskOwner,
  parseEvalReport,
  percentile,
  readLlmPrices,
  summarizeAiQuality,
  summarizeLlmTelemetry,
} from "@/core/telemetry";
import type { MeridianService } from "@/core/service";
import type { AuditEvent, ClaimRecord, CalibrationEntry, ExecutionMode, HumanReviewInput } from "@/core/types";
import { DEMO_SCENARIOS } from "@/data/scenarios";
import { AiTracePanel } from "@/components/claim/AiTracePanel";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined, replace: () => undefined, back: () => undefined, prefetch: () => undefined }),
  usePathname: () => "/ai-ops",
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

/* ───────────────────────────── Synthetic events ───────────────────────────── */

let seq = 0;
function llmEvent(args: {
  task: string;
  actor: string;
  mode: "llm" | "simulated";
  claimId?: string;
  fallbackReason?: string;
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number };
  latencyMs?: number;
  model?: string;
  openingAccepted?: boolean;
}): AuditEvent {
  seq += 1;
  return {
    seq,
    id: `evt_${seq}`,
    ts: new Date(Date.UTC(2026, 10, 1, 12, 0, seq)).toISOString(),
    claimId: args.claimId,
    actor: { type: "agent", id: args.actor },
    action: "llm.generate",
    category: "llm",
    mode: args.mode,
    detail: {
      task: args.task,
      model: args.model,
      fallbackReason: args.fallbackReason,
      usage: args.usage,
      latencyMs: args.latencyMs,
      ...(args.openingAccepted === undefined ? {} : { openingAccepted: args.openingAccepted }),
    },
    prevHash: "0".repeat(64),
    hash: "f".repeat(64),
  };
}

function otherEvent(action: string, mode: ExecutionMode = "system", claimId = "CLM-A"): AuditEvent {
  seq += 1;
  return { seq, id: `evt_${seq}`, ts: new Date(Date.UTC(2026, 10, 1, 13, 0, seq)).toISOString(), claimId, actor: { type: "system", id: "orchestrator" }, action, category: "workflow", mode, detail: {}, prevHash: "0", hash: "1" };
}

/** A small mixed Claude run: 4 Claude calls, 4 fallbacks, plus noise that must be ignored. */
function mixedRun(): AuditEvent[] {
  seq = 0;
  return [
    llmEvent({ task: "fnol.extract", actor: "intake-agent", mode: "llm", claimId: "CLM-A", usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 800 }, latencyMs: 1200, model: "model-x" }),
    otherEvent("step.completed"),
    llmEvent({ task: "claim.verify", actor: "verification-agent", mode: "llm", claimId: "CLM-A", usage: { inputTokens: 2000, outputTokens: 400 }, latencyMs: 3000, model: "model-x" }),
    llmEvent({ task: "grade.pre_decision", actor: "assayer-agent", mode: "simulated", claimId: "CLM-A", fallbackReason: "refusal:cyber", usage: { inputTokens: 500, outputTokens: 10 }, latencyMs: 900, model: "model-x" }),
    llmEvent({ task: "letter.opening.acknowledgment", actor: "comms-agent", mode: "llm", claimId: "CLM-A", usage: { inputTokens: 300, outputTokens: 80 }, latencyMs: 600, model: "model-x", openingAccepted: true }),
    llmEvent({ task: "letter.opening.payment_confirmation", actor: "payment-agent", mode: "llm", claimId: "CLM-B", usage: { inputTokens: 300, outputTokens: 90 }, latencyMs: 700, model: "model-x", openingAccepted: false }),
    llmEvent({ task: "grade.final", actor: "compliance-agent", mode: "simulated", claimId: "CLM-B", fallbackReason: "schema_validation_failed", usage: { inputTokens: 400, outputTokens: 50 }, latencyMs: 1500 }),
    llmEvent({ task: "claim.verify", actor: "verification-agent", mode: "simulated", claimId: "CLM-B", fallbackReason: "api_error:529", latencyMs: 100 }),
    llmEvent({ task: "fnol.extract", actor: "intake-agent", mode: "simulated", claimId: "CLM-B", fallbackReason: "api_error:529", latencyMs: 50 }),
    otherEvent("grading.completed", "simulated", "CLM-B"),
  ];
}

/* ───────────────────────────── Pure functions ───────────────────────────── */

describe("percentile (nearest-rank)", () => {
  it("returns observed values and handles small samples", () => {
    const xs = [10, 1, 9, 2, 8, 3, 7, 4, 6, 5];
    expect(percentile(xs, 50)).toBe(5);
    expect(percentile(xs, 95)).toBe(10); // ceil(0.95 × 10) = rank 10
    expect(percentile(xs, 90)).toBe(9);
    expect(percentile(xs, 0)).toBe(1);
    expect(percentile([42], 95)).toBe(42);
    expect(percentile([], 50)).toBeNull();
    expect(percentile([1, Number.NaN, 3], 50)).toBe(1);
  });

  it("p95 of 1..100 is 95 and p50 is 50", () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(xs, 95)).toBe(95);
    expect(percentile(xs, 50)).toBe(50);
  });
});

describe("classifyFallbackReason", () => {
  it.each([
    ["simulated_mode", "offline"],
    ["no_api_key", "offline"],
    ["refusal:cyber", "refusal"],
    ["refusal:unspecified", "refusal"],
    ["schema_validation_failed", "schema"],
    ["unparseable_output", "schema"],
    ["api_error:529", "api_error"],
    ["api_error:network", "api_error"],
    ["max_tokens", "max_tokens"],
    ["model_discovery_failed:Error", "model_discovery"],
    ["something_new", "other"],
    [undefined, "unspecified"],
  ] as const)("%s → %s", (reason, category) => {
    expect(classifyFallbackReason(reason)).toBe(category);
  });
});

describe("llmTaskOwner", () => {
  it("attributes shared helpers to the agent that owns the prompt, else the actor", () => {
    expect(llmTaskOwner("grade.final", "compliance-agent")).toBe("assayer-agent");
    expect(llmTaskOwner("letter.opening.payment_confirmation", "payment-agent")).toBe("comms-agent");
    expect(llmTaskOwner("fnol.extract", "intake-agent")).toBe("intake-agent");
    expect(llmTaskOwner("claim.verify", "verification-agent")).toBe("verification-agent");
    expect(llmTaskOwner("custom.task", "ops-agent")).toBe("ops-agent");
  });
});

describe("summarizeLlmTelemetry (synthetic mixed run)", () => {
  const events = mixedRun();
  const s = summarizeLlmTelemetry(events);

  it("counts only llm.generate events and splits Claude / offline / fallback", () => {
    expect(s.totals).toMatchObject({ calls: 8, llm: 4, simulated: 4, offline: 0, fallbacks: 4, attempted: 8, executionMode: "llm", claims: 2 });
    expect(s.totals.fallbackRate).toBe(0.5);
    expect(s.totals.models).toEqual(["model-x"]);
  });

  it("builds a fallback-reason histogram, most frequent first, with categories", () => {
    expect(s.fallbackReasons).toEqual([
      { reason: "api_error:529", category: "api_error", isFallback: true, count: 2 },
      { reason: "refusal:cyber", category: "refusal", isFallback: true, count: 1 },
      { reason: "schema_validation_failed", category: "schema", isFallback: true, count: 1 },
    ]);
    expect(s.fallbackCategories).toMatchObject({ api_error: 2, refusal: 1, schema: 1, offline: 0 });
  });

  it("sums tokens, including usage reported on calls that later fell back", () => {
    expect(s.totals.usage).toEqual({ inputTokens: 4500, outputTokens: 830, cacheReadTokens: 800, callsWithUsage: 6 });
  });

  it("computes latency percentiles over every call", () => {
    // sorted: 50 100 600 700 900 1200 1500 3000 → p50 = rank 4 = 700, p95 = rank 8 = 3000
    expect(s.totals.latency).toMatchObject({ samples: 8, p50Ms: 700, p95Ms: 3000, maxMs: 3000, totalMs: 8050 });
  });

  it("groups per agent by task owner (grade.final → Assayer, payment confirmation → Communications)", () => {
    const byAgent = Object.fromEntries(s.byAgent.map((a) => [a.key, a]));
    expect(s.byAgent.map((a) => a.key)).toEqual(["intake-agent", "verification-agent", "assayer-agent", "comms-agent"]);
    expect(byAgent["assayer-agent"]).toMatchObject({ calls: 2, mix: { llm: 0, fallback: 2 }, fallbackRate: 1, tasks: ["grade.pre_decision", "grade.final"] });
    expect(byAgent["comms-agent"]).toMatchObject({ calls: 2, mix: { llm: 2, fallback: 0 }, fallbackRate: 0 });
    expect(byAgent["verification-agent"].latency).toMatchObject({ p50Ms: 100, p95Ms: 3000 });
    const calls = extractLlmCalls(events);
    expect(calls.find((c) => c.task === "grade.final")).toMatchObject({ agent: "assayer-agent", invokedBy: "compliance-agent", isFallback: true });
  });

  it("groups per task and per claim", () => {
    const byTask = Object.fromEntries(s.byTask.map((t) => [t.key, t]));
    expect(byTask["fnol.extract"]).toMatchObject({ calls: 2, agent: "intake-agent", mix: { llm: 1, fallback: 1 } });
    expect(byTask["claim.verify"].usage).toMatchObject({ inputTokens: 2000, outputTokens: 400, callsWithUsage: 1 });
    expect(s.byClaim.map((c) => [c.claimId, c.calls, c.mix.fallback])).toEqual([
      ["CLM-A", 4, 1],
      ["CLM-B", 4, 3],
    ]);
    expect(s.byClaim[1].tasks).toEqual(["letter.opening.payment_confirmation", "grade.final", "claim.verify", "fnol.extract"]);
  });

  it("tracks the Communications agent's screened openings", () => {
    expect(s.letterOpenings).toEqual({ llm: 2, accepted: 1, rejected: 1 });
  });

  it("estimates no cost unless prices are supplied", () => {
    expect(s.cost).toBeNull();
    const priced = summarizeLlmTelemetry(events, { prices: { inputUsdPerMTok: 2, outputUsdPerMTok: 10, cacheReadUsdPerMTok: 0.5 } });
    expect(priced.cost?.inputUsd).toBeCloseTo((4500 * 2) / 1e6, 12);
    expect(priced.cost?.outputUsd).toBeCloseTo((830 * 10) / 1e6, 12);
    expect(priced.cost?.cacheReadUsd).toBeCloseTo((800 * 0.5) / 1e6, 12);
    expect(priced.cost?.totalUsd).toBeCloseTo((4500 * 2 + 830 * 10 + 800 * 0.5) / 1e6, 12);
  });

  it("leaves cache reads unpriced (and says so) without a cache-read price", () => {
    const cost = estimateLlmCost(s.totals.usage, { inputUsdPerMTok: 1, outputUsdPerMTok: 1 });
    expect(cost.cacheReadUsd).toBeNull();
    expect(cost.totalUsd).toBeCloseTo(5330 / 1e6, 12);
    expect(cost.notes.join(" ")).toMatch(/MERIDIAN_LLM_CACHE_READ_USD_PER_MTOK/);
  });
});

describe("summarizeLlmTelemetry (edge cases)", () => {
  it("offline calls are not fallbacks: the fallback rate is null when nothing attempted Claude", () => {
    seq = 0;
    const s = summarizeLlmTelemetry([
      llmEvent({ task: "fnol.extract", actor: "intake-agent", mode: "simulated", claimId: "C1", fallbackReason: "simulated_mode", latencyMs: 0 }),
      llmEvent({ task: "claim.verify", actor: "verification-agent", mode: "simulated", claimId: "C1", fallbackReason: "simulated_mode", latencyMs: 1 }),
    ]);
    expect(s.totals).toMatchObject({ calls: 2, offline: 2, fallbacks: 0, attempted: 0, fallbackRate: null, executionMode: "simulated" });
    expect(s.fallbackReasons).toEqual([{ reason: "simulated_mode", category: "offline", isFallback: false, count: 2 }]);
    expect(s.totals.usage.callsWithUsage).toBe(0);
  });

  it("reports an empty ledger as mode none with null statistics", () => {
    const s = summarizeLlmTelemetry([otherEvent("claim.received")]);
    expect(s.totals).toMatchObject({ calls: 0, executionMode: "none", fallbackRate: null });
    expect(s.totals.latency.p95Ms).toBeNull();
    expect(s.byAgent).toEqual([]);
  });

  it("flags a mix of offline and Claude-attempted calls", () => {
    seq = 0;
    const s = summarizeLlmTelemetry([
      llmEvent({ task: "fnol.extract", actor: "intake-agent", mode: "simulated", fallbackReason: "simulated_mode" }),
      llmEvent({ task: "fnol.extract", actor: "intake-agent", mode: "llm", usage: { inputTokens: 1, outputTokens: 1 } }),
    ]);
    expect(s.totals.executionMode).toBe("mixed");
    expect(s.totals.fallbackRate).toBe(0);
    expect(s.byClaim).toEqual([]); // events without a claim id are not attributed to a claim
  });

  it("tolerates malformed detail (missing task, string latency, negative tokens)", () => {
    const e = llmEvent({ task: "x", actor: "intake-agent", mode: "llm" });
    e.detail = { latencyMs: "12", usage: { inputTokens: -5, outputTokens: "7" } };
    const [call] = extractLlmCalls([e]);
    expect(call).toMatchObject({ task: "unknown", latencyMs: null, inputTokens: 0, outputTokens: 0, hasUsage: false, agent: "intake-agent" });
  });
});

describe("readLlmPrices", () => {
  it("requires both input and output prices; cache-read is optional", () => {
    expect(readLlmPrices({})).toEqual({ prices: null, missing: ["MERIDIAN_LLM_INPUT_USD_PER_MTOK", "MERIDIAN_LLM_OUTPUT_USD_PER_MTOK"], invalid: [] });
    expect(readLlmPrices({ MERIDIAN_LLM_INPUT_USD_PER_MTOK: "3" }).prices).toBeNull();
    expect(readLlmPrices({ MERIDIAN_LLM_INPUT_USD_PER_MTOK: "3", MERIDIAN_LLM_OUTPUT_USD_PER_MTOK: "15" })).toEqual({
      prices: { inputUsdPerMTok: 3, outputUsdPerMTok: 15 },
      missing: [],
      invalid: [],
    });
    expect(readLlmPrices({ MERIDIAN_LLM_INPUT_USD_PER_MTOK: "3", MERIDIAN_LLM_OUTPUT_USD_PER_MTOK: "15", MERIDIAN_LLM_CACHE_READ_USD_PER_MTOK: "0.3" }).prices).toEqual({
      inputUsdPerMTok: 3,
      outputUsdPerMTok: 15,
      cacheReadUsdPerMTok: 0.3,
    });
  });

  it("rejects non-numeric and negative prices", () => {
    const r = readLlmPrices({ MERIDIAN_LLM_INPUT_USD_PER_MTOK: "abc", MERIDIAN_LLM_OUTPUT_USD_PER_MTOK: "-1" });
    expect(r.prices).toBeNull();
    expect(r.invalid).toEqual(["MERIDIAN_LLM_INPUT_USD_PER_MTOK", "MERIDIAN_LLM_OUTPUT_USD_PER_MTOK"]);
  });
});

describe("summarizeAiQuality (synthetic calibration log)", () => {
  it("computes agreement and override rates and groups overrides by reason code", () => {
    const entry = (agreed: boolean, reasonCode?: string): CalibrationEntry => ({
      id: `d${Math.random()}`,
      claimId: "C",
      at: "2026-11-01T00:00:00.000Z",
      reviewer: "r",
      agentRecommendation: { recommendation: "approve", payoutCents: 100 },
      humanDecision: { decision: agreed ? "approve" : "adjust", payoutCents: agreed ? 100 : 50 },
      agreed,
      delta: "",
      reasonCode,
    });
    const q = summarizeAiQuality([], [entry(true), entry(false, "BETTERMENT_REMOVED"), entry(false, "BETTERMENT_REMOVED"), entry(false)]);
    expect(q.calibrationLog).toMatchObject({ entries: 4, agreed: 1, overridden: 3, agreementRate: 0.25, overrideRate: 0.75 });
    expect(q.calibrationLog.overridesByReason).toEqual([
      { reasonCode: "BETTERMENT_REMOVED", count: 2 },
      { reasonCode: "unspecified", count: 1 },
    ]);
    expect(q.routing.straightThroughRate).toBeNull();
    expect(q.decided).toEqual({ claims: 0, straightThrough: 0, straightThroughRate: null });
    expect(q.confidence.verification.average).toBeNull();
  });
});

describe("parseEvalReport", () => {
  it("reads Ratio metrics, threshold outcomes, case results and metadata", () => {
    const view = parseEvalReport({
      generatedAt: "2026-11-29T10:00:00.000Z",
      mode: "simulated",
      split: "all",
      metrics: {
        extraction: { lossTypeAccuracy: { value: 0.9, hits: 27, total: 30 }, amountExactMatch: { value: null, hits: 0, total: 0 } },
        verification: { recommendationAccuracy: { value: 0.8, hits: 24, total: 30 }, confusion: { matrix: [[1, 2]], labels: ["a"] } },
        latency: { p95Ms: 12 },
      },
      thresholds: [
        { metric: "extraction.lossTypeAccuracy", value: 0.9, rule: { min: 0.85 }, pass: true },
        { metric: "verification.recommendationAccuracy", value: 0.8, rule: { min: 0.85 }, pass: false, note: "below min 0.85" },
        { metric: "extraction.amountExactMatch", value: null, rule: { min: 0.5 }, pass: false, note: "not measured" },
      ],
      cases: [{ pass: true }, { pass: false }, { pass: true }],
    });
    expect(view).not.toBeNull();
    expect(view).toMatchObject({ generatedAt: "2026-11-29T10:00:00.000Z", mode: "simulated", split: "all", cases: 3, failingCases: 1, passed: false, bySplit: [] });
    expect(view?.gateSplit).toBeUndefined();
    const byKey = Object.fromEntries(view!.metrics.map((m) => [m.key, m]));
    expect(byKey["extraction.lossTypeAccuracy"]).toMatchObject({ value: 0.9, threshold: 0.85, direction: "min", pass: true, kind: "ratio", sample: { hits: 27, total: 30 } });
    expect(byKey["verification.recommendationAccuracy"]).toMatchObject({ pass: false, note: "below min 0.85" });
    expect(byKey["extraction.amountExactMatch"]).toMatchObject({ value: null, pass: false });
    expect(byKey["latency.p95Ms"]).toMatchObject({ value: 12, kind: "ms" });
    expect(Object.keys(byKey).some((k) => k.includes("confusion"))).toBe(false);
    // Thresholded metrics come first.
    expect(view!.metrics.slice(0, 3).every((m) => m.threshold !== undefined)).toBe(true);
  });

  it("keeps the gate's split apart from the run's split, and counts cases and failures per split (evals/lib/report.ts shape)", () => {
    const view = parseEvalReport({
      generatedAt: "2026-11-29T16:38:30.845Z",
      filter: { split: "all", cases: [] },
      execution: { mode: "simulated", engine: "rules" },
      metrics: { all: { casePassRate: { value: 0.8, hits: 4, total: 5 } }, dev: { casePassRate: { value: 1, hits: 2, total: 2 } }, holdout: { casePassRate: { value: 2 / 3, hits: 2, total: 3 } } },
      gate: {
        split: "dev",
        pass: true,
        outcomes: [
          { metric: "casePassRate", value: 1, rule: { min: 0.95 }, pass: true },
          { metric: "routing.straightThroughFalsePositives", value: 0, rule: { max: 0 }, pass: true },
        ],
      },
      cases: [
        { id: "a", split: "dev", pass: true },
        { id: "b", split: "holdout", pass: false },
        { id: "c", split: "dev", pass: true },
        { id: "d", split: "holdout", pass: true },
        { id: "e", split: "holdout", pass: true },
      ],
    });
    expect(view).toMatchObject({ mode: "simulated", split: "all", gateSplit: "dev", cases: 5, failingCases: 1, passed: true });
    expect(view!.bySplit).toEqual([
      { split: "dev", cases: 2, failing: 0 },
      { split: "holdout", cases: 3, failing: 1 },
    ]);
    // The gate's values and verdicts are unchanged: they stay the dev results the gate recorded.
    const byKey = Object.fromEntries(view!.metrics.map((m) => [m.key, m]));
    expect(byKey.casePassRate).toMatchObject({ value: 1, threshold: 0.95, pass: true });
    expect(byKey["routing.straightThroughFalsePositives"]).toMatchObject({ value: 0, threshold: 0, direction: "max", pass: true });
    expect(byKey["holdout.casePassRate"]).toMatchObject({ value: 2 / 3, sample: { hits: 2, total: 3 } });
  });

  it("reads the shipped report's gate split, mode and per-split case counts consistently", () => {
    const raw = JSON.parse(readFileSync(join(process.cwd(), "evals/reports/latest.json"), "utf8"));
    const view = parseEvalReport(raw)!;
    expect(view.gateSplit).toBe(raw.gate.split);
    expect(view.mode).toBe(raw.execution.mode);
    expect(view.split).toBe(raw.filter.split);
    expect(view.bySplit.reduce((n, s) => n + s.cases, 0)).toBe(view.cases);
    expect(view.bySplit.reduce((n, s) => n + s.failing, 0)).toBe(view.failingCases);
  });

  it("derives verdicts from a thresholds map when the report records none", () => {
    const view = parseEvalReport({ metrics: { routingAccuracy: 0.95, p95LatencyMs: 900 }, thresholds: { routingAccuracy: { min: 0.9 }, p95LatencyMs: { max: 500 } } });
    expect(view?.metrics.find((m) => m.key === "routingAccuracy")).toMatchObject({ pass: true, direction: "min" });
    expect(view?.metrics.find((m) => m.key === "p95LatencyMs")).toMatchObject({ pass: false, direction: "max" });
    expect(view?.passed).toBe(false);
  });

  it("returns null for non-objects", () => {
    expect(parseEvalReport(null)).toBeNull();
    expect(parseEvalReport([1, 2])).toBeNull();
    expect(parseEvalReport("x")).toBeNull();
  });
});

/* ───────────────────────────── Real pipeline ───────────────────────────── */

describe("demo pipeline: telemetry reconciles with the audit ledger", () => {
  let svc: MeridianService;
  let events: AuditEvent[];
  let claims: ClaimRecord[];
  let decisions: CalibrationEntry[];

  beforeAll(async () => {
    const now = new Date();
    svc = createMeridian({ dataDir: mkdtempSync(join(tmpdir(), "meridian-telemetry-")), now: () => new Date(now) });
    for (const scenario of DEMO_SCENARIOS) {
      const submitted = await svc.submitClaim(scenario.buildSubmission(now));
      const waiting = submitted.status === "awaiting_human" || submitted.status === "info_requested";
      if (waiting && scenario.scriptedReview) await svc.recordHumanReview(submitted.id, scenario.scriptedReview as HumanReviewInput);
    }
    [events, claims, decisions] = await Promise.all([svc.listAudit(), svc.listClaims(), svc.listCalibrations()]);
  });

  it("counts every llm.generate event in the ledger, per claim and per task", async () => {
    const ledgerCalls = events.filter((e) => e.action === "llm.generate");
    const s = summarizeLlmTelemetry(events);
    expect(ledgerCalls.length).toBeGreaterThan(0);
    expect(s.totals.calls).toBe(ledgerCalls.length);
    expect(s.byClaim.reduce((n, c) => n + c.calls, 0)).toBe(ledgerCalls.length);
    expect(s.byClaim.map((c) => c.claimId).sort()).toEqual(claims.map((c) => c.id).sort());
    for (const c of s.byClaim) expect(c.calls).toBe(ledgerCalls.filter((e) => e.claimId === c.claimId).length);
    for (const t of s.byTask) expect(t.calls).toBe(ledgerCalls.filter((e) => e.detail.task === t.key).length);
    expect((await svc.verifyLedger()).ok).toBe(true);
  });

  it("shows an offline run honestly: all simulated by configuration, no fallbacks, no tokens", () => {
    const s = summarizeLlmTelemetry(events);
    expect(s.totals).toMatchObject({ llm: 0, fallbacks: 0, attempted: 0, fallbackRate: null, executionMode: "simulated" });
    expect(s.totals.offline).toBe(s.totals.calls);
    expect(s.fallbackReasons).toEqual([{ reason: "simulated_mode", category: "offline", isFallback: false, count: s.totals.calls }]);
    expect(s.totals.usage).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, callsWithUsage: 0 });
    expect(s.byAgent.map((a) => a.key)).toEqual(["intake-agent", "verification-agent", "assayer-agent", "comms-agent"]);
    // Each of the 5 claims is extracted, verified and pre-graded exactly once.
    const byTask = Object.fromEntries(s.byTask.map((t) => [t.key, t.calls]));
    expect(byTask).toMatchObject({ "fnol.extract": 5, "claim.verify": 5, "grade.pre_decision": 5, "letter.opening.acknowledgment": 5 });
  });

  it("AI quality matches the claim files and the Calibration Log", () => {
    const q = summarizeAiQuality(claims, decisions);
    const metrics = computeMetrics(claims, decisions, true);
    expect(q.claims).toBe(5);
    expect(q.calibrationLog.entries).toBe(decisions.length);
    expect(q.calibrationLog.agreementRate).toBe(metrics.humanAgreementRate);
    // The AI Operations "Straight-through" tile and the Command Center KPI are the same figure over decided claims.
    expect(q.decided).toEqual({ claims: metrics.decidedClaims, straightThrough: metrics.straightThroughClaims, straightThroughRate: metrics.straightThroughRate });
    expect(Object.values(q.grades.distribution).reduce((a, b) => a + b, 0)).toBe(q.grades.graded);
    expect(q.grades.graded).toBe(5);
    // Only the clean auto claim is routed straight-through (BUILD_SPEC §3.4).
    expect(q.routing).toMatchObject({ routed: 5, straightThrough: 1, humanReview: 4, notYetRouted: 0, straightThroughRate: 0.2 });
    expect(q.recommendations.verified).toBe(5);
    expect(q.recommendations.approve + q.recommendations.deny + q.recommendations.investigate).toBe(5);
    expect(q.confidence.verification.count).toBe(5);
    expect(q.confidence.verification.byMode.llm.count).toBe(0);
    const theft = claims.find((c) => c.submission.scenario === "suspicious-theft")!;
    for (const s of theft.verification!.fraudSignals) expect(q.fraudSignals.find((f) => f.code === s.code)?.claims).toBeGreaterThanOrEqual(1);
    expect(q.grades.narrativeModes.llm).toBe(0);
  });

  it("renders the per-claim AI trace with every call and the decision-rights table", () => {
    const claim = claims.find((c) => c.submission.scenario === "clean-auto")!;
    const own = events.filter((e) => e.claimId === claim.id);
    const html = renderToStaticMarkup(createElement(AiTracePanel, { claim, events: own, agentNames: Object.fromEntries(svc.agents().map((a) => [a.id, a.name])) }));
    expect(html).toContain('id="ai-trace"');
    expect(html).toContain("Where AI was used");
    for (const e of own.filter((x) => x.action === "llm.generate")) expect(html).toContain(String(e.detail.task));
    expect(html).toContain("Straight-through");
    expect(html).toContain("ran offline");
  });
});

describe("AI Operations page (server render, seeded singleton)", () => {
  it("renders KPIs, per-agent table, quality panel and the evaluation card", async () => {
    const { getMeridian } = await import("@/core/runtime");
    await getMeridian().seedDemo();
    const Page = (await import("@/app/ai-ops/page")).default;
    const html = renderToStaticMarkup(await Page());
    for (const text of ["AI Operations", "LLM calls", "Fallback rate", "p95 latency", "Per agent", "Fallback reasons", "AI quality", "Offline evaluation", "Submission Agent"]) {
      expect(html).toContain(text);
    }
    expect(html).toContain("MERIDIAN_LLM_INPUT_USD_PER_MTOK");
    const metrics = await getMeridian().metrics();
    expect(html).toContain(`${metrics.straightThroughClaims} of ${metrics.decidedClaims} decided claims`);
    expect(html).not.toContain("routed claims");
    expect(html).toContain('<a href="/charter">Process Charter</a>');
    // The evaluation card says what each figure covers (the shipped report gates the dev split).
    expect(html).toContain("cases across all splits");
    expect(html).toContain("thresholds scored on the dev split");
    expect(html).toContain("reported, not gated");
  });
});
