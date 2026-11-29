import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentContext, StepOutcome } from "@/core/agent";

type Behavior = (ctx: AgentContext) => Promise<StepOutcome> | StepOutcome;

const h = vi.hoisted(() => ({ behaviors: new Map<string, Behavior>(), calls: [] as string[] }));

vi.mock("@/agents/registry", () => {
  const agents = { intake: "intake-agent", verify: "verification-agent", human_review: "human", payment: "payment-agent", compliance_close: "compliance-agent" } as const;
  const STEP_ORDER = Object.keys(agents);
  const STEP_HANDLERS = Object.fromEntries(
    Object.entries(agents).map(([id, agent]) => [
      id,
      {
        step: id,
        agent,
        run: async (ctx: AgentContext) => {
          h.calls.push(id);
          const behave = h.behaviors.get(id);
          return behave ? behave(ctx) : { status: "completed", summary: `${id} done`, mode: "simulated" };
        },
      },
    ]),
  );
  return { STEP_ORDER, STEP_HANDLERS, AGENT_ROSTER: [] };
});
vi.mock("@/agents/assayer", async () => {
  const { stubCharter } = await import("./fakes");
  return { getActiveCharter: async () => stubCharter("2.0.0") };
});

import { createClaimRecord } from "@/core/claim-factory";
import { loadConfig } from "@/core/config";
import { getDatabase, type Database } from "@/core/db";
import { NotFoundError } from "@/core/errors";
import { createLedger, type AuditLedger } from "@/core/ledger";
import { createLlmClient } from "@/core/llm";
import { KeyedMutex, Orchestrator, normalizeOutcome, statusOnResume, type OrchestratorDeps } from "@/core/orchestrator";
import { createPolicyRepository } from "@/core/policy-repo";
import type { ClaimRecord } from "@/core/types";
import { getScenario } from "@/data/scenarios";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stubIntegrations, stubCharter } from "./fakes";

const NOW = new Date();

interface Harness {
  db: Database;
  ledger: AuditLedger;
  deps: OrchestratorDeps;
  orchestrator: Orchestrator;
  claim: ClaimRecord;
}

async function setup(): Promise<Harness> {
  const db = getDatabase(mkdtempSync(join(tmpdir(), "meridian-orch-")));
  const config = { ...loadConfig(), dataDir: db.dataDir };
  const ledger = createLedger(db);
  const deps: OrchestratorDeps = { config, db, ledger, llm: createLlmClient(config), integrations: stubIntegrations(), policies: createPolicyRepository(), now: () => new Date(NOW) };
  const submission = getScenario("clean-auto")?.buildSubmission(NOW);
  if (!submission) throw new Error("scenario missing");
  const claim = await db.collection<ClaimRecord>("claims").upsert(await createClaimRecord(db, submission, stubCharter("2.0.0"), NOW));
  return { db, ledger, deps, orchestrator: new Orchestrator(deps), claim };
}

const stepState = (claim: ClaimRecord, id: string) => claim.run.steps.find((s) => s.id === id);
const actions = async (ledger: AuditLedger, claimId: string) => (await ledger.list({ claimId })).map((e) => `${e.action}${e.step ? `:${e.step}` : ""}`);

beforeEach(() => {
  h.behaviors.clear();
  h.calls.length = 0;
});

