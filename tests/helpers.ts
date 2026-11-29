/**
 * Shared test helpers (any module's tests may use these).
 *
 *  - makeTestContext(overrides?) — a complete AgentContext: isolated on-disk db (unique temp dir per call;
 *    getDatabase caches by dir, so ":memory:" would be shared), its single ledger, simulated LLM, mock
 *    integrations, the sample policy book, the default Process Charter, and a fixed clock.
 *  - makeClaim(scenarioId) — a validated ClaimRecord for a demo scenario via createClaimRecord (not persisted).
 *  - makeInsightDeps(opts?) — a real service on its own temp store plus the InsightDeps its runtime hands to
 *    src/insights modules (same db, ledger, clock), for testing those modules directly.
 *
 * TEST_NOW is captured once at load. It is "fixed" for the run yet aligned with SAMPLE_POLICIES, whose
 * dates are relative to module-load time — a calendar-fixed clock would push scenario loss dates outside
 * the sample policy periods.
 */
// Import the registry before anything else from the agent graph so it is the root of that import cycle.
import { STEP_HANDLERS } from "@/agents/registry";
import { DEFAULT_PROCESS_CHARTER } from "@/agents/assayer";
import type { AgentContext, LlmClient, PolicyRepository } from "@/core/agent";
import { buildClaimRecord, createClaimRecord, formatClaimId, parseFnolSubmission } from "@/core/claim-factory";
import { loadConfig, type AppConfig } from "@/core/config";
import { getDatabase, type Database } from "@/core/db";
import type { Integrations } from "@/core/integrations";
import type { AuditLedger } from "@/core/ledger";
import { createLlmClient } from "@/core/llm";
import { buildAgentContext } from "@/core/orchestrator";
import { createPolicyRepository } from "@/core/policy-repo";
import { createMeridian, deepMerge, insightDepsOf, ledgerFor, type DeepPartial } from "@/core/runtime";
import type { MeridianService } from "@/core/service";
import type { AgentId, ClaimRecord, FnolSubmission, ProcessCharter, StepId } from "@/core/types";
import { SAMPLE_POLICIES } from "@/data/policies";
import { getScenario } from "@/data/scenarios";
import type { InsightDeps } from "@/insights/deps";
import { createIntegrations } from "@/integrations";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const TEST_NOW: Date = new Date();

export function fixedClock(at: Date = TEST_NOW): () => Date {
  const ms = at.getTime();
  return () => new Date(ms);
}

/** A brand-new, empty, file-backed database in its own temp dir. */
export function freshDatabase(): Database {
  return getDatabase(mkdtempSync(join(tmpdir(), "meridian-test-db-")));
}

/** Validated FNOL for a demo scenario, built relative to `now`. */
export function scenarioSubmission(scenarioId: string, now: Date = TEST_NOW, overrides: Partial<FnolSubmission> = {}): FnolSubmission {
  const scenario = getScenario(scenarioId);
  if (!scenario) throw new Error(`Unknown demo scenario "${scenarioId}"`);
  return parseFnolSubmission({ ...scenario.buildSubmission(now), ...overrides }, now);
}

export interface TestContextOverrides {
  /** The claim draft; defaults to a fresh claim for `scenario`. */
  claim?: ClaimRecord;
  /** Scenario for the default claim (default "clean-auto"). */
  scenario?: string;
  step?: StepId;
  agent?: AgentId | "human";
  now?: Date | (() => Date);
  config?: DeepPartial<AppConfig>;
  db?: Database;
  ledger?: AuditLedger;
  llm?: LlmClient;
  integrations?: Integrations;
  policies?: PolicyRepository;
  charter?: ProcessCharter;
}

let syntheticSeq = 900_000;

/** Synchronous default claim (ids from 900001 up, clear of db-sequenced ids). */
function defaultClaim(scenarioId: string, now: Date, charter: ProcessCharter): ClaimRecord {
  const submission = scenarioSubmission(scenarioId, now);
  const policy = submission.policyNumber ? SAMPLE_POLICIES.find((p) => p.policyNumber.toUpperCase() === submission.policyNumber?.toUpperCase()) : undefined;
  syntheticSeq += 1;
  return buildClaimRecord({ id: formatClaimId(now.getUTCFullYear(), syntheticSeq), submission, charter, now, jurisdiction: policy?.state });
}

export function makeTestContext(overrides: TestContextOverrides = {}): AgentContext {
  const now = typeof overrides.now === "function" ? overrides.now : fixedClock(overrides.now ?? TEST_NOW);
  const db = overrides.db ?? freshDatabase();
  const config = deepMerge(deepMerge(loadConfig(), { dataDir: db.dataDir, llm: { mode: "simulated" } }), overrides.config);
  const charter: ProcessCharter = overrides.charter ?? structuredClone(DEFAULT_PROCESS_CHARTER);
  const step = overrides.step ?? "intake";
  const agent = overrides.agent ?? STEP_HANDLERS[step]?.agent ?? charter.nodes.find((n) => n.id === step)?.agent ?? "intake-agent";
  return buildAgentContext(
    {
      config,
      db,
      ledger: overrides.ledger ?? ledgerFor(db),
      llm: overrides.llm ?? createLlmClient(config),
      integrations: overrides.integrations ?? createIntegrations(config, db),
      policies: overrides.policies ?? createPolicyRepository(),
      now,
    },
    { claim: overrides.claim ?? defaultClaim(overrides.scenario ?? "clean-auto", now(), charter), step, agent, charter },
  );
}

let claimIdDb: Database | undefined;

/**
 * Builds (does not persist) a ClaimRecord for a demo scenario through the real factory. Ids come from one
 * sequence per test file, so claims made here never collide with each other.
 */
export async function makeClaim(
  scenarioId: string,
  opts: { now?: Date; db?: Database; overrides?: Partial<FnolSubmission>; charter?: ProcessCharter } = {},
): Promise<ClaimRecord> {
  const now = opts.now ?? TEST_NOW;
  const db = opts.db ?? (claimIdDb ??= freshDatabase());
  return createClaimRecord(db, scenarioSubmission(scenarioId, now, opts.overrides), opts.charter ?? DEFAULT_PROCESS_CHARTER, now);
}

export interface InsightDepsOptions {
  /** Fixed instant or a movable clock (default TEST_NOW, fixed). */
  now?: Date | (() => Date);
  config?: DeepPartial<AppConfig>;
  /** Replaces deps.llm only (e.g. a scripted or hostile model); the service's own agents keep the simulated client. */
  llm?: LlmClient;
}

/**
 * A real MeridianService on a fresh temp store (simulated LLM, mock integrations) and the InsightDeps of its
 * runtime: `deps.db` and `deps.ledger` are the service's own, so anything written through one is visible through
 * the other. Call src/insights functions with `deps`; drive the pipeline with `meridian`.
 */
export function makeInsightDeps(opts: InsightDepsOptions = {}): { meridian: MeridianService; deps: InsightDeps } {
  const now = typeof opts.now === "function" ? opts.now : fixedClock(opts.now ?? TEST_NOW);
  const meridian = createMeridian({ now, config: deepMerge({ llm: { mode: "simulated" } } as DeepPartial<AppConfig>, opts.config) });
  const deps = insightDepsOf(meridian);
  return { meridian, deps: opts.llm ? { ...deps, llm: opts.llm } : deps };
}
