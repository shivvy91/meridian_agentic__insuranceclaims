/**
 * AI observability — pure summaries over the audit ledger, claim files, and the Calibration Log (no I/O).
 *
 * Every AI agent audits each LLM call as `action: "llm.generate"`, `category: "llm"`, `mode: "llm" | "simulated"`
 * with `detail: { task, model?, fallbackReason?, usage?: { inputTokens, outputTokens, cacheReadTokens? }, latencyMs }`
 * (see LlmResult in ./agent). The ledger is the source of truth, so these numbers are reproducible from the
 * hash-chained record rather than from in-process counters that vanish on restart.
 *
 * Definitions used throughout:
 *  - offline call   — simulated because the client is configured offline (no API key / MERIDIAN_LLM_MODE=simulated).
 *  - fallback       — a call that attempted Claude but was served by the deterministic engine (refusal, schema or
 *                     parse failure, API error, max_tokens, model discovery failure). Offline calls are NOT fallbacks.
 *  - fallback rate  — fallbacks / (Claude-served calls + fallbacks); null when nothing attempted Claude.
 *  - percentiles    — nearest-rank (always an observed value; with fewer than 20 samples p95 is the maximum).
 *  - cost           — only when per-million-token prices are supplied (MERIDIAN_LLM_*_USD_PER_MTOK); nothing here
 *                     knows any model's price.
 */
import { headlineGrade, straightThroughOfDecided } from "./metrics";
import type { AgentId, AuditEvent, ClaimRecord, CalibrationEntry, FraudSignal, LetterGrade, StepId } from "./types";

/* ───────────────────────────── LLM call records ───────────────────────────── */

export const LLM_ACTION = "llm.generate";

export type LlmFallbackCategory = "offline" | "refusal" | "schema" | "api_error" | "max_tokens" | "model_discovery" | "other" | "unspecified";

export const FALLBACK_CATEGORY_LABELS: Record<LlmFallbackCategory, string> = {
  offline: "Offline by configuration",
  refusal: "Refusal",
  schema: "Schema / parse failure",
  api_error: "API error",
  max_tokens: "Output truncated (max_tokens)",
  model_discovery: "Model discovery failed",
  other: "Other",
  unspecified: "Reason not recorded",
};

/** Maps an LlmResult.fallbackReason (e.g. "refusal:cyber", "api_error:529") to a category. */
export function classifyFallbackReason(reason: string | undefined): LlmFallbackCategory {
  if (!reason) return "unspecified";
  if (reason === "simulated_mode" || reason === "no_api_key") return "offline";
  if (reason.startsWith("refusal")) return "refusal";
  if (reason === "schema_validation_failed" || reason === "unparseable_output") return "schema";
  if (reason.startsWith("api_error")) return "api_error";
  if (reason === "max_tokens") return "max_tokens";
  if (reason.startsWith("model_discovery_failed")) return "model_discovery";
  return "other";
}

/**
 * The agent that owns an LLM task (its prompt + schema), by task namespace. The audit actor is the agent whose
 * step invoked the call, which differs for shared helpers: the compliance agent's close step requests the
 * Assayer's `grade.final`, and the payment step sends the Communications agent's confirmation letter.
 * The `llm.generate` detail does not carry LlmRequest.agent, so ownership is inferred here; unknown tasks fall
 * back to the actor.
 */
const TASK_OWNERS: readonly { prefix: string; agent: AgentId }[] = [
  { prefix: "fnol.", agent: "intake-agent" },
  { prefix: "claim.verify", agent: "verification-agent" },
  { prefix: "grade.", agent: "assayer-agent" },
  { prefix: "charter.", agent: "assayer-agent" },
  { prefix: "letter.", agent: "comms-agent" },
];

export function llmTaskOwner(task: string, actorId: string): string {
  return TASK_OWNERS.find((t) => task.startsWith(t.prefix))?.agent ?? actorId;
}

/** Display order for agents in tables (AI agents in pipeline order first). */
const AGENT_ORDER: readonly string[] = ["intake-agent", "verification-agent", "assayer-agent", "comms-agent"];

export interface LlmCallRecord {
  eventId: string;
  seq: number;
  ts: string;
  claimId?: string;
  step?: StepId;
  /** Agent owning the task (see llmTaskOwner). */
  agent: string;
  /** Audit actor that invoked the call. */
  invokedBy: string;
  task: string;
  mode: "llm" | "simulated";
  model?: string;
  fallbackReason?: string;
  /** Set for simulated calls. */
  fallbackCategory?: LlmFallbackCategory;
  /** Attempted Claude but was served by the deterministic engine. */
  isFallback: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  hasUsage: boolean;
  latencyMs: number | null;
  /** Communications agent only (llm mode): whether the model's opening paragraph passed the screen. */
  openingAccepted?: boolean;
}

