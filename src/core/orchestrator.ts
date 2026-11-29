/**
 * Orchestrator — executes a claim's run against the Process Charter, one step at a time.
 *
 * Guarantees:
 *  - Per-claim mutual exclusion (shared by every Orchestrator on the same Database), so concurrent
 *    advance() calls on one claim serialize instead of double-running steps.
 *  - The claim is persisted after every step, and every step attempt leaves `step.*` audit evidence
 *    (MDL-902 §4: pertinent events and their dates must be reconstructable from the claim file).
 *  - Handlers own the claim's business fields; the orchestrator alone owns `id`, `createdAt` and `run`
 *    (step states + trace), so the conformance trace cannot be rewritten by a step.
 *  - Exceptions become `failed` steps with a bounded message (never a stack). advance() on a failed
 *    claim retries from the failed step; on a closed claim it is a no-op.
 *  - A `waiting` step halts the run. Only the human gate turns that into `awaiting_human`; any other waiting
 *    step (a payout still settling) keeps the business status the step set.
 */
// Import the registry before anything else from the agent graph so it is the root of that import cycle.
import { STEP_HANDLERS, STEP_ORDER } from "@/agents/registry";
import { getActiveCharter } from "@/agents/assayer";
import type { AgentContext, LlmClient, PolicyRepository, StepHandler, StepOutcome } from "./agent";
import type { AppConfig } from "./config";
import type { Database } from "./db";
import { NotFoundError, errorMessage } from "./errors";
import { STRAIGHT_THROUGH_ACTOR } from "./hitl";
import type { Integrations } from "./integrations";
import type { AuditLedger } from "./ledger";
import type { ActorRef, AgentId, AuditEvent, ClaimRecord, ClaimStatus, ExecutionMode, ProcessCharter, StepId, StepState } from "./types";

export interface OrchestratorDeps {
  config: AppConfig;
  db: Database;
  ledger: AuditLedger;
  llm: LlmClient;
  integrations: Integrations;
  policies: PolicyRepository;
  now: () => Date;
}

export const ORCHESTRATOR_ACTOR: ActorRef = { type: "system", id: "orchestrator" };

const DONE: ReadonlySet<StepState["status"]> = new Set(["completed", "skipped"]);
const OUTCOME_STATUSES: ReadonlySet<StepOutcome["status"]> = new Set(["completed", "waiting", "skipped", "failed"]);
const EXECUTION_MODES: ReadonlySet<ExecutionMode> = new Set(["llm", "simulated", "mock", "live", "human", "system"]);
const MAX_SUMMARY_CHARS = 500;

/* ───────────────────────────── Per-claim mutex ───────────────────────────── */

/** FIFO async mutex keyed by string. Not re-entrant: never call advance() while holding a claim's lock. */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const tail = previous.then(() => gate);
    this.tails.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

const g = globalThis as unknown as { __meridianClaimLocks?: WeakMap<Database, KeyedMutex> };

/** One lock table per Database (on globalThis, like the db cache) so every service instance shares it. */
function claimLocksFor(db: Database): KeyedMutex {
  g.__meridianClaimLocks ??= new WeakMap();
  let locks = g.__meridianClaimLocks.get(db);
  if (!locks) {
    locks = new KeyedMutex();
    g.__meridianClaimLocks.set(db, locks);
  }
  return locks;
}

/* ───────────────────────────── Agent context ───────────────────────────── */

export function actorForAgent(agent: AgentId | "human", claim: ClaimRecord): ActorRef {
  if (agent === "human") return { type: "human", id: claim.review?.final?.reviewer ?? "review-queue" };
  return { type: "agent", id: agent };
}

/**
 * Builds the AgentContext handed to a step. `audit()` stamps claimId, step, actor and ts (from the
 * context clock) automatically. `now()` returns a fresh Date so a handler cannot mutate the clock.
 */
export function buildAgentContext(
  deps: OrchestratorDeps,
  args: { claim: ClaimRecord; step: StepId; agent: AgentId | "human"; charter: ProcessCharter; actor?: ActorRef },
): AgentContext {
  const actor = args.actor ?? actorForAgent(args.agent, args.claim);
  const ctx: AgentContext = {
    claim: args.claim,
    step: args.step,
    agent: args.agent,
    now: () => new Date(deps.now().getTime()),
    config: deps.config,
    db: deps.db,
    llm: deps.llm,
    integrations: deps.integrations,
    ledger: deps.ledger,
    policies: deps.policies,
    charter: args.charter,
    audit: (input) =>
      deps.ledger.append({
        ts: deps.now().toISOString(),
        claimId: ctx.claim.id,
        step: ctx.step,
        actor,
        action: input.action,
        category: input.category,
        mode: input.mode,
        detail: input.detail ?? {},
        regulatoryRefs: input.regulatoryRefs,
      }),
  };
  return ctx;
}

