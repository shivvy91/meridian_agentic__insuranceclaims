/**
 * InsightDeps — what the process-insight modules (src/insights) receive from the runtime.
 *
 * Insights are derived read models over the claim store and the audit ledger; the few that write (proving runs,
 * impact-study and Sourcebook amendments, the dossier publication record, the cohort seeder) do it through these
 * handles and audit every write. Built by `MeridianRuntime.insightDeps()`.
 *
 * Import discipline: modules under src/insights must NOT import @/core/runtime (the runtime imports them). This
 * file is type-only for that reason.
 */
import type { LlmClient, PolicyRepository } from "@/core/agent";
import type { AppConfig } from "@/core/config";
import type { Database } from "@/core/db";
import type { AuditLedger } from "@/core/ledger";
import type { MeridianService } from "@/core/service";

export interface InsightDeps {
  db: Database;
  /** The single hash-chain writer for `db`. */
  ledger: AuditLedger;
  config: AppConfig;
  /** The runtime's injected clock (returns a fresh Date each call). Never call `new Date()` for "now". */
  now: () => Date;
  policies: PolicyRepository;
  /** The LLM client the runtime already holds (Sourcebook drafting; simulated when no key is configured). */
  llm: LlmClient;
  /**
   * A sibling service on the SAME Database and ledger with its own clock and config patch (cohort seeding only).
   * The patch is deep-merged over this runtime's config; `dataDir` in a patch is ignored (the sibling always shares
   * this store). The sibling builds its own LLM client and integration adapters from the patched config.
   */
  spawn(now: () => Date, patch?: Record<string, unknown>): MeridianService;
}