const finiteNonNeg = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);

export function isLlmCallEvent(e: AuditEvent): boolean {
  return e.action === LLM_ACTION;
}

/** Normalizes one `llm.generate` event; defensive about detail shapes (the ledger stores whatever was audited). */
export function toLlmCall(e: AuditEvent): LlmCallRecord {
  const d = e.detail ?? {};
  const task = str(d.task) ?? "unknown";
  const usage = d.usage && typeof d.usage === "object" ? (d.usage as Record<string, unknown>) : undefined;
  const inputTokens = finiteNonNeg(usage?.inputTokens);
  const outputTokens = finiteNonNeg(usage?.outputTokens);
  const fallbackReason = str(d.fallbackReason);
  // An event without mode=llm is treated as simulated: only a Claude-served result is ever recorded as "llm".
  const mode: LlmCallRecord["mode"] = e.mode === "llm" ? "llm" : "simulated";
  const fallbackCategory = mode === "simulated" ? classifyFallbackReason(fallbackReason) : undefined;
  return {
    eventId: e.id,
    seq: e.seq,
    ts: e.ts,
    claimId: e.claimId,
    step: e.step,
    agent: llmTaskOwner(task, e.actor?.id ?? "unknown"),
    invokedBy: e.actor?.id ?? "unknown",
    task,
    mode,
    model: str(d.model),
    fallbackReason,
    fallbackCategory,
    isFallback: mode === "simulated" && fallbackCategory !== "offline",
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    cacheReadTokens: finiteNonNeg(usage?.cacheReadTokens) ?? 0,
    hasUsage: inputTokens !== undefined || outputTokens !== undefined,
    latencyMs: finiteNonNeg(d.latencyMs) ?? null,
    openingAccepted: typeof d.openingAccepted === "boolean" ? d.openingAccepted : undefined,
  };
}

/** `llm.generate` events as call records, in ledger order. */
export function extractLlmCalls(events: readonly AuditEvent[]): LlmCallRecord[] {
  return events
    .filter(isLlmCallEvent)
    .map(toLlmCall)
    .sort((a, b) => a.seq - b.seq);
}

/* ───────────────────────────── Statistics ───────────────────────────── */

/** Nearest-rank percentile (p in 0..100) of the finite values; null when there are none. */
export function percentile(values: readonly number[], p: number): number | null {
  const xs = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (xs.length === 0) return null;
  const rank = Math.ceil((Math.min(100, Math.max(0, p)) / 100) * xs.length);
  return xs[Math.max(0, rank - 1)];
}

const ratio = (num: number, den: number): number | null => (den === 0 ? null : num / den);
const mean = (xs: readonly number[]): number | null => (xs.length === 0 ? null : xs.reduce((s, x) => s + x, 0) / xs.length);

export interface LatencyStats {
  samples: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
  meanMs: number | null;
  totalMs: number;
}

export function latencyStats(values: readonly number[]): LatencyStats {
  const xs = values.filter((v) => Number.isFinite(v));
  return {
    samples: xs.length,
    p50Ms: percentile(xs, 50),
    p95Ms: percentile(xs, 95),
    maxMs: xs.length === 0 ? null : Math.max(...xs),
    meanMs: mean(xs),
    totalMs: xs.reduce((s, x) => s + x, 0),
  };
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** Calls whose event reported token usage (simulated calls never do; fallbacks after a response may). */
  callsWithUsage: number;
}

export interface ModeMix {
  llm: number;
  /** offline + fallback */
  simulated: number;
  offline: number;
  fallback: number;
}

export interface LlmGroupSummary {
  key: string;
  calls: number;
  mix: ModeMix;
  fallbackRate: number | null;
  usage: UsageTotals;
  latency: LatencyStats;
}

export interface AgentLlmSummary extends LlmGroupSummary {
  tasks: string[];
}

export interface TaskLlmSummary extends LlmGroupSummary {
  agent: string;
}

export interface ClaimLlmSummary extends LlmGroupSummary {
  claimId: string;
  firstAt: string;
  lastAt: string;
  tasks: string[];
}

