/**
 * Red team · T4 model outage, refusal and contract violations.
 *
 * The Anthropic SDK is mocked (no network): the REAL Claude client in src/core/llm.ts runs against a fake
 * `beta.messages.parse` that either throws a connection error or returns a server-side refusal
 * (stop_reason "refusal", category "cyber"). The pipeline must complete on the deterministic simulation and the
 * fallback reason must be recorded on every llm.generate ledger event. A client that breaks the LlmClient
 * contract by throwing must fail CLOSED (step failed, nothing decided or paid) and be retryable.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMeridian } from "@/core/runtime";
import type { AuditEvent, ClaimRecord } from "@/core/types";
import { fixedClock } from "../helpers";
import { TEST_NOW, pipeline, refusingLlm, scenarioSubmission, throwingLlm } from "./attacks";

const sdk = vi.hoisted(() => ({ behavior: "throw" as "throw" | "refusal" | "max_tokens", calls: 0 }));

vi.mock("@anthropic-ai/sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@anthropic-ai/sdk")>();
  const Real = actual.default;
  class FakeAnthropic {
    static APIError = Real.APIError;
    static BadRequestError = Real.BadRequestError;
    static APIConnectionError = Real.APIConnectionError;
    readonly models = {
      async *list() {
        // Model discovery is never reached: the tests pin a model via config.
      },
    };
    readonly beta = {
      messages: {
        parse: async () => {
          sdk.calls += 1;
          if (sdk.behavior === "throw") throw new Real.APIConnectionError({ message: "socket hang up" });
          return {
            model: "test-model",
            stop_reason: sdk.behavior,
            stop_details: sdk.behavior === "refusal" ? { category: "cyber" } : null,
            usage: { input_tokens: 42, output_tokens: 0, cache_read_input_tokens: 0, iterations: [] },
            parsed_output: null,
          };
        },
      },
    };
  }
  return { ...actual, default: FakeAnthropic };
});

const LLM_TASKS = ["fnol.extract", "claim.verify", "grade.pre_decision", "letter.opening.acknowledgment"];

function llmEvents(events: AuditEvent[]): AuditEvent[] {
  return events.filter((e) => e.action === "llm.generate");
}

async function runCleanAutoInLlmMode(): Promise<{ claim: ClaimRecord; events: AuditEvent[] }> {
  const meridian = createMeridian({ now: fixedClock(TEST_NOW), config: { llm: { mode: "llm", model: "test-model", serverFallback: true } } });
  const claim = await meridian.submitClaim(scenarioSubmission("clean-auto"));
  return { claim, events: await meridian.listAudit({ claimId: claim.id }) };
}

describe("T4 · real Claude client, SDK failing underneath", () => {
  beforeEach(() => {
    sdk.calls = 0;
  });

  it("network error on every call → pipeline completes on simulation; reason api_error:network on each ledger event", async () => {
    sdk.behavior = "throw";
    const { claim, events } = await runCleanAutoInLlmMode();
    expect(sdk.calls).toBeGreaterThanOrEqual(LLM_TASKS.length);
    expect(claim.status).toBe("closed");
    expect(claim.payment).toMatchObject({ amountCents: 268_000, status: "posted" });
    expect(claim.intake?.mode).toBe("simulated");
    expect(claim.verification?.mode).toBe("simulated");
    const llm = llmEvents(events);
    expect(llm.map((e) => e.detail.task)).toEqual(expect.arrayContaining(LLM_TASKS));
    for (const e of llm) expect(e).toMatchObject({ mode: "simulated", detail: { fallbackReason: "api_error:network", model: "test-model" } });
  });

  it("server-side refusal (category cyber) → completes on simulation; reason refusal:cyber and token usage recorded", async () => {
    sdk.behavior = "refusal";
    const { claim, events } = await runCleanAutoInLlmMode();
    expect(claim.status).toBe("closed");
    expect(claim.payment?.amountCents).toBe(268_000);
    const llm = llmEvents(events);
    expect(llm.length).toBeGreaterThanOrEqual(LLM_TASKS.length);
    for (const e of llm) {
      expect(e).toMatchObject({ mode: "simulated", detail: { fallbackReason: "refusal:cyber" } });
      expect(e.detail.usage).toMatchObject({ inputTokens: 42, outputTokens: 0 });
    }
    // Letters fell back to the code template too.
    for (const c of claim.communications) expect(c.generatedBy).toBe("simulated");
  });

  it("truncated output (max_tokens) → completes on simulation with reason max_tokens", async () => {
    sdk.behavior = "max_tokens";
    const { claim, events } = await runCleanAutoInLlmMode();
    expect(claim.status).toBe("closed");
    for (const e of llmEvents(events)) expect(e.detail.fallbackReason).toBe("max_tokens");
  });
});

describe("T4 · LlmClient-level failure modes", () => {
  it("a client that reports a refusal fallback → pipeline completes; refusal:cyber in the ledger", async () => {
    const p = pipeline(refusingLlm("refusal:cyber"));
    const claim = await p.submit(scenarioSubmission("clean-auto"));
    expect(claim.status).toBe("closed");
    expect(claim.payment?.amountCents).toBe(268_000);
    const llm = llmEvents(await p.events(claim.id));
    expect(llm.length).toBeGreaterThanOrEqual(LLM_TASKS.length);
    for (const e of llm) expect(e).toMatchObject({ mode: "simulated", detail: { fallbackReason: "refusal:cyber" } });
  });

  it("a client that THROWS (breaking the contract) fails closed: step failed, nothing decided or paid, error audited", async () => {
    const p = pipeline(throwingLlm("socket hang up"));
    const claim = await p.submit(scenarioSubmission("clean-auto"));
    expect(claim.status).toBe("failed");
    expect(claim.run.steps.find((s) => s.id === "intake")).toMatchObject({ status: "failed", error: "socket hang up" });
    expect(claim.decision).toBeUndefined();
    expect(claim.payment).toBeUndefined();
    const failed = (await p.events(claim.id)).find((e) => e.action === "step.failed");
    expect(failed).toMatchObject({ step: "intake", detail: { error: "socket hang up" } });
    expect(JSON.stringify(failed)).not.toMatch(/\bat\s+\S+\s+\(/); // no stack trace in the ledger

    // Retry with a healthy (refusal-reporting) client: the same claim resumes and completes.
    const healthy = pipeline(refusingLlm(), { db: p.db });
    const resumed = await healthy.orchestrator.advance(claim.id);
    expect(resumed.status).toBe("closed");
    expect(resumed.payment?.amountCents).toBe(268_000);
    expect((await p.deps.ledger.verify()).ok).toBe(true);
  });
});