describe("Orchestrator.advance", () => {
  it("runs every step in order, recording state, trace, and step.* audit evidence, then closes the run", async () => {
    const { orchestrator, claim, ledger } = await setup();
    const done = await orchestrator.advance(claim.id);

    expect(h.calls).toEqual(["intake", "verify", "human_review", "payment", "compliance_close"]);
    expect(done.status).toBe("closed");
    for (const s of done.run.steps) {
      expect(s).toMatchObject({ status: "completed", attempts: 1, mode: "simulated", summary: `${s.id} done`, startedAt: NOW.toISOString(), endedAt: NOW.toISOString() });
      expect(s.error).toBeUndefined();
    }
    expect(done.run.trace).toEqual(h.calls.map((step) => ({ step, status: "completed", at: NOW.toISOString() })));

    const events = await ledger.list({ claimId: claim.id });
    expect(events.map((e) => `${e.action}${e.step ? `:${e.step}` : ""}`)).toEqual([
      ...h.calls.flatMap((s) => [`step.started:${s}`, `step.completed:${s}`]),
      "run.completed",
    ]);
    expect(events.every((e) => e.category === "workflow")).toBe(true);
    expect(events.find((e) => e.action === "step.completed" && e.step === "verify")?.actor).toEqual({ type: "agent", id: "verification-agent" });
    expect(events.find((e) => e.action === "step.completed" && e.step === "verify")?.detail).toMatchObject({ attempt: 1, summary: "verify done", durationMs: 0 });
    expect((await ledger.verify()).ok).toBe(true);
  });

  it("persists the claim after every step", async () => {
    const { orchestrator, claim, db } = await setup();
    let seenMidRun: ClaimRecord | undefined;
    h.behaviors.set("verify", async () => {
      seenMidRun = await db.collection<ClaimRecord>("claims").get(claim.id);
      return { status: "completed", summary: "checked", mode: "simulated" };
    });
    expect((await orchestrator.advance(claim.id)).status).toBe("closed");
    expect(seenMidRun && stepState(seenMidRun, "intake")).toMatchObject({ status: "completed" });
    expect(seenMidRun && stepState(seenMidRun, "verify")).toMatchObject({ status: "running", attempts: 1 });
    expect(seenMidRun?.status).toBe("in_progress");
  });

  it("gives handlers a scoped audit() and a tamper-proof injected clock", async () => {
    const { orchestrator, claim, ledger } = await setup();
    let observed: { now: string; charter: string; step: string; agent: string } | undefined;
    h.behaviors.set("verify", async (ctx) => {
      ctx.now().setUTCFullYear(1999);
      observed = { now: ctx.now().toISOString(), charter: ctx.charter.version, step: ctx.step, agent: ctx.agent };
      await ctx.audit({ action: "verification.checked", category: "workflow", mode: "simulated", detail: { ok: true } });
      return { status: "completed", summary: "ok", mode: "simulated" };
    });
    await orchestrator.advance(claim.id);
    expect(observed).toEqual({ now: NOW.toISOString(), charter: "2.0.0", step: "verify", agent: "verification-agent" });
    const event = (await ledger.list({ claimId: claim.id })).find((e) => e.action === "verification.checked");
    expect(event).toMatchObject({ claimId: claim.id, step: "verify", actor: { type: "agent", id: "verification-agent" }, ts: NOW.toISOString(), mode: "simulated", detail: { ok: true } });
  });

  it("pauses on waiting (awaiting_human) and re-polls a waiting step without new attempts, trace entries, or events", async () => {
    const { orchestrator, claim, ledger } = await setup();
    h.behaviors.set("human_review", () => ({ status: "waiting", summary: "needs a person", mode: "human" }));

    const paused = await orchestrator.advance(claim.id);
    expect(paused.status).toBe("awaiting_human");
    expect(stepState(paused, "human_review")).toMatchObject({ status: "waiting", attempts: 1, mode: "human" });
    expect(h.calls).toEqual(["intake", "verify", "human_review"]);
    const waitingEvent = (await ledger.list({ claimId: claim.id })).find((e) => e.action === "step.waiting");
    expect(waitingEvent?.actor).toEqual({ type: "human", id: "review-queue" });
    expect((await ledger.list({ claimId: claim.id })).find((e) => e.action === "step.started" && e.step === "human_review")?.actor).toEqual({ type: "system", id: "orchestrator" });

    const eventsBefore = (await ledger.list({ claimId: claim.id })).length;
    const polled = await orchestrator.advance(claim.id);
    expect(polled.run).toEqual(paused.run);
    expect(polled.updatedAt).toBe(paused.updatedAt);
    expect((await ledger.list({ claimId: claim.id })).length).toBe(eventsBefore);

    h.behaviors.set("human_review", () => ({ status: "completed", summary: "decided", mode: "human" }));
    const resumed = await orchestrator.advance(claim.id);
    expect(resumed.status).toBe("closed");
    expect(stepState(resumed, "human_review")).toMatchObject({ status: "completed", attempts: 1 });
    expect(resumed.run.trace.filter((t) => t.step === "human_review").map((t) => t.status)).toEqual(["waiting", "completed"]);
  });

  it("keeps info_requested when the gate is still waiting for the claimant", async () => {
    const { orchestrator, claim } = await setup();
    h.behaviors.set("human_review", (ctx) => {
      ctx.claim.status = "info_requested";
      return { status: "waiting", summary: "waiting on claimant", mode: "human" };
    });
    expect((await orchestrator.advance(claim.id)).status).toBe("info_requested");
  });

  it("a waiting step other than the human gate keeps the status the step set (a payout still settling is not awaiting_human)", async () => {
    const { orchestrator, claim } = await setup();
    h.behaviors.set("payment", (ctx) => {
      ctx.claim.status = "approved";
      return { status: "waiting", summary: "Settlement pending — awaiting payout confirmation", mode: "mock" };
    });
    const waiting = await orchestrator.advance(claim.id);
    expect(waiting.status).toBe("approved");
    expect(stepState(waiting, "payment")).toMatchObject({ status: "waiting", mode: "mock" });
    expect(h.calls).toEqual(["intake", "verify", "human_review", "payment"]);
    // Re-polled on the next advance, then the run continues once it settles.
    h.behaviors.set("payment", (ctx) => {
      ctx.claim.status = "paid";
      return { status: "completed", summary: "posted", mode: "mock" };
    });
    const done = await orchestrator.advance(claim.id);
    expect(done.status).toBe("closed");
    expect(stepState(done, "payment")).toMatchObject({ status: "completed", attempts: 1 });
  });

  it("records skipped steps and continues", async () => {
    const { orchestrator, claim, ledger } = await setup();
    h.behaviors.set("payment", () => ({ status: "skipped", summary: "nothing to pay", mode: "system" }));
    const done = await orchestrator.advance(claim.id);
    expect(done.status).toBe("closed");
    expect(stepState(done, "payment")).toMatchObject({ status: "skipped", summary: "nothing to pay", mode: "system" });
    expect(h.calls).toContain("compliance_close");
    expect(await actions(ledger, claim.id)).toContain("step.skipped:payment");
  });

  it("converts a thrown error into a failed step (message only, never the stack) and halts", async () => {
    const { orchestrator, claim, ledger } = await setup();
    h.behaviors.set("verify", () => {
      throw new Error("Policy service unavailable");
    });
    const failed = await orchestrator.advance(claim.id);
    expect(failed.status).toBe("failed");
    expect(stepState(failed, "verify")).toMatchObject({ status: "failed", error: "Policy service unavailable", mode: "system" });
    expect(stepState(failed, "verify")?.error).not.toMatch(/\bat\b.*:\d+/);
    expect(h.calls).toEqual(["intake", "verify"]);
    const event = (await ledger.list({ claimId: claim.id })).find((e) => e.action === "step.failed");
    expect(event?.detail.error).toBe("Policy service unavailable");
    expect(JSON.stringify(event)).not.toContain("orchestrator.test.ts");
  });

  it("keeps a handler's changes when it returns failed (e.g. a compliance finding)", async () => {
    const { orchestrator, claim } = await setup();
    h.behaviors.set("payment", (ctx) => {
      ctx.claim.compliance.findings.push({ code: "PAYOUT_FAILED", severity: "warning", detail: "bank rejected", at: NOW.toISOString() });
      return { status: "failed", summary: "payout failed", mode: "mock", error: "bank rejected" };
    });
    const failed = await orchestrator.advance(claim.id);
    expect(failed.status).toBe("failed");
    expect(failed.compliance.findings.map((f) => f.code)).toEqual(["PAYOUT_FAILED"]);
    expect(stepState(failed, "payment")).toMatchObject({ status: "failed", error: "bank rejected", mode: "mock" });
  });

  it("retries from the failed step on the next advance (completed steps are not re-run)", async () => {
    const { orchestrator, claim, ledger } = await setup();
    let attempts = 0;
    h.behaviors.set("verify", () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient");
      return { status: "completed", summary: "verified on retry", mode: "simulated" };
    });
    expect((await orchestrator.advance(claim.id)).status).toBe("failed");
    const retried = await orchestrator.advance(claim.id);

    expect(retried.status).toBe("closed");
    expect(h.calls.filter((c) => c === "intake")).toHaveLength(1);
    expect(stepState(retried, "verify")).toMatchObject({ status: "completed", attempts: 2, summary: "verified on retry" });
    expect(stepState(retried, "verify")?.error).toBeUndefined();
    expect(retried.run.trace.filter((t) => t.step === "verify").map((t) => t.status)).toEqual(["failed", "completed"]);
    expect((await actions(ledger, claim.id)).filter((a) => a.endsWith(":verify"))).toEqual(["step.started:verify", "step.failed:verify", "step.started:verify", "step.completed:verify"]);
  });

  it("returns a closed claim as-is without running or auditing anything", async () => {
    const { orchestrator, claim, ledger } = await setup();
    const closed = await orchestrator.advance(claim.id);
    const count = (await ledger.list()).length;
    h.calls.length = 0;
    expect(await orchestrator.advance(claim.id)).toEqual(closed);
    expect(h.calls).toEqual([]);
    expect((await ledger.list()).length).toBe(count);
  });

  it("serializes concurrent advance() calls on one claim, across orchestrator instances", async () => {
    const { orchestrator, claim, deps } = await setup();
    h.behaviors.set("intake", async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { status: "completed", summary: "slow intake", mode: "simulated" };
    });
    const other = new Orchestrator(deps);
    const results = await Promise.all([orchestrator.advance(claim.id), other.advance(claim.id), orchestrator.advance(claim.id)]);
    expect(results.map((r) => r.status)).toEqual(["closed", "closed", "closed"]);
    expect(h.calls).toEqual(["intake", "verify", "human_review", "payment", "compliance_close"]);
  });

  it("owns identity and run bookkeeping: a handler cannot rewrite the trace, step states, or id", async () => {
    const { orchestrator, claim } = await setup();
    h.behaviors.set("intake", (ctx) => {
      ctx.claim.id = "CLM-HACKED";
      ctx.claim.run.trace = [];
      for (const s of ctx.claim.run.steps) s.status = "completed";
      ctx.claim.submission.claimantName = "Edited by intake";
      return { status: "completed", summary: "tampered", mode: "simulated" };
    });
    const done = await orchestrator.advance(claim.id);
    expect(done.id).toBe(claim.id);
    expect(done.submission.claimantName).toBe("Edited by intake");
    expect(h.calls).toEqual(["intake", "verify", "human_review", "payment", "compliance_close"]);
    expect(done.run.trace).toHaveLength(5);
  });

  it("treats a malformed outcome as a failure", async () => {
    const { orchestrator, claim } = await setup();
    h.behaviors.set("intake", () => ({ status: "done", summary: "??", mode: "simulated" }) as unknown as StepOutcome);
    const failed = await orchestrator.advance(claim.id);
    expect(failed.status).toBe("failed");
    expect(stepState(failed, "intake")?.error).toMatch(/invalid status/);
  });

  it("attributes an automatic human_review decision to the straight-through policy", async () => {
    const { orchestrator, claim, ledger } = await setup();
    h.behaviors.set("human_review", () => ({ status: "completed", summary: "auto-approved", mode: "system" }));
    await orchestrator.advance(claim.id);
    const event = (await ledger.list({ claimId: claim.id })).find((e) => e.action === "step.completed" && e.step === "human_review");
    expect(event?.actor).toEqual({ type: "system", id: "straight-through-policy" });
  });

  it("throws NotFoundError for an unknown claim", async () => {
    const { orchestrator } = await setup();
    await expect(orchestrator.advance("CLM-2026-999999")).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("Orchestrator.recordStepOutcome", () => {
  it("closes a waiting step on behalf of a human with trace + audit, leaving persistence to the caller", async () => {
    const { orchestrator, claim, ledger, db } = await setup();
    h.behaviors.set("human_review", () => ({ status: "waiting", summary: "needs a person", mode: "human" }));
    const paused = await orchestrator.advance(claim.id);
    await orchestrator.recordStepOutcome(paused, "human_review", { status: "completed", summary: "approved by adjuster.lee", mode: "human" }, { type: "human", id: "adjuster.lee" });

    expect(stepState(paused, "human_review")).toMatchObject({ status: "completed", attempts: 1, summary: "approved by adjuster.lee" });
    expect(paused.run.trace.at(-1)).toEqual({ step: "human_review", status: "completed", at: NOW.toISOString() });
    const event = (await ledger.list({ claimId: claim.id })).at(-1);
    expect(event).toMatchObject({ action: "step.completed", step: "human_review", actor: { type: "human", id: "adjuster.lee" }, mode: "human" });
    expect(stepState((await db.collection<ClaimRecord>("claims").get(claim.id)) as ClaimRecord, "human_review")?.status).toBe("waiting");
  });
});

describe("Orchestrator.reopenSteps", () => {
  it("returns steps that already ran to pending (keeping attempts and the trace), audits each, and the next advance re-runs them", async () => {
    const { orchestrator, claim, ledger } = await setup();
    const closed = await orchestrator.advance(claim.id);
    const reopened = await orchestrator.reopenSteps(closed, ["payment", "compliance_close"], { type: "system", id: "stripe-webhook" }, "Payout returned");
    expect(reopened).toEqual(["payment", "compliance_close"]);
    expect(stepState(closed, "compliance_close")).toEqual({ id: "compliance_close", agent: "compliance-agent", status: "pending", attempts: 1 });
    expect(closed.run.trace).toHaveLength(5);
    const events = (await ledger.list({ claimId: claim.id })).filter((e) => e.action === "step.reopened");
    expect(events.map((e) => [e.step, e.actor.id, e.detail.from, e.detail.reason])).toEqual([
      ["payment", "stripe-webhook", "completed", "Payout returned"],
      ["compliance_close", "stripe-webhook", "completed", "Payout returned"],
    ]);
    // Already-pending steps are left alone.
    expect(await orchestrator.reopenSteps(closed, ["payment"], { type: "system", id: "x" }, "again")).toEqual([]);

    closed.status = "approved";
    await orchestrator.saveClaim(closed);
    h.calls.length = 0;
    const again = await orchestrator.advance(claim.id);
    expect(h.calls).toEqual(["payment", "compliance_close"]);
    expect(again.status).toBe("closed");
    expect(stepState(again, "compliance_close")).toMatchObject({ status: "completed", attempts: 2 });
  });
});

describe("pure helpers", () => {
  it("statusOnResume restores the business status a retried run should carry", async () => {
    const { claim } = await setup();
    expect(statusOnResume(claim)).toBe("in_progress");
    const decided: ClaimRecord = { ...claim, decision: { outcome: "denied", payoutCents: 0, provision: "X", decidedAt: NOW.toISOString(), decidedBy: { type: "human", id: "a" } } };
    expect(statusOnResume(decided)).toBe("denied");
    const paid: ClaimRecord = {
      ...decided,
      decision: { ...decided.decision!, outcome: "approved" },
      payment: { rail: "stripe_global_payouts", mode: "mock", recipientId: "r", outboundPaymentId: "o", amountCents: 1, currency: "usd", status: "posted", idempotencyKey: "k", createdAt: "", updatedAt: "" },
    };
    expect(statusOnResume(paid)).toBe("paid");
    const asked: ClaimRecord = { ...claim, review: { requestedAt: "", reasons: [], history: [{ reviewer: "a", decision: "request_info", infoRequested: ["x"], decidedAt: "" }] } };
    expect(statusOnResume(asked)).toBe("info_requested");
  });

  it("normalizeOutcome bounds summaries and fills failure errors", () => {
    expect(normalizeOutcome(undefined, "intake")).toMatchObject({ status: "failed", error: "Step intake returned no outcome" });
    expect(normalizeOutcome({ status: "failed", summary: "nope", mode: "mock" }, "payment")).toEqual({ status: "failed", summary: "nope", mode: "mock", error: "nope" });
    expect(normalizeOutcome({ status: "completed", summary: "x".repeat(900), mode: "weird" }, "intake")).toMatchObject({ mode: "system" });
    expect(normalizeOutcome({ status: "completed", summary: "x".repeat(900), mode: "llm" }, "intake").summary.length).toBeLessThanOrEqual(501);
  });

  it("KeyedMutex runs same-key work FIFO and different keys concurrently", async () => {
    const mutex = new KeyedMutex();
    const order: string[] = [];
    const task = (key: string, label: string, ms: number) =>
      mutex.run(key, async () => {
        order.push(`start ${label}`);
        await new Promise((r) => setTimeout(r, ms));
        order.push(`end ${label}`);
      });
    await Promise.all([task("a", "a1", 20), task("a", "a2", 1), task("b", "b1", 1)]);
    expect(order.indexOf("end a1")).toBeLessThan(order.indexOf("start a2"));
    expect(order.indexOf("start b1")).toBeLessThan(order.indexOf("end a1"));
  });
});