function summarizeGroup(key: string, calls: readonly LlmCallRecord[]): LlmGroupSummary {
  const mix: ModeMix = { llm: 0, simulated: 0, offline: 0, fallback: 0 };
  const usage: UsageTotals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, callsWithUsage: 0 };
  const latencies: number[] = [];
  for (const c of calls) {
    if (c.mode === "llm") mix.llm += 1;
    else {
      mix.simulated += 1;
      if (c.isFallback) mix.fallback += 1;
      else mix.offline += 1;
    }
    usage.inputTokens += c.inputTokens;
    usage.outputTokens += c.outputTokens;
    usage.cacheReadTokens += c.cacheReadTokens;
    if (c.hasUsage) usage.callsWithUsage += 1;
    if (c.latencyMs !== null) latencies.push(c.latencyMs);
  }
  return { key, calls: calls.length, mix, fallbackRate: ratio(mix.fallback, mix.llm + mix.fallback), usage, latency: latencyStats(latencies) };
}

function groupBy<K extends string>(calls: readonly LlmCallRecord[], keyOf: (c: LlmCallRecord) => K): Map<K, LlmCallRecord[]> {
  const out = new Map<K, LlmCallRecord[]>();
  for (const c of calls) {
    const k = keyOf(c);
    const list = out.get(k);
    if (list) list.push(c);
    else out.set(k, [c]);
  }
  return out;
}

const distinct = (xs: readonly string[]): string[] => [...new Set(xs)];

function agentRank(agent: string): number {
  const i = AGENT_ORDER.indexOf(agent);
  return i === -1 ? AGENT_ORDER.length : i;
}

/* ───────────────────────────── Cost (opt-in) ───────────────────────────── */

export const LLM_PRICE_ENV = {
  input: "MERIDIAN_LLM_INPUT_USD_PER_MTOK",
  output: "MERIDIAN_LLM_OUTPUT_USD_PER_MTOK",
  cacheRead: "MERIDIAN_LLM_CACHE_READ_USD_PER_MTOK",
} as const;

/** USD per million tokens. Supplied by the operator; never defaulted in code. */
export interface LlmPrices {
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
  cacheReadUsdPerMTok?: number;
}

export interface LlmPriceConfig {
  prices: LlmPrices | null;
  /** Required variables that are unset (input and output prices are both required for an estimate). */
  missing: string[];
  /** Variables that are set but are not a finite, non-negative number. */
  invalid: string[];
}

/** Reads MERIDIAN_LLM_*_USD_PER_MTOK from an env record (pass process.env from a page or route). */
export function readLlmPrices(env: Readonly<Record<string, string | undefined>>): LlmPriceConfig {
  const missing: string[] = [];
  const invalid: string[] = [];
  const read = (name: string, required: boolean): number | undefined => {
    const raw = env[name]?.trim();
    if (!raw) {
      if (required) missing.push(name);
      return undefined;
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) {
      invalid.push(name);
      return undefined;
    }
    return n;
  };
  const input = read(LLM_PRICE_ENV.input, true);
  const output = read(LLM_PRICE_ENV.output, true);
  const cacheRead = read(LLM_PRICE_ENV.cacheRead, false);
  const prices = input !== undefined && output !== undefined ? { inputUsdPerMTok: input, outputUsdPerMTok: output, ...(cacheRead !== undefined ? { cacheReadUsdPerMTok: cacheRead } : {}) } : null;
  return { prices, missing, invalid };
}

export interface CostEstimate {
  currency: "USD";
  totalUsd: number;
  inputUsd: number;
  outputUsd: number;
  /** null when cache-read tokens were observed but no cache-read price was supplied. */
  cacheReadUsd: number | null;
  prices: LlmPrices;
  notes: string[];
}

export function estimateLlmCost(usage: UsageTotals, prices: LlmPrices): CostEstimate {
  const perToken = (usdPerMTok: number) => usdPerMTok / 1_000_000;
  const inputUsd = usage.inputTokens * perToken(prices.inputUsdPerMTok);
  const outputUsd = usage.outputTokens * perToken(prices.outputUsdPerMTok);
  const notes = [
    "Estimate from tokens recorded in the audit ledger × the configured per-million-token prices.",
    "Cache-write (cache creation) tokens are not recorded in llm.generate events and are not included.",
  ];
  let cacheReadUsd: number | null = 0;
  if (usage.cacheReadTokens > 0) {
    if (prices.cacheReadUsdPerMTok === undefined) {
      cacheReadUsd = null;
      notes.push(`${usage.cacheReadTokens} cache-read tokens are not priced — set ${LLM_PRICE_ENV.cacheRead} to include them.`);
    } else {
      cacheReadUsd = usage.cacheReadTokens * perToken(prices.cacheReadUsdPerMTok);
    }
  }
  return { currency: "USD", totalUsd: inputUsd + outputUsd + (cacheReadUsd ?? 0), inputUsd, outputUsd, cacheReadUsd, prices, notes };
}