/* ───────────────────────────── Run helpers (pure) ───────────────────────────── */

export function isStepDone(state: StepState | undefined): boolean {
  return state !== undefined && DONE.has(state.status);
}

/** The step the run is positioned at: the first step of STEP_ORDER that is neither completed nor skipped. */
export function currentStep(claim: ClaimRecord): StepId | undefined {
  return STEP_ORDER.find((id) => !isStepDone(claim.run.steps.find((s) => s.id === id)));
}

/** Business status a claim returns to when a run (re)starts from `received` or `failed`. */
export function statusOnResume(claim: ClaimRecord): ClaimStatus {
  if (claim.payment?.status === "posted") return "paid";
  if (claim.decision) return claim.decision.outcome;
  if (claim.review && !claim.review.final && claim.review.history.at(-1)?.decision === "request_info") return "info_requested";
  return "in_progress";
}

function stepAgent(step: StepId, claim: ClaimRecord): AgentId | "human" {
  const handler = STEP_HANDLERS[step] as StepHandler | undefined;
  return handler?.agent ?? claim.run.steps.find((s) => s.id === step)?.agent ?? "human";
}

/** Finds the step's state, inserting a pending one (in STEP_ORDER position) if the run predates the step. */
function ensureStepState(claim: ClaimRecord, step: StepId): StepState {
  const existing = claim.run.steps.find((s) => s.id === step);
  if (existing) return existing;
  const created: StepState = { id: step, agent: stepAgent(step, claim), status: "pending", attempts: 0 };
  const order = (id: StepId) => STEP_ORDER.indexOf(id);
  const at = claim.run.steps.findIndex((s) => order(s.id) > order(step));
  if (at === -1) claim.run.steps.push(created);
  else claim.run.steps.splice(at, 0, created);
  return created;
}

function bounded(text: string, max = MAX_SUMMARY_CHARS): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Coerces whatever a handler returned into a well-formed outcome (a malformed return is a failure). */
export function normalizeOutcome(raw: unknown, step: StepId): StepOutcome {
  if (!raw || typeof raw !== "object") {
    const error = `Step ${step} returned no outcome`;
    return { status: "failed", summary: error, mode: "system", error };
  }
  const o = raw as Partial<Record<keyof StepOutcome, unknown>>;
  const status = OUTCOME_STATUSES.has(o.status as StepOutcome["status"]) ? (o.status as StepOutcome["status"]) : undefined;
  const mode = EXECUTION_MODES.has(o.mode as ExecutionMode) ? (o.mode as ExecutionMode) : "system";
  const summary = typeof o.summary === "string" ? bounded(o.summary) : "";
  if (!status) {
    const error = `Step ${step} returned an invalid status: ${String(o.status)}`;
    return { status: "failed", summary: summary || error, mode, error };
  }
  if (status === "failed") {
    const error = errorMessage(typeof o.error === "string" && o.error ? o.error : summary || `Step ${step} failed`);
    return { status, summary: summary || error, mode, error };
  }
  return { status, summary, mode };
}

/**
 * Writes an outcome onto the step state + trace and derives the claim status. Mutates `claim`.
 * `failed` → claim failed; `waiting` → awaiting_human only at the human gate (and not while info is requested).
 */
function applyOutcome(claim: ClaimRecord, state: StepState, outcome: StepOutcome, at: string): void {
  state.status = outcome.status;
  state.endedAt = at;
  state.mode = outcome.mode;
  state.summary = outcome.summary;
  if (outcome.status === "failed") state.error = outcome.error;
  else delete state.error;
  claim.run.trace.push({ step: state.id, status: outcome.status, at });
  if (outcome.status === "failed") claim.status = "failed";
  else if (outcome.status === "waiting" && state.id === "human_review" && claim.status !== "info_requested") claim.status = "awaiting_human";
}

function durationMs(state: StepState, endedAt: string): number | undefined {
  return state.startedAt ? Math.max(0, new Date(endedAt).getTime() - new Date(state.startedAt).getTime()) : undefined;
}

/* ───────────────────────────── Orchestrator ───────────────────────────── */

export class Orchestrator {
  private readonly locks: KeyedMutex;

  constructor(private readonly deps: OrchestratorDeps) {
    this.locks = claimLocksFor(deps.db);
  }

  private get claims() {
    return this.deps.db.collection<ClaimRecord>("claims");
  }

  private iso(): string {
    return this.deps.now().toISOString();
  }

  /** Runs `fn` while holding the claim's lock. `fn` must not call advance() for the same claim. */
  withClaimLock<T>(claimId: string, fn: () => Promise<T>): Promise<T> {
    return this.locks.run(claimId, fn);
  }

