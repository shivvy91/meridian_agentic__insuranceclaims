/**
 * Step Warrants — who is entitled to decide each step of the charter, as the code is wired today (WP6).
 *
 * A warrant is derived, never stored: the charter has no warrant field and nothing here proposes changing one.
 *
 *  - `human`            — the step's agent on the charter is "human" (the review gate).
 *  - `rule_automated`   — no model task produces the step's own output; rules and integrations do the work.
 *  - `agent_under_gate` — a model task's output feeds the adjudication decision, and on the charter every path from
 *                         the step to the money step passes through a human-agent step. The model contributes
 *                         judgment; money moves only after the gate has recorded a decision.
 *  - `agent`            — a model task produces part of the step's output and no gate stands between that output and
 *                         its effect (a letter's opening sentence, the final grade). Code still screens the prose and
 *                         clamps the numbers; what is absent is a review gate.
 *
 * The gate itself is code: it records an approval without a person when every routing condition holds
 * (straight-through). "Under the gate" therefore means "under the gate's rules", not "always seen by a person".
 *
 * STEP_MODEL_USE is a code-owned registry of which model tasks each step runs. It is pinned to src/agents by a
 * source-scan test (tests/insights/warrants.test.ts): the test fails when a step handler gains or loses a model
 * call, so a warrant cannot drift from the wiring it describes without someone editing this file.
 *
 * Pure: no clock, no I/O.
 */
import type { CharterNode, ProcessCharter, StepId, StepWarrant } from "@/core/types";

export interface StepModelUse {
  /** Model tasks that produce part of the step's own output (task names as written to `llm.generate` events). */
  tasks: readonly string[];
  /** Model tasks the step triggers for something other than its own output (e.g. a courtesy letter). */
  sideTasks: readonly string[];
  /** Whether the tasks' output is an input to the approve / deny / amount decision. */
  feedsDecision: boolean;
}

export const STEP_MODEL_USE: Readonly<Record<StepId, StepModelUse>> = {
  intake: { tasks: ["fnol.extract"], sideTasks: [], feedsDecision: true },
  crm_open: { tasks: [], sideTasks: [], feedsDecision: false },
  acknowledge: { tasks: ["letter.opening.acknowledgment"], sideTasks: [], feedsDecision: false },
  verify: { tasks: ["claim.verify"], sideTasks: [], feedsDecision: true },
  grade: { tasks: ["grade.pre_decision"], sideTasks: [], feedsDecision: true },
  human_review: { tasks: [], sideTasks: ["letter.opening.info_request"], feedsDecision: false },
  decision_notice: { tasks: ["letter.opening.decision_acceptance", "letter.opening.decision_denial"], sideTasks: [], feedsDecision: false },
  payment: { tasks: [], sideTasks: ["letter.opening.payment_confirmation"], feedsDecision: false },
  crm_settle: { tasks: [], sideTasks: [], feedsDecision: false },
  compliance_close: { tasks: ["grade.final"], sideTasks: [], feedsDecision: false },
};

/** The step that moves money. Pay-after-decision is enforced inside it (src/agents/payment). */
export const MONEY_STEP: StepId = "payment";

const NO_MODEL: StepModelUse = { tasks: [], sideTasks: [], feedsDecision: false };

export function stepModelUse(step: string): StepModelUse {
  return Object.hasOwn(STEP_MODEL_USE, step) ? STEP_MODEL_USE[step as StepId] : NO_MODEL;
}

/**
 * True when the charter declares a human-agent step on every path from `from` to the money step (and such a path
 * exists). Removing the human steps from the graph must leave the money step unreachable.
 */
export function gateStandsBeforeMoney(from: StepId, charter: ProcessCharter): boolean {
  const nodes = Array.isArray(charter.nodes) ? charter.nodes : [];
  const edges = Array.isArray(charter.edges) ? charter.edges : [];
  if (!nodes.some((n) => n.id === MONEY_STEP)) return false;
  const human = new Set<string>(nodes.filter((n) => n.agent === "human").map((n) => n.id));
  if (human.has(from)) return false;
  const reaches = (blocked: ReadonlySet<string>): boolean => {
    const seen = new Set<string>([from]);
    const queue: string[] = [from];
    while (queue.length > 0) {
      const at = queue.shift() as string;
      if (at === MONEY_STEP) return true;
      for (const e of edges) {
        if (e.from !== at || seen.has(e.to) || blocked.has(e.to)) continue;
        seen.add(e.to);
        queue.push(e.to);
      }
    }
    return false;
  };
  return from !== MONEY_STEP && reaches(new Set()) && !reaches(human);
}

export function stepWarrant(node: CharterNode, charter: ProcessCharter): StepWarrant {
  if (node.agent === "human") return "human";
  const use = stepModelUse(node.id);
  if (use.tasks.length === 0) return "rule_automated";
  return use.feedsDecision && gateStandsBeforeMoney(node.id, charter) ? "agent_under_gate" : "agent";
}

export const WARRANT_LABEL: Readonly<Record<StepWarrant, string>> = {
  human: "Human",
  rule_automated: "Rule-automated",
  agent_under_gate: "Agent, under the gate",
  agent: "Agent",
};

const WARRANT_MEANING: Readonly<Record<StepWarrant, string>> = {
  human: "A person decides. The gate records an approval without one only when every straight-through condition holds.",
  rule_automated: "Rules and integrations produce the step's output; no model task does.",
  agent_under_gate: "A model task's output feeds the decision; money moves only after the review gate has recorded one.",
  agent: "A model task writes part of the step's output. Code screens or clamps it; no review gate stands before it takes effect.",
};

export interface StepWarrantRow {
  step: StepId;
  label: string;
  agent: CharterNode["agent"];
  warrant: StepWarrant;
  tasks: readonly string[];
  sideTasks: readonly string[];
  /** One sentence: what the warrant means for this step. */
  basis: string;
}

/** One row per charter step, in charter order. */
export function stepWarrants(charter: ProcessCharter): StepWarrantRow[] {
  const nodes = Array.isArray(charter.nodes) ? charter.nodes : [];
  return nodes.map((node) => {
    const warrant = stepWarrant(node, charter);
    const use = stepModelUse(node.id);
    return { step: node.id, label: node.label, agent: node.agent, warrant, tasks: use.tasks, sideTasks: use.sideTasks, basis: WARRANT_MEANING[warrant] };
  });
}