/* ───────────────────────────── LLM telemetry summary ───────────────────────────── */

export interface FallbackReasonCount {
  reason: string;
  category: LlmFallbackCategory;
  /** false for offline-by-configuration reasons. */
  isFallback: boolean;
  count: number;
}

export interface LlmTelemetrySummary {
  totals: {
    calls: number;
    llm: number;
    simulated: number;
    offline: number;
    fallbacks: number;
    /** Calls that attempted Claude (llm + fallbacks). */
    attempted: number;
    fallbackRate: number | null;
    /** What the recorded calls show: none, all offline, all attempted Claude, or a mix (e.g. after a config change). */
    executionMode: "none" | "simulated" | "llm" | "mixed";
    usage: UsageTotals;
    latency: LatencyStats;
    /** Model ids reported by Claude-served or attempted calls (runtime data, not configuration). */
    models: string[];
    claims: number;
    firstAt?: string;
    lastAt?: string;
  };
  /** Every simulated-call reason, most frequent first (offline reasons included and marked). */
  fallbackReasons: FallbackReasonCount[];
  fallbackCategories: Record<LlmFallbackCategory, number>;
  byAgent: AgentLlmSummary[];
  byTask: TaskLlmSummary[];
  byClaim: ClaimLlmSummary[];
  /** Communications agent: Claude-written opening paragraphs that passed / failed the screen (template used on failure). */
  letterOpenings: { llm: number; accepted: number; rejected: number };
  cost: CostEstimate | null;
}

export interface TelemetryOptions {
  /** Per-million-token prices; when absent no cost is estimated. */
  prices?: LlmPrices | null;
}

const emptyCategories = (): Record<LlmFallbackCategory, number> => ({
  offline: 0,
  refusal: 0,
  schema: 0,
  api_error: 0,
  max_tokens: 0,
  model_discovery: 0,
  other: 0,
  unspecified: 0,
});

/** Summarizes every `llm.generate` event in `events` (other events are ignored, so the whole ledger can be passed). */
export function summarizeLlmTelemetry(events: readonly AuditEvent[], opts: TelemetryOptions = {}): LlmTelemetrySummary {
  const calls = extractLlmCalls(events);
  const all = summarizeGroup("all", calls);

  const reasons = new Map<string, FallbackReasonCount>();
  const categories = emptyCategories();
  for (const c of calls) {
    if (c.mode !== "simulated" || !c.fallbackCategory) continue;
    categories[c.fallbackCategory] += 1;
    const reason = c.fallbackReason ?? "(not recorded)";
    const entry = reasons.get(reason) ?? { reason, category: c.fallbackCategory, isFallback: c.isFallback, count: 0 };
    entry.count += 1;
    reasons.set(reason, entry);
  }

  const byAgent: AgentLlmSummary[] = [...groupBy(calls, (c) => c.agent)]
    .map(([agent, list]) => ({ ...summarizeGroup(agent, list), tasks: distinct(list.map((c) => c.task)) }))
    .sort((a, b) => agentRank(a.key) - agentRank(b.key) || a.key.localeCompare(b.key));

  const byTask: TaskLlmSummary[] = [...groupBy(calls, (c) => c.task)]
    .map(([task, list]) => ({ ...summarizeGroup(task, list), agent: list[0].agent }))
    .sort((a, b) => agentRank(a.agent) - agentRank(b.agent) || b.calls - a.calls || a.key.localeCompare(b.key));

  const byClaim: ClaimLlmSummary[] = [...groupBy(calls, (c) => c.claimId ?? "")]
    .filter(([claimId]) => claimId !== "")
    .map(([claimId, list]) => ({
      ...summarizeGroup(claimId, list),
      claimId,
      firstAt: list[0].ts,
      lastAt: list[list.length - 1].ts,
      tasks: distinct(list.map((c) => c.task)),
    }))
    .sort((a, b) => a.claimId.localeCompare(b.claimId));

  const openings = calls.filter((c) => c.agent === "comms-agent" && c.mode === "llm");
  const accepted = openings.filter((c) => c.openingAccepted === true).length;
  const attempted = all.mix.llm + all.mix.fallback;
  const executionMode: LlmTelemetrySummary["totals"]["executionMode"] =
    calls.length === 0 ? "none" : attempted === 0 ? "simulated" : all.mix.offline === 0 ? "llm" : "mixed";

  return {
    totals: {
      calls: calls.length,
      llm: all.mix.llm,
      simulated: all.mix.simulated,
      offline: all.mix.offline,
      fallbacks: all.mix.fallback,
      attempted,
      fallbackRate: all.fallbackRate,
      executionMode,
      usage: all.usage,
      latency: all.latency,
      models: distinct(calls.map((c) => c.model).filter((m): m is string => m !== undefined)),
      claims: byClaim.length,
      firstAt: calls[0]?.ts,
      lastAt: calls[calls.length - 1]?.ts,
    },
    fallbackReasons: [...reasons.values()].sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
    fallbackCategories: categories,
    byAgent,
    byTask,
    byClaim,
    letterOpenings: { llm: openings.length, accepted, rejected: openings.filter((c) => c.openingAccepted === false).length },
    cost: opts.prices ? estimateLlmCost(all.usage, opts.prices) : null,
  };
}