  async loadClaim(claimId: string): Promise<ClaimRecord> {
    const claim = await this.claims.get(claimId);
    if (!claim) throw new NotFoundError(`Claim ${claimId} not found`);
    return claim;
  }

  /** Persists the claim (bumping updatedAt) and returns the stored copy. */
  async saveClaim(claim: ClaimRecord): Promise<ClaimRecord> {
    claim.updatedAt = this.iso();
    return this.claims.upsert(claim);
  }

  /**
   * AgentContext over `claim` (NOT cloned: the caller's object is the draft the agent mutates).
   * Options let callers outside a step run (HITL, SLA sweep) pick the clock, actor, and charter.
   */
  async createContext(
    claim: ClaimRecord,
    step: StepId,
    agent: AgentId | "human",
    opts: { actor?: ActorRef; charter?: ProcessCharter; now?: () => Date } = {},
  ): Promise<AgentContext> {
    const charter = opts.charter ?? (await getActiveCharter(this.deps.db));
    return buildAgentContext({ ...this.deps, now: opts.now ?? this.deps.now }, { claim, step, agent, charter, actor: opts.actor });
  }

  /** Run the claim's workflow from its current position until it waits, fails, or completes. */
  advance(claimId: string): Promise<ClaimRecord> {
    return this.withClaimLock(claimId, () => this.advanceUnlocked(claimId));
  }

  /**
   * Records an outcome decided outside a handler run (a human decision closing the review gate):
   * updates the step state + trace and audits `step.<status>`. Mutates `claim`; the caller persists it.
   */
  async recordStepOutcome(claim: ClaimRecord, step: StepId, outcome: StepOutcome, actor: ActorRef): Promise<void> {
    const state = ensureStepState(claim, step);
    const at = this.iso();
    if (state.attempts === 0) state.attempts = 1;
    state.startedAt ??= at;
    const normalized = normalizeOutcome(outcome, step);
    applyOutcome(claim, state, normalized, at);
    await this.auditStep(claim, state, normalized, actor, { durationMs: durationMs(state, at) });
  }

  /**
   * Re-opens steps that already ran (e.g. crm_settle and compliance_close after a payout is reversed post-close):
   * back to `pending`, so the next advance() runs them again as a new attempt. The trace keeps the earlier
   * executions; each re-open is audited `step.reopened`. Mutates `claim`; the caller persists it.
   */
  async reopenSteps(claim: ClaimRecord, steps: readonly StepId[], actor: ActorRef, reason: string): Promise<StepId[]> {
    const reopened: StepId[] = [];
    for (const step of steps) {
      const state = claim.run.steps.find((s) => s.id === step);
      if (!state || state.status === "pending") continue;
      const from = state.status;
      state.status = "pending";
      delete state.startedAt;
      delete state.endedAt;
      delete state.summary;
      delete state.mode;
      delete state.error;
      reopened.push(step);
      await this.deps.ledger.append({
        ts: this.iso(),
        claimId: claim.id,
        step,
        actor,
        action: "step.reopened",
        category: "workflow",
        mode: "system",
        detail: { from, attempts: state.attempts, reason: bounded(reason) },
      });
    }
    return reopened;
  }

  private async advanceUnlocked(claimId: string): Promise<ClaimRecord> {
    let claim = await this.loadClaim(claimId);
    if (claim.status === "closed") return claim;
    const charter = await getActiveCharter(this.deps.db);
    // Each iteration completes, skips, or halts on a step, so a well-formed run needs at most
    // STEP_ORDER.length iterations; the budget turns any future regression into a failure, not a hang.
    const budget = STEP_ORDER.length * 2;
    for (let executed = 0; ; executed++) {
      const step = currentStep(claim);
      if (!step) return this.finishRun(claim, executed > 0);
      if (executed >= budget) return this.haltRunaway(claim, step, budget);
      const result = await this.executeStep(claim, step, charter);
      claim = result.claim;
      if (result.outcome.status === "waiting" || result.outcome.status === "failed") return claim;
    }
  }

