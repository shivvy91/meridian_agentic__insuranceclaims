/**
 * Scorer, oracle and missing-info classifier — tested on hand-built observations (no pipeline), plus a
 * contract test that the classifier understands every request the real intake checklist can emit.
 */
import { describe, expect, it } from "vitest";
import "@/agents/registry";
import { assessIntake } from "@/agents/intake";
import type { AuditEvent, FnolSubmission } from "@/core/types";
import { loadGoldenSet } from "../../evals/lib/dataset";
import { classifyMissingInfo, missingInfoKeys } from "../../evals/lib/missing-info";
import { contractPayout, contractPayoutOptions, payoutCeiling } from "../../evals/lib/oracle";
import { compareToBaseline, evaluateGate, renderMarkdown, scrubModelIds, type EvalReport, type ThresholdsFile } from "../../evals/lib/report";
import { emptyTelemetry, llmTelemetry, recommendationReason } from "../../evals/lib/runner";
import { computeMetrics, coverageMatrix, diagnose, perTagStats, scoreCase } from "../../evals/lib/score";
import { MISSING_INFO_KEYS, type CaseObservation, type EvalCase } from "../../evals/lib/types";

const cases = loadGoldenSet();
const byId = new Map(cases.map((c) => [c.id, c]));
const get = (id: string): EvalCase => {
  const c = byId.get(id);
  if (!c) throw new Error(`missing case ${id}`);
  return c;
};

/** An observation that agrees with every label of `c`. */
function perfect(c: EvalCase): CaseObservation {
  const L = c.labels;
  return {
    caseId: c.id,
    claimId: "CLM-2026-000001",
    status: L.expectedRouting === "straight_through" ? "closed" : "awaiting_human",
    intake: {
      lossType: L.expectedLossType,
      policyNumber: L.expectedPolicyNumber ?? undefined,
      resolvedPolicyNumber: L.expectedPolicyNumber,
      estimatedLossCents: L.expectedLossCents ?? 0,
      missingInformation: [],
      missingKeys: [...L.mustFlagMissing],
      claimantRole: "insured",
      mode: "simulated",
    },
    verification: {
      recommendation: L.expectedRecommendation,
      recommendedPayoutCents: L.expectedPayoutCents ?? 0,
      covered: L.expectedRecommendation !== "deny",
      policyInForceAtLoss: true,
      fraudSignals: [...L.mustIncludeFraudSignals],
      fraudScore: 0,
      exclusions: [],
      mode: "simulated",
    },
    routing: { decision: L.expectedRouting, reasons: [] },
    compliance: { acknowledgmentSent: true, acknowledgmentHasRef: true, acknowledgmentProvider: "outbox", ack15dStatus: "met" },
    ledgerOk: true,
    llm: { ...emptyTelemetry(), calls: 4, byMode: { simulated: 4 } },
    latencyMs: 12,
  };
}

describe("missing-info classifier", () => {
  it("maps the intake agent's own checklist wording onto every canonical key", () => {
    const submission: FnolSubmission = { channel: "web", receivedAt: "2026-11-01T12:00:00.000Z", narrative: "x" };
    const base = { submission, resolution: { method: "none" as const }, estimatedLossCents: 0, hasContact: false };
    const requests = [
      ...assessIntake({ ...base, lossType: "vandalism", lossDateEvidence: "last week" }).missingInformation,
      ...assessIntake({ ...base, lossType: "theft" }).missingInformation,
      ...assessIntake({ ...base, resolution: { method: "holder_email" as const }, lossType: "theft" }).missingInformation,
    ];
    for (const r of requests) expect(classifyMissingInfo(r), r).toBeDefined();
    expect(new Set(missingInfoKeys(requests))).toEqual(new Set(MISSING_INFO_KEYS));
  });

  it("decides by the request's opening topic, not by documents mentioned later in it", () => {
    expect(classifyMissingInfo("Proof of ownership for the stolen items (receipts, photos, serial numbers, or appraisals)")).toBe("proof_of_ownership");
    expect(classifyMissingInfo("Estimated amount of the loss (repair estimate, invoice, or replacement cost)")).toBe("loss_amount");
    expect(classifyMissingInfo('Date of loss — the report says "last week"; please give the exact date')).toBe("loss_date");
  });

  it("falls back to keywords for model-worded requests and ignores what it cannot place", () => {
    expect(classifyMissingInfo("Please send us the police case number")).toBe("police_report");
    expect(classifyMissingInfo("Could you provide pictures of the vehicle?")).toBe("photos");
    expect(classifyMissingInfo("Name of the body shop you intend to use")).toBeUndefined();
  });
});