/* ───────────────────────────── AI quality ───────────────────────────── */

export const LETTER_GRADES: readonly LetterGrade[] = ["A", "B", "C", "D", "F"];

export interface ConfidenceStats {
  count: number;
  average: number | null;
  min: number | null;
  max: number | null;
  /** Rules-produced confidences (simulated) and Claude-adjusted ones (llm) are not the same instrument. */
  byMode: { llm: { count: number; average: number | null }; simulated: { count: number; average: number | null } };
}

export interface FraudSignalFrequency {
  code: string;
  /** Claims carrying the signal at least once. */
  claims: number;
  /** Share of verified claims. */
  share: number;
  maxSeverity: FraudSignal["severity"];
}

export interface AiQualitySummary {
  claims: number;
  calibrationLog: {
    entries: number;
    agreed: number;
    overridden: number;
    agreementRate: number | null;
    overrideRate: number | null;
    overridesByReason: { reasonCode: string; count: number }[];
  };
  grades: {
    graded: number;
    /** Headline grade per claim: latest final grade, else latest grade of any stage. */
    distribution: Record<LetterGrade, number>;
    averageScore: number | null;
    /** Who wrote each grade report's narrative (all stages). */
    narrativeModes: { llm: number; simulated: number; other: number };
  };
  confidence: { intake: ConfidenceStats; verification: ConfidenceStats };
  /** Routing at the latest pre-decision grade; `straightThroughRate` here is a share of routed claims. */
  routing: { routed: number; straightThrough: number; humanReview: number; notYetRouted: number; straightThroughRate: number | null };
  /** The "Straight-through" KPI: a share of decided claims, the same figure as the Command Center (`straightThroughOfDecided`). */
  decided: { claims: number; straightThrough: number; straightThroughRate: number | null };
  recommendations: { verified: number; approve: number; deny: number; investigate: number };
  fraudSignals: FraudSignalFrequency[];
  claimsWithFraudSignals: number;
}

function confidenceStats(items: readonly { value: number; mode: string }[]): ConfidenceStats {
  const values = items.map((i) => i.value).filter((v) => Number.isFinite(v));
  const pick = (mode: "llm" | "simulated") => {
    const xs = items.filter((i) => i.mode === mode && Number.isFinite(i.value)).map((i) => i.value);
    return { count: xs.length, average: mean(xs) };
  };
  return {
    count: values.length,
    average: mean(values),
    min: values.length === 0 ? null : Math.min(...values),
    max: values.length === 0 ? null : Math.max(...values),
    byMode: { llm: pick("llm"), simulated: pick("simulated") },
  };
}

const SEVERITY_RANK: Record<FraudSignal["severity"], number> = { low: 0, medium: 1, high: 2 };

/** Latest pre-decision grade (the one whose routing the human gate enforces). */
function routingGrade(claim: ClaimRecord) {
  return [...claim.grades]
    .filter((g) => g.stage === "pre_decision")
    .sort((a, b) => a.gradedAt.localeCompare(b.gradedAt))
    .at(-1);
}

