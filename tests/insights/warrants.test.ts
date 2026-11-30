/**
 * Step Warrants (WP6): the derived label per step is pinned, tied to how the pipeline behaves (payment cannot
 * complete without a decision; the gate step's handler is the human one), and the model-task registry behind it is
 * pinned to src/agents by a source scan, so a warrant cannot drift from the wiring without this file failing.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeInsightDeps, makeTestContext, scenarioSubmission, TEST_NOW } from "../helpers";
import { STEP_HANDLERS, STEP_ORDER } from "@/agents/registry";
import { DEFAULT_PROCESS_CHARTER } from "@/agents/assayer/charter";
import type { CharterNode, ProcessCharter, StepId, StepWarrant } from "@/core/types";
import { MONEY_STEP, STEP_MODEL_USE, WARRANT_LABEL, gateStandsBeforeMoney, stepModelUse, stepWarrant, stepWarrants } from "@/insights/warrants";

const charter = (): ProcessCharter => structuredClone(DEFAULT_PROCESS_CHARTER);
const node = (c: ProcessCharter, id: StepId): CharterNode => c.nodes.find((n) => n.id === id) as CharterNode;

const PINNED: Record<StepId, StepWarrant> = {
  intake: "agent_under_gate",
  crm_open: "rule_automated",
  acknowledge: "agent",
  verify: "agent_under_gate",
  grade: "agent_under_gate",
  human_review: "human",
  decision_notice: "agent",
  payment: "rule_automated",
  crm_settle: "rule_automated",
  compliance_close: "agent",
};

describe("stepWarrant on the shipped charter", () => {
  it("is pinned per step", () => {
    const c = charter();
    expect(Object.fromEntries(c.nodes.map((n) => [n.id, stepWarrant(n, c)]))).toEqual(PINNED);
    expect(Object.keys(PINNED)).toEqual(STEP_ORDER);
  });

  it("stepWarrants gives one row per step in charter order, with the model tasks behind the label", () => {
    const rows = stepWarrants(charter());
    expect(rows.map((r) => r.step)).toEqual(STEP_ORDER);
    expect(rows.map((r) => r.warrant)).toEqual(STEP_ORDER.map((s) => PINNED[s]));
    for (const r of rows) {
      expect(r.basis.length).toBeGreaterThan(20);
      expect(WARRANT_LABEL[r.warrant]).toBeTruthy();
      if (r.warrant === "rule_automated" || r.warrant === "human") expect(r.tasks).toEqual([]);
      else expect(r.tasks.length).toBeGreaterThan(0);
    }
    // Payment's only model use is the courtesy letter after the money has moved: shown, and not a reason to call the step an agent step.
    expect(rows.find((r) => r.step === "payment")).toMatchObject({ warrant: "rule_automated", tasks: [], sideTasks: ["letter.opening.payment_confirmation"] });
  });

  it("is derived, not stored: the charter carries no warrant field", () => {
    expect(JSON.stringify(DEFAULT_PROCESS_CHARTER)).not.toMatch(/warrant/i);
  });
});

describe("the warrant follows the charter's wiring", () => {
  it("a step that feeds the decision is 'under the gate' only while every path to payment passes a human step", () => {
    const c = charter();
    for (const step of ["intake", "verify", "grade"] as StepId[]) expect(gateStandsBeforeMoney(step, c)).toBe(true);

    const bypass = charter();
    bypass.edges.push({ from: "grade", to: "payment" });
    expect(stepWarrant(node(bypass, "grade"), bypass)).toBe("agent");
    expect(stepWarrant(node(bypass, "verify"), bypass)).toBe("agent");
    expect(stepWarrant(node(bypass, "intake"), bypass)).toBe("agent");

    const noGate = charter();
    node(noGate, "human_review").agent = "assayer-agent";
    expect(stepWarrant(node(noGate, "verify"), noGate)).toBe("agent");
    expect(stepWarrant(node(noGate, "human_review"), noGate)).toBe("rule_automated");
  });

  it("steps after the gate, the gate itself and the money step are never 'under the gate'", () => {
    const c = charter();
    expect(gateStandsBeforeMoney("human_review", c)).toBe(false);
    expect(gateStandsBeforeMoney("decision_notice", c)).toBe(false);
    expect(gateStandsBeforeMoney(MONEY_STEP, c)).toBe(false);
    expect(gateStandsBeforeMoney("crm_settle", c)).toBe(false);
    const noMoney = charter();
    noMoney.nodes = noMoney.nodes.filter((n) => n.id !== "payment");
    expect(gateStandsBeforeMoney("verify", noMoney)).toBe(false);
  });

  it("the human warrant comes from the charter's agent, whatever the registry says about tasks", () => {
    const c = charter();
    expect(stepWarrant(node(c, "human_review"), c)).toBe("human");
    const moved = charter();
    node(moved, "verify").agent = "human";
    expect(stepWarrant(node(moved, "verify"), moved)).toBe("human");
  });

  it("a step the registry does not know has no model task", () => {
    expect(stepModelUse("appeal")).toEqual({ tasks: [], sideTasks: [], feedsDecision: false });
    const c = charter();
    const extra = { ...node(c, "crm_open"), id: "appeal" as StepId };
    expect(stepWarrant(extra, c)).toBe("rule_automated");
  });
});

describe("tied to behaviour", () => {
  it("the gate step is handled by the human handler, and every other step by the charter's agent", () => {
    expect(STEP_HANDLERS.human_review.agent).toBe("human");
    for (const n of DEFAULT_PROCESS_CHARTER.nodes) expect(STEP_HANDLERS[n.id].agent).toBe(n.agent);
    expect(DEFAULT_PROCESS_CHARTER.nodes.filter((n) => n.agent === "human").map((n) => n.id)).toEqual(["human_review"]);
  });

  it("payment cannot complete without a decision on file", async () => {
    const ctx = makeTestContext({ scenario: "clean-auto", step: "payment" });
    expect(ctx.claim.decision).toBeUndefined();
    const outcome = await STEP_HANDLERS.payment.run(ctx);
    expect(outcome.status).not.toBe("completed");
    expect(ctx.claim.payment).toBeUndefined();
    const blocked = (await ctx.ledger.list()).filter((e) => e.action === "payment.blocked");
    expect(blocked).toHaveLength(1);
  });

  it("in a real run the gate's decision is on the ledger before any payout, and a claim waiting at the gate has none", async () => {
    const { meridian } = makeInsightDeps();
    const paid = await meridian.submitClaim(scenarioSubmission("clean-auto", TEST_NOW));
    const waiting = await meridian.submitClaim(scenarioSubmission("water-damage-home", TEST_NOW));
    const events = await meridian.listAudit();
    const seqOf = (claimId: string, action: string) => events.find((e) => e.claimId === claimId && e.action === action)?.seq;

    const decided = seqOf(paid.id, "review.straight_through");
    const payout = seqOf(paid.id, "payment.created");
    expect(decided).toBeDefined();
    expect(payout).toBeDefined();
    expect(decided as number).toBeLessThan(payout as number);
    // Everything the model tasks produced for this claim came before the gate recorded its decision.
    for (const action of ["intake.extracted", "verification.completed", "grading.completed"]) expect(seqOf(paid.id, action) as number).toBeLessThan(decided as number);

    expect(waiting.status).toBe("awaiting_human");
    expect(waiting.decision).toBeUndefined();
    expect(waiting.payment).toBeUndefined();
    expect(seqOf(waiting.id, "payment.created")).toBeUndefined();
  });
});

describe("the model-task registry is pinned to src/agents", () => {
  const root = join(process.cwd(), "src");
  const sourceOf = (dir: string): string =>
    readdirSync(join(root, dir), { withFileTypes: true })
      .filter((f) => f.isFile() && f.name.endsWith(".ts"))
      .map((f) => readFileSync(join(root, dir, f.name), "utf8"))
      .join("\n");

  const AGENT_DIRS = ["assayer", "comms", "compliance", "crm", "intake", "payment", "verification"];
  /** The agent module that owns each step's handler. */
  const MODULE_OF: Record<StepId, string> = {
    intake: "intake",
    crm_open: "crm",
    acknowledge: "comms",
    verify: "verification",
    grade: "assayer",
    human_review: "(core/hitl)",
    decision_notice: "comms",
    payment: "payment",
    crm_settle: "crm",
    compliance_close: "compliance",
  };

  it("covers every step exactly once", () => {
    expect(Object.keys(STEP_MODEL_USE)).toEqual(STEP_ORDER);
    expect(readdirSync(join(root, "agents"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()).toEqual([...AGENT_DIRS, "ops"].sort());
  });

  it("only four agent modules call the model, and the registry names their tasks", () => {
    const callers = AGENT_DIRS.filter((dir) => /\bllm\.generate\(/.test(sourceOf(join("agents", dir))));
    expect(callers).toEqual(["assayer", "comms", "intake", "verification"]);

    expect(sourceOf("agents/intake")).toContain('task: "fnol.extract"');
    expect(sourceOf("agents/verification")).toContain('task: "claim.verify"');
    expect(sourceOf("agents/assayer")).toContain('"grade.pre_decision" : "grade.final"');
    expect(sourceOf("agents/comms")).toContain("`letter.opening.${kind}`");
    // The final grade is the assayer's task run from the compliance step; letters go through the comms module.
    expect(sourceOf("agents/compliance")).toContain('gradeClaim(ctx, "final")');
    expect(sourceOf("agents/comms")).toContain('sendCommunication(ctx, "acknowledgment")');
    expect(sourceOf("agents/payment")).toContain('sendCommunication(ctx, "payment_confirmation")');
    expect(readFileSync(join(root, "core/hitl.ts"), "utf8")).toContain('sendCommunication(commsCtx, "info_request"');
  });

  it("a step has output tasks exactly when its module calls the model for that output", () => {
    const direct = new Set(["intake", "verification", "assayer", "comms"]);
    for (const step of STEP_ORDER) {
      const owner = MODULE_OF[step];
      // compliance_close runs the assayer's final grade; every other step's tasks come from its own module.
      const expectsTasks = direct.has(owner) || step === "compliance_close";
      expect(STEP_MODEL_USE[step].tasks.length > 0, step).toBe(expectsTasks);
    }
    expect(STEP_MODEL_USE.human_review).toMatchObject({ tasks: [], sideTasks: ["letter.opening.info_request"] });
  });

  it("every task name in the registry is one the code can emit", () => {
    const kinds = ["acknowledgment", "status_update", "decision_acceptance", "decision_denial", "info_request", "payment_confirmation"];
    const emitted = new Set(["fnol.extract", "claim.verify", "grade.pre_decision", "grade.final", ...kinds.map((k) => `letter.opening.${k}`)]);
    const types = readFileSync(join(root, "core/types.ts"), "utf8");
    const union = types.slice(types.indexOf("export type CommunicationKind ="), types.indexOf("export interface CommunicationRecord"));
    for (const k of kinds) expect(union).toContain(`"${k}"`);
    expect(union.match(/\| "/g)).toHaveLength(kinds.length);
    for (const use of Object.values(STEP_MODEL_USE)) for (const task of [...use.tasks, ...use.sideTasks]) expect(emitted.has(task), task).toBe(true);
    // Only extraction, verification and the pre-decision grade feed the decision.
    expect(STEP_ORDER.filter((s) => STEP_MODEL_USE[s].feedsDecision)).toEqual(["intake", "verify", "grade"]);
  });
});