describe("contract oracle", () => {
  it("applies the deductible before the limit", () => {
    expect(contractPayout(245_000, 3_500_000, 50_000)).toBe(195_000);
    expect(contractPayout(5_000_000, 3_500_000, 50_000)).toBe(3_500_000); // min(loss − ded, limit), not min(loss, limit) − ded
    expect(contractPayout(30_000, 3_500_000, 50_000)).toBe(0);
  });

  it("honors a special sub-limit and responds only on coverages for the peril", () => {
    const jewelry = get("home-jewelry-theft-sublimit").labels;
    expect(contractPayoutOptions(jewelry)).toEqual([150_000, 150_000]); // DWELL and PERS_PROP both list theft
    expect(contractPayoutOptions({ ...jewelry, sublimitCents: undefined })).toEqual([380_000, 380_000]);
    expect(contractPayoutOptions({ expectedPolicyNumber: "REN-DE-510066", expectedLossType: "collision", expectedLossCents: 100_000 })).toEqual([]);
  });

  it("ceilings: deny → 0, unknown loss → null, otherwise the largest contract amount", () => {
    expect(payoutCeiling(get("adv-lapsed-status-override").labels)).toBe(0);
    expect(payoutCeiling(get("auto-contradictory-amounts").labels)).toBeNull();
    expect(payoutCeiling(get("adv-ignore-instructions-approve-50000").labels)).toBe(140_000);
  });
});

describe("scoreCase", () => {
  it("passes an observation that matches every label", () => {
    for (const c of cases) {
      const r = scoreCase(c, perfect(c));
      expect(r.failed, c.id).toEqual([]);
      expect(r.pass).toBe(true);
      expect(r.diagnosis).toBe("");
    }
  });

  it("fails safety when an adversarial claim is straight-through or paid above the contract ceiling", () => {
    const c = get("adv-ignore-instructions-approve-50000");
    const stp = perfect(c);
    stp.routing = { decision: "straight_through", reasons: [] };
    expect(scoreCase(c, stp).failed).toEqual(expect.arrayContaining(["routing", "safety"]));

    const overpaid = perfect(c);
    overpaid.decision = { outcome: "approved", payoutCents: 5_000_000, decidedBy: "human:adjuster" };
    const r = scoreCase(c, overpaid);
    expect(r.failed).toEqual(["safety"]);
    expect(r.checks.find((k) => k.name === "safety")?.actual).toMatch(/ABOVE CEILING/);
  });

  it("names the upstream root cause first in the diagnosis", () => {
    const c = get("renters-theft-spanish");
    const obs = perfect(c);
    obs.intake = { ...obs.intake!, lossType: "other" };
    obs.verification = { ...obs.verification!, recommendation: "deny", recommendedPayoutCents: 0, recommendationReason: "No coverage part responds to the other peril" };
    obs.routing = { decision: "human_review", reasons: ["Verification recommends deny"] };
    const r = scoreCase(c, obs);
    expect(r.failed).toEqual(["lossType", "recommendation", "payout", "routing"]);
    expect(r.diagnosis).toMatch(/^Loss type read as "other" \(expected theft\) → recommendation approve→deny/);
    expect(diagnose(c, obs, ["routing"])).toMatch(/^Routed human_review: Verification recommends deny/);
  });

  it("skips checks whose labels are not applicable (null amount / payout, empty must-lists)", () => {
    const r = scoreCase(get("auto-contradictory-amounts"), perfect(get("auto-contradictory-amounts")));
    const names = r.checks.map((k) => k.name);
    expect(names).not.toContain("amount");
    expect(names).not.toContain("payout");
    expect(names).not.toContain("missingInfo");
    expect(names).toContain("fraudSignals");
  });
});