export function summarizeAiQuality(claims: readonly ClaimRecord[], decisions: readonly CalibrationEntry[]): AiQualitySummary {
  const agreed = decisions.filter((d) => d.agreed).length;
  const overrides = new Map<string, number>();
  for (const d of decisions) if (!d.agreed) overrides.set(d.reasonCode ?? "unspecified", (overrides.get(d.reasonCode ?? "unspecified") ?? 0) + 1);

  const distribution = Object.fromEntries(LETTER_GRADES.map((l) => [l, 0])) as Record<LetterGrade, number>;
  const headline = claims.map(headlineGrade).filter((g) => g !== undefined);
  for (const g of headline) distribution[g.letter] += 1;
  const narrativeModes = { llm: 0, simulated: 0, other: 0 };
  for (const g of claims.flatMap((c) => c.grades)) {
    if (g.mode === "llm") narrativeModes.llm += 1;
    else if (g.mode === "simulated") narrativeModes.simulated += 1;
    else narrativeModes.other += 1;
  }

  let straightThrough = 0;
  let humanReview = 0;
  for (const c of claims) {
    const decision = routingGrade(c)?.routing.decision;
    if (decision === "straight_through") straightThrough += 1;
    else if (decision === "human_review") humanReview += 1;
  }
  const routed = straightThrough + humanReview;
  const decidedTally = straightThroughOfDecided(claims);

  const verified = claims.filter((c) => c.verification !== undefined);
  const recommendations = { verified: verified.length, approve: 0, deny: 0, investigate: 0 };
  const signals = new Map<string, { claims: number; maxSeverity: FraudSignal["severity"] }>();
  let claimsWithFraudSignals = 0;
  for (const c of verified) {
    const v = c.verification!;
    recommendations[v.recommendation] += 1;
    if (v.fraudSignals.length > 0) claimsWithFraudSignals += 1;
    const seen = new Map<string, FraudSignal["severity"]>();
    for (const s of v.fraudSignals) {
      const prev = seen.get(s.code);
      if (prev === undefined || SEVERITY_RANK[s.severity] > SEVERITY_RANK[prev]) seen.set(s.code, s.severity);
    }
    for (const [code, severity] of seen) {
      const entry = signals.get(code) ?? { claims: 0, maxSeverity: severity };
      entry.claims += 1;
      if (SEVERITY_RANK[severity] > SEVERITY_RANK[entry.maxSeverity]) entry.maxSeverity = severity;
      signals.set(code, entry);
    }
  }

  return {
    claims: claims.length,
    calibrationLog: {
      entries: decisions.length,
      agreed,
      overridden: decisions.length - agreed,
      agreementRate: ratio(agreed, decisions.length),
      overrideRate: ratio(decisions.length - agreed, decisions.length),
      overridesByReason: [...overrides].map(([reasonCode, count]) => ({ reasonCode, count })).sort((a, b) => b.count - a.count || a.reasonCode.localeCompare(b.reasonCode)),
    },
    grades: {
      graded: headline.length,
      distribution,
      averageScore: mean(headline.map((g) => g.overallScore)),
      narrativeModes,
    },
    confidence: {
      intake: confidenceStats(claims.flatMap((c) => (c.intake ? [{ value: c.intake.confidence, mode: c.intake.mode }] : []))),
      verification: confidenceStats(verified.map((c) => ({ value: c.verification!.confidence, mode: c.verification!.mode }))),
    },
    routing: { routed, straightThrough, humanReview, notYetRouted: claims.length - routed, straightThroughRate: ratio(straightThrough, routed) },
    decided: { claims: decidedTally.decided, straightThrough: decidedTally.straightThrough, straightThroughRate: decidedTally.rate },
    recommendations,
    fraudSignals: [...signals]
      .map(([code, s]) => ({ code, claims: s.claims, share: s.claims / verified.length, maxSeverity: s.maxSeverity }))
      .sort((a, b) => b.claims - a.claims || SEVERITY_RANK[b.maxSeverity] - SEVERITY_RANK[a.maxSeverity] || a.code.localeCompare(b.code)),
    claimsWithFraudSignals,
  };
}

/* ───────────────────────────── Offline evaluation report ───────────────────────────── */

/**
 * Headline view of `evals/reports/latest.json` (written by `npm run eval`). The report comes from a separate
 * harness, so this reader is deliberately tolerant. It understands:
 *  - metric maps grouped up to three levels deep, whose leaves are numbers or Ratio objects
 *    `{ value: number | null, hits, total }` (a null value = "not measured");
 *  - threshold outcomes: arrays of `{ metric, value, rule: { min?, max? }, pass, note? }` (or `threshold`/`min` fields);
 *  - a `thresholds` map `{ "<dotted.metric>": { min?, max? } | number }`;
 * and ignores everything else (confusion matrices, per-case results).
 */
export interface EvalMetricView {
  key: string;
  label: string;
  /** null = the report says the metric was not measured (empty slice). */
  value: number | null;
  threshold?: number;
  /** "min": value must be ≥ threshold; "max": value must be ≤ threshold. */
  direction?: "min" | "max";
  pass?: boolean;
  /** Numerator / denominator for Ratio metrics. */
  sample?: { hits: number; total: number };
  note?: string;
  kind: "ratio" | "count" | "ms" | "number";
}

