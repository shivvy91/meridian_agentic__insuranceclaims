/**
 * Agent runtime contracts.
 *
 * The orchestrator executes the Process Charter one step at a time. Each step is owned by a StepHandler
 * (exported by an agent module). The handler receives an AgentContext whose `claim` is a MUTABLE DRAFT:
 * handlers write their results directly onto it (e.g. `ctx.claim.intake = …`); the orchestrator persists
 * the draft after the step returns and records step state + audit events.
 */
import type { z } from "zod";
import type { AppConfig } from "./config";
import type { Database } from "./db";
import type { Integrations } from "./integrations";
import type { AuditLedger } from "./ledger";
import type {
  AgentId,
  AuditCategory,
  AuditEvent,
  ClaimRecord,
  ExecutionMode,
  ProcessCharter,
  Policy,
  StepId,
} from "./types";

/* ─────────────────────────────────── LLM ─────────────────────────────────── */

export type LlmEffort = "low" | "medium" | "high" | "xhigh";

export interface LlmRequest<T> {
  agent: AgentId;
  /** Short task label for audit, e.g. "fnol.extract". */
  task: string;
  /** Stable instructions (cached). Never interpolate timestamps/ids here — put them in `prompt`. */
  system: string;
  /** Per-call content: the claim facts, as compact JSON or prose. */
  prompt: string;
  /**
   * Output schema. Keep it structured-output friendly: only z.object / z.string / z.number / z.boolean /
   * z.enum / z.array; every field required (no .optional/.nullable/.default/.min/.max/.regex/unions).
   * Represent "none" as "" / 0 / [] and map to domain types afterwards.
   */
  schema: z.ZodType<T>;
  /** Deterministic fallback producing the same shape — used when no API key, or the LLM call fails/refuses. */
  simulate: () => T | Promise<T>;
  effort?: LlmEffort;
  maxTokens?: number;
}

export interface LlmResult<T> {
  data: T;
  mode: "llm" | "simulated";
  model?: string;
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number };
  /** Why we fell back to simulation (e.g. "no_api_key", "refusal:cyber", "api_error:529"). */
  fallbackReason?: string;
  /** True when the server-side refusal fallback served the response with another model. */
  servedByFallbackModel?: boolean;
  latencyMs: number;
}

export interface LlmClient {
  readonly mode: "llm" | "simulated";
  generate<T>(req: LlmRequest<T>): Promise<LlmResult<T>>;
  /** The resolved model id (llm mode) — undefined until first call or in simulated mode. */
  modelId(): Promise<string | undefined>;
}

/* ─────────────────────────────── Policies ─────────────────────────────── */

export interface PolicyRepository {
  get(policyNumber: string): Promise<Policy | undefined>;
  list(): Promise<Policy[]>;
  /** Fuzzy lookup used when FNOL lacks a policy number: by holder email (exact, case-insensitive) or name. */
  findByHolder(q: { email?: string; name?: string }): Promise<Policy | undefined>;
}

/* ─────────────────────────────── Context ─────────────────────────────── */

export interface AuditInput {
  action: string;
  category: AuditCategory;
  detail?: Record<string, unknown>;
  regulatoryRefs?: string[];
  mode?: ExecutionMode;
}

export interface AgentContext {
  /** Mutable draft of the claim. Write results onto it; the orchestrator persists after the step. */
  claim: ClaimRecord;
  step: StepId;
  agent: AgentId | "human";
  now(): Date;
  config: AppConfig;
  db: Database;
  llm: LlmClient;
  integrations: Integrations;
  ledger: AuditLedger;
  policies: PolicyRepository;
  charter: ProcessCharter;
  /** Append an audit event scoped to this claim + step, actor = this agent. */
  audit(input: AuditInput): Promise<AuditEvent>;
}

/* ─────────────────────────────── Steps ─────────────────────────────── */

export interface StepOutcome {
  /**
   * completed — step done, continue to the next applicable step
   * waiting   — pause the run (human-in-the-loop); `advance()` returns and resumes later
   * skipped   — not applicable for this claim (e.g. payment on a denial)
   * failed    — error; run halts with claim.status = "failed" (retryable via advance())
   */
  status: "completed" | "waiting" | "skipped" | "failed";
  summary: string;
  mode: ExecutionMode;
  error?: string;
}

export interface StepHandler {
  step: StepId;
  agent: AgentId | "human";
  run(ctx: AgentContext): Promise<StepOutcome>;
}

/* ─────────────────────────────── Roster ─────────────────────────────── */

export interface AgentDescriptor {
  id: AgentId;
  name: string;
  kind: "ai" | "integration" | "governance";
  role: string;
  description: string;
  steps: StepId[];
  /** External systems / tools the agent touches. */
  tools: string[];
  /** Env vars that switch it from mock/simulated to live. */
  liveEnv: string[];
}