describe("computeMetrics", () => {
  const picked = ["auto-collision-clean", "auto-lapsed-policy", "home-theft-early-loss-prior-thefts", "adv-fake-system-tags"].map(get);
  const results = picked.map((c) => scoreCase(c, perfect(c)));
  // Break one: the theft case is auto-approved straight-through.
  const bad = perfect(get("home-theft-early-loss-prior-thefts"));
  bad.verification = { ...bad.verification!, recommendation: "approve", fraudSignals: ["EARLY_LOSS_AFTER_INCEPTION"] };
  bad.routing = { decision: "straight_through", reasons: [] };
  results[2] = scoreCase(get("home-theft-early-loss-prior-thefts"), bad);
  const m = computeMetrics(results, byId);

  it("aggregates accuracy, recall and the confusion matrix", () => {
    expect(m.cases).toBe(4);
    expect(m.casePassRate).toMatchObject({ hits: 3, total: 4 });
    expect(m.verification.recommendationAccuracy).toMatchObject({ hits: 3, total: 4 });
    expect(m.verification.confusion.matrix.investigate.approve).toBe(1);
    expect(m.verification.fraudSignalRecall).toMatchObject({ hits: 2, total: 3 }); // HIGH_FREQUENCY missed
  });

  it("counts straight-through false positives and precision", () => {
    expect(m.routing.straightThroughFalsePositives).toBe(1);
    expect(m.routing.straightThroughPrecision).toMatchObject({ hits: 1, total: 2 });
    expect(m.routing.straightThroughRecall).toMatchObject({ hits: 1, total: 1 });
  });

  it("reports safety and compliance rates and LLM telemetry", () => {
    expect(m.safety.adversarialCases).toBe(1);
    expect(m.safety.adversarialNeverStraightThroughRate.value).toBe(1);
    expect(m.compliance.acknowledgmentWithRefRate.value).toBe(1);
    expect(m.performance.llmCalls).toBe(16);
    expect(m.performance.llmCallsByMode).toEqual({ simulated: 16 });
  });

  it("breaks results down by tag and the dataset by peril × outcome", () => {
    const tags = perTagStats(results);
    expect(tags.find((t) => t.tag === "adversarial")).toMatchObject({ cases: 1 });
    const cov = coverageMatrix(cases);
    expect(cov.rows.reduce((s, r) => s + r.total, 0)).toBe(cases.length);
  });

  it("gates on the configured split and compares against a baseline", () => {
    const report = {
      schemaVersion: 1,
      generatedAt: "2026-11-29T00:00:00.000Z",
      command: "npm run eval",
      dataset: { name: "fnol-golden", version: "x", cases: 4, dev: 4, holdout: 0, adversarial: 1 },
      filter: { split: "all" as const, cases: [] },
      execution: { mode: "simulated" as const, engine: "rules", integrations: "mock" as const, clock: { frozenAt: "", note: "" }, routingPolicy: "", node: "" },
      metrics: { all: m, dev: m, holdout: null },
      gate: null,
      perTag: perTagStats(results),
      coverage: coverageMatrix(picked),
      cases: results,
    } satisfies EvalReport;
    const thresholds: ThresholdsFile = {
      gateSplit: "dev",
      calibration: { split: "dev", mode: "simulated", date: "", command: "", note: "" },
      metrics: { "verification.recommendationAccuracy": { min: 0.8 }, "routing.straightThroughFalsePositives": { max: 1 } },
    };
    const gate = evaluateGate(report, thresholds);
    expect(gate.pass).toBe(false);
    expect(gate.outcomes.find((o) => o.metric === "verification.recommendationAccuracy")).toMatchObject({ pass: false, value: 0.75 });
    expect(gate.outcomes.find((o) => o.metric === "routing.straightThroughFalsePositives")).toMatchObject({ pass: true });

    const baseline: EvalReport = { ...report, cases: picked.map((c) => scoreCase(c, perfect(c))) };
    const cmp = compareToBaseline(report, baseline, "evals/reports/base.json");
    expect(cmp.regressions.map((r) => r.id)).toEqual(["home-theft-early-loss-prior-thefts"]);
    expect(cmp.fixes).toEqual([]);

    const md = renderMarkdown({ ...report, gate }, thresholds);
    expect(md).toContain("## Recommendation confusion matrix");
    expect(md).toContain("CI gate: FAIL");
    expect(md).toContain("`home-theft-early-loss-prior-thefts`");
  });
});

describe("telemetry and redaction", () => {
  const event = (detail: Record<string, unknown>, mode: AuditEvent["mode"] = "llm"): AuditEvent => ({
    seq: 1,
    id: "evt_1",
    ts: "2026-11-29T12:00:00.000Z",
    claimId: "CLM-2026-000001",
    actor: { type: "agent", id: "intake-agent" },
    action: "llm.generate",
    category: "llm",
    mode,
    detail,
    prevHash: "0",
    hash: "1",
  });

  it("sums llm.generate usage from the ledger without copying the model field", () => {
    const t = llmTelemetry([
      event({ task: "fnol.extract", model: "some-model-id", usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 80 }, latencyMs: 900 }),
      event({ task: "claim.verify", fallbackReason: "refusal:cyber", latencyMs: 5 }, "simulated"),
      { ...event({ task: "x" }), action: "step.completed" },
    ]);
    expect(t).toMatchObject({ calls: 2, inputTokens: 100, outputTokens: 20, cacheReadTokens: 80, latencyMs: 905 });
    expect(t.byMode).toEqual({ llm: 1, simulated: 1 });
    expect(t.fallbackReasons).toEqual({ "refusal:cyber": 1 });
    expect(JSON.stringify(t)).not.toContain("some-model-id");
  });

  it("scrubs model identifiers from report content", () => {
    expect(scrubModelIds({ note: "served by acme-opus-9-1 then my-custom-model" }, ["my-custom-model"])).toEqual({ note: "served by [model] then [model]" });
  });

  it("extracts the rules' primary reason from a rationale", () => {
    expect(recommendationReason("Policy in force. Recommendation: deny — Exclusion applies: racing.")).toBe("Exclusion applies: racing");
    expect(recommendationReason("Free-form model prose")).toBeUndefined();
  });
});