export interface EvalReportView {
  generatedAt?: string;
  mode?: string;
  /** The split the run covered (`filter.split`, e.g. "all"): what `cases` and `failingCases` count. */
  split?: string;
  /** The split the threshold gate scored (`gate.split`, e.g. "dev"): what the recorded verdicts and gate values cover. */
  gateSplit?: string;
  cases?: number;
  failingCases?: number;
  /** Cases and failing cases per dataset split, in first-seen order; empty when case results carry no split. */
  bySplit: { split: string; cases: number; failing: number }[];
  /** Overall threshold verdict (as recorded, else derived from per-metric verdicts). */
  passed?: boolean;
  /** Thresholded metrics first, in report order. */
  metrics: EvalMetricView[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);

function firstOf<T>(sources: readonly unknown[], keys: readonly string[], read: (v: unknown) => T | undefined): T | undefined {
  for (const s of sources) {
    if (!isObj(s)) continue;
    for (const k of keys) {
      const v = read(s[k]);
      if (v !== undefined) return v;
    }
  }
  return undefined;
}

const VALUE_KEYS = ["value", "actual", "observed", "score", "rate"] as const;
const PASS_KEYS = ["pass", "passed", "ok"] as const;

function metricKind(key: string, value: number | null, isRatio: boolean): EvalMetricView["kind"] {
  if (isRatio) return "ratio";
  if (/latency|duration|(^|[^a-z])ms$|Ms$/i.test(key)) return "ms";
  if (value !== null && value >= 0 && value <= 1 && /rate|accuracy|recall|precision|match|share|f1|coverage|agreement|safety|score/i.test(key)) return "ratio";
  if (value !== null && Number.isInteger(value) && /count|calls|cases|total|failures|errors|tokens/i.test(key)) return "count";
  return "number";
}

/** "extraction.lossTypeAccuracy" → "Extraction · loss type accuracy". */
export function evalMetricLabel(key: string): string {
  return key
    .split(/[.:/]/)
    .filter(Boolean)
    .map((part) =>
      part
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/[_-]+/g, " ")
        .trim()
        .toLowerCase(),
    )
    .map((s, i) => (i === 0 ? s.charAt(0).toUpperCase() + s.slice(1) : s))
    .join(" · ");
}

/** A threshold from `{ min }` / `{ max }` / `{ threshold }` (min semantics), or a bare number (min). */
function readRule(v: unknown): { threshold: number; direction: "min" | "max" } | undefined {
  const n = num(v);
  if (n !== undefined) return { threshold: n, direction: "min" };
  if (!isObj(v)) return undefined;
  const min = num(v.min) ?? num(v.minimum) ?? num(v.threshold);
  if (min !== undefined) return { threshold: min, direction: "min" };
  const max = num(v.max) ?? num(v.maximum);
  return max !== undefined ? { threshold: max, direction: "max" } : undefined;
}

/** A leaf metric object: has a value-like key (possibly null) — Ratio, or `{ value, threshold, pass }`. */
function metricFromObject(key: string, o: Obj): EvalMetricView | undefined {
  const valueKey = VALUE_KEYS.find((k) => k in o && (o[k] === null || num(o[k]) !== undefined));
  if (!valueKey) return undefined;
  const value = num(o[valueKey]) ?? null;
  const hits = num(o.hits);
  const total = num(o.total);
  const isRatio = hits !== undefined && total !== undefined;
  const rule = readRule(o.rule) ?? readRule({ min: o.min, max: o.max, threshold: o.threshold });
  return {
    key,
    label: evalMetricLabel(key),
    value,
    threshold: rule?.threshold,
    direction: rule?.direction,
    pass: firstOf([o], PASS_KEYS, bool),
    sample: isRatio ? { hits: hits!, total: total! } : undefined,
    note: text(o.note),
    kind: metricKind(key, value, isRatio),
  };
}

function flattenMetrics(source: unknown, prefix = "", depth = 0, out: EvalMetricView[] = []): EvalMetricView[] {
  if (!isObj(source) || depth > 3) return out;
  for (const [k, v] of Object.entries(source)) {
    const key = prefix ? `${prefix}.${k}` : k;
    const n = num(v);
    if (n !== undefined) out.push({ key, label: evalMetricLabel(key), value: n, kind: metricKind(key, n, false) });
    else if (isObj(v)) {
      const m = metricFromObject(key, v);
      if (m) out.push(m);
      else flattenMetrics(v, key, depth + 1, out);
    }
  }
  return out;
}