  private async executeStep(claim: ClaimRecord, step: StepId, charter: ProcessCharter): Promise<{ claim: ClaimRecord; outcome: StepOutcome }> {
    const handler = STEP_HANDLERS[step] as StepHandler | undefined;
    const state = ensureStepState(claim, step);
    // A waiting step (human gate) is re-polled, not re-attempted: same attempt, no new trace entry
    // unless it actually moves on — otherwise every poll would look like rework to the assayer.
    const resuming = state.status === "waiting";
    if (!resuming) {
      state.status = "running";
      state.attempts += 1;
      state.startedAt = this.iso();
      delete state.endedAt;
      delete state.error;
      delete state.summary;
      delete state.mode;
      if (claim.status === "received" || claim.status === "failed") claim.status = statusOnResume(claim);
      claim = await this.saveClaim(claim);
      await this.auditStepStarted(claim, claim.run.steps.find((s) => s.id === step) ?? state);
    }

    const before = claim;
    const ctx = buildAgentContext(this.deps, { claim: structuredClone(before), step, agent: state.agent, charter });
    const outcome = await invokeHandler(handler, ctx);

    const next = ctx.claim;
    next.id = before.id;
    next.createdAt = before.createdAt;
    next.run = structuredClone(before.run);
    const nextState = ensureStepState(next, step);

    if (resuming && outcome.status === "waiting") {
      // Still waiting: keep the step as-is; persist only if the handler changed the claim file.
      const changed = JSON.stringify({ ...next, updatedAt: "" }) !== JSON.stringify({ ...before, updatedAt: "" });
      return { claim: changed ? await this.saveClaim(next) : before, outcome };
    }

    const at = this.iso();
    applyOutcome(next, nextState, outcome, at);
    const saved = await this.saveClaim(next);
    await this.auditStep(saved, nextState, outcome, stepActor(nextState.agent, outcome.mode, saved), { durationMs: durationMs(nextState, at) });
    return { claim: saved, outcome };
  }

  private async finishRun(claim: ClaimRecord, ranSteps: boolean): Promise<ClaimRecord> {
    const closing = claim.status !== "closed";
    if (closing) claim.status = "closed";
    const saved = closing ? await this.saveClaim(claim) : claim;
    if (ranSteps || closing) {
      await this.auditRun(saved, "run.completed", {
        charterVersion: saved.run.charterVersion,
        stepExecutions: saved.run.trace.length,
        cycleTimeMs: Math.max(0, this.deps.now().getTime() - new Date(saved.createdAt).getTime()),
      });
    }
    return saved;
  }

  private async haltRunaway(claim: ClaimRecord, step: StepId, budget: number): Promise<ClaimRecord> {
    const state = ensureStepState(claim, step);
    const error = `Run halted: exceeded ${budget} step executions in a single advance (possible loop at ${step})`;
    const at = this.iso();
    applyOutcome(claim, state, { status: "failed", summary: error, mode: "system", error }, at);
    const saved = await this.saveClaim(claim);
    await this.auditRun(saved, "run.halted", { step, budget });
    return saved;
  }

  private auditStepStarted(claim: ClaimRecord, state: StepState): Promise<AuditEvent> {
    return this.deps.ledger.append({
      ts: this.iso(),
      claimId: claim.id,
      step: state.id,
      actor: state.agent === "human" ? ORCHESTRATOR_ACTOR : { type: "agent", id: state.agent },
      action: "step.started",
      category: "workflow",
      mode: "system",
      detail: { attempt: state.attempts, agent: state.agent },
    });
  }

  private auditStep(claim: ClaimRecord, state: StepState, outcome: StepOutcome, actor: ActorRef, extra: { durationMs?: number }): Promise<AuditEvent> {
    return this.deps.ledger.append({
      ts: this.iso(),
      claimId: claim.id,
      step: state.id,
      actor,
      action: `step.${outcome.status}`,
      category: "workflow",
      mode: outcome.mode,
      detail: {
        attempt: state.attempts,
        agent: state.agent,
        summary: outcome.summary,
        durationMs: extra.durationMs,
        ...(outcome.status === "failed" ? { error: outcome.error } : {}),
      },
    });
  }

  private auditRun(claim: ClaimRecord, action: string, detail: Record<string, unknown>): Promise<AuditEvent> {
    return this.deps.ledger.append({
      ts: this.iso(),
      claimId: claim.id,
      actor: ORCHESTRATOR_ACTOR,
      action,
      category: "workflow",
      mode: "system",
      detail: { ...detail, status: claim.status },
    });
  }
}

/** Actor for `step.<outcome>` events: the step's agent; the straight-through policy when the human gate auto-decided. */
function stepActor(agent: AgentId | "human", mode: ExecutionMode, claim: ClaimRecord): ActorRef {
  if (agent === "human" && mode === "system") return STRAIGHT_THROUGH_ACTOR;
  return actorForAgent(agent, claim);
}

async function invokeHandler(handler: StepHandler | undefined, ctx: AgentContext): Promise<StepOutcome> {
  if (!handler) {
    const error = `No handler registered for step ${ctx.step}`;
    return { status: "failed", summary: error, mode: "system", error };
  }
  try {
    return normalizeOutcome(await handler.run(ctx), ctx.step);
  } catch (err) {
    const error = errorMessage(err);
    return { status: "failed", summary: bounded(`${ctx.step} failed: ${error}`), mode: "system", error };
  }
}