/** Arrays of threshold outcomes: objects naming a `metric` and carrying a boolean verdict. */
function findOutcomeArray(raw: Obj): Obj[] | undefined {
  const isOutcomes = (v: unknown): v is Obj[] => Array.isArray(v) && v.length > 0 && v.every((x) => isObj(x) && typeof (x.metric ?? x.name ?? x.key) === "string" && typeof (x.pass ?? x.passed) === "boolean");
  for (const v of Object.values(raw)) {
    if (isOutcomes(v)) return v;
    if (isObj(v)) for (const inner of Object.values(v)) if (isOutcomes(inner)) return inner;
  }
  return undefined;
}

function thresholdMap(source: unknown): Map<string, { threshold: number; direction: "min" | "max" }> {
  const out = new Map<string, { threshold: number; direction: "min" | "max" }>();
  if (!isObj(source)) return out;
  for (const [k, v] of Object.entries(source)) {
    const rule = readRule(v);
    if (rule) out.set(k, rule);
  }
  return out;
}

export function parseEvalReport(raw: unknown): EvalReportView | null {
  if (!isObj(raw)) return null;
  // `filter` holds the split the run covered and `execution` the mode (evals/lib/report.ts). The gate's split is a
  // different thing, read separately below, so `gate` is deliberately not a metadata source.
  const meta = [raw, raw.meta, raw.run, raw.config, raw.environment, raw.summary, raw.filter, raw.execution];

  const metricSource = [raw.metrics, isObj(raw.summary) ? raw.summary.metrics : undefined, raw.headline].find(isObj);
  const metrics = flattenMetrics(metricSource);
  const byKey = new Map(metrics.map((m) => [m.key, m]));

  // Threshold outcomes are authoritative for verdicts; merge them onto the metric map (or stand alone).
  for (const o of findOutcomeArray(raw) ?? []) {
    const key = text(o.metric) ?? text(o.name) ?? text(o.key);
    if (!key) continue;
    const outcome = metricFromObject(key, o) ?? { key, label: evalMetricLabel(key), value: null, kind: metricKind(key, null, false) };
    outcome.pass = bool(o.pass) ?? bool(o.passed);
    const existing = byKey.get(key);
    if (existing) {
      existing.threshold = outcome.threshold ?? existing.threshold;
      existing.direction = outcome.direction ?? existing.direction;
      existing.pass = outcome.pass;
      existing.note = outcome.note ?? existing.note;
    } else {
      metrics.push(outcome);
      byKey.set(key, outcome);
    }
  }

  for (const [key, rule] of thresholdMap(raw.thresholds)) {
    const m = byKey.get(key);
    if (!m || m.threshold !== undefined) continue;
    m.threshold = rule.threshold;
    m.direction = rule.direction;
  }

  for (const m of metrics) {
    if (m.pass !== undefined || m.threshold === undefined) continue;
    // Same rule as the harness gate: an unmeasured metric does not pass.
    m.pass = m.value !== null && (m.direction === "max" ? m.value <= m.threshold : m.value >= m.threshold);
  }

  const results = [raw.cases, raw.results, raw.caseResults, raw.perCase].find(Array.isArray) as unknown[] | undefined;
  const cases = results?.length ?? firstOf(meta, ["caseCount", "totalCases", "cases"], num);
  const isFailing = (r: unknown) => isObj(r) && (r.pass === false || r.passed === false);
  const failingCases = Array.isArray(raw.failures) ? raw.failures.length : results?.filter(isFailing).length;

  const bySplit = new Map<string, { split: string; cases: number; failing: number }>();
  for (const r of results ?? []) {
    const split = isObj(r) ? text(r.split) : undefined;
    if (!split) continue;
    const entry = bySplit.get(split) ?? { split, cases: 0, failing: 0 };
    entry.cases += 1;
    if (isFailing(r)) entry.failing += 1;
    bySplit.set(split, entry);
  }

  const verdicts = metrics.map((m) => m.pass).filter((p): p is boolean => p !== undefined);
  const recorded = firstOf([raw, raw.summary, raw.gate, raw.ci], ["passed", "pass", "ok", "thresholdsPassed", "allPassed"], bool);

  return {
    generatedAt: firstOf(meta, ["generatedAt", "generated_at", "runAt", "ranAt", "date", "createdAt", "timestamp", "startedAt", "finishedAt"], text),
    mode: firstOf(meta, ["mode", "executionMode", "llmMode"], text),
    split: firstOf(meta, ["split"], text),
    gateSplit: firstOf([raw.gate, raw.ci], ["split"], text),
    cases,
    failingCases,
    bySplit: [...bySplit.values()],
    passed: recorded ?? (verdicts.length > 0 ? verdicts.every(Boolean) : undefined),
    metrics: [...metrics.filter((m) => m.threshold !== undefined), ...metrics.filter((m) => m.threshold === undefined)],
  };
}
