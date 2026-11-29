/**
 * Vercel Ops Agent — platform health checks, gated deployments, and deployment status.
 *
 *  - runOpsCheck: ledger integrity, data dir writable, each integration's mode/config, LLM mode, MDL-902
 *    SLA backlog, stuck claims, Vercel env sanity (CRON_SECRET), admin token, latest deployment. The report
 *    is stored in `ops_reports` and audited as `ops.check`.
 *  - triggerDeployment: production requires the latest ops check to be recent and free of `fail`;
 *    blocked, failed and triggered attempts are all audited.
 *  - listDeployments: lists deployments and polls in-flight ones once so their state moves forward.
 */
import type { AppConfig } from "@/core/config";
import type { Database } from "@/core/db";
import { ConflictError, ValidationError, errorMessage } from "@/core/errors";
import type { DeployClient, Integrations } from "@/core/integrations";
import type { AuditLedger } from "@/core/ledger";
import type { ActorRef, ClaimRecord, DeploymentRecord, LedgerVerification, OpsReport } from "@/core/types";
import {
  CHECK_NAMES,
  adminTokenCheck,
  countChecks,
  dataDirCheck,
  integrationChecks,
  latestDeploymentCheck,
  ledgerCheck,
  llmCheck,
  slaBacklogCheck,
  stuckClaimsCheck,
  summarizeChecks,
  vercelEnvCheck,
  type DeploymentProbe,
  type OpsCheck,
  type OpsEnv,
} from "./checks";

export interface OpsDeps {
  config: AppConfig;
  db: Database;
  ledger: AuditLedger;
  integrations: Integrations;
  listClaims: () => Promise<ClaimRecord[]>;
  now: () => Date;
  /** Environment to inspect (presence only — values are never reported). Defaults to process.env. */
  env?: OpsEnv;
}

export const OPS_ACTOR: ActorRef = { type: "agent", id: "ops-agent" };
/** A production deploy must be backed by an ops check no older than this. */
export const OPS_CHECK_MAX_AGE_MINS = 60;
/** Stored ops reports beyond this many (oldest first) are pruned. */
export const MAX_STORED_REPORTS = 50;
/** listDeployments polls at most this many in-flight deployments per call. */
const MAX_POLLS_PER_LIST = 5;
const DEFAULT_LIST_LIMIT = 20;

const reports = (db: Database) => db.collection<OpsReport>("ops_reports");

function reportSeq(report: OpsReport): number {
  const n = Number(/(\d+)$/.exec(report.id)?.[1] ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** Most recently created report first (creation order, robust to time-travelled clocks). */
function newestReportsFirst(a: OpsReport, b: OpsReport): number {
  return reportSeq(b) - reportSeq(a) || b.at.localeCompare(a.at);
}

export async function listOpsReports(db: Database): Promise<OpsReport[]> {
  return (await reports(db).list()).sort(newestReportsFirst);
}

export async function latestOpsReport(db: Database): Promise<OpsReport | undefined> {
  return (await listOpsReports(db))[0];
}

async function pruneReports(db: Database): Promise<void> {
  const all = await listOpsReports(db);
  for (const old of all.slice(MAX_STORED_REPORTS)) await reports(db).delete(old.id);
}

/* ───────────────────────────── Health check ───────────────────────────── */

async function safeVerify(ledger: AuditLedger): Promise<LedgerVerification> {
  try {
    return await ledger.verify();
  } catch (err) {
    return { ok: false, count: 0, headHash: "", reason: `verification threw: ${errorMessage(err)}` };
  }
}

async function probeLatestDeployment(deploy: DeployClient): Promise<DeploymentProbe> {
  try {
    const [latest] = await deploy.listDeployments(1);
    const deployment = latest && isInFlight(latest) ? await deploy.getDeployment(latest.id).catch(() => latest) : latest;
    return { ok: true, deployment, mode: deploy.mode };
  } catch (err) {
    return { ok: false, error: errorMessage(err), mode: deploy.mode };
  }
}

function claimChecks(claims: ClaimRecord[] | Error, now: Date): OpsCheck[] {
  if (claims instanceof Error) {
    const detail = `Could not load claims: ${errorMessage(claims)}`;
    return [
      { name: CHECK_NAMES.sla, status: "fail", detail },
      { name: CHECK_NAMES.stuck, status: "fail", detail },
    ];
  }
  return [slaBacklogCheck(claims, now), stuckClaimsCheck(claims, now)];
}

export async function runOpsCheck(deps: OpsDeps): Promise<OpsReport> {
  const now = deps.now();
  const env = deps.env ?? process.env;
  const [verification, claims, deployment] = await Promise.all([
    safeVerify(deps.ledger),
    deps.listClaims().catch((err: unknown) => (err instanceof Error ? err : new Error(String(err)))),
    probeLatestDeployment(deps.integrations.deploy),
  ]);

  const checks: OpsCheck[] = [
    ledgerCheck(verification),
    dataDirCheck(deps.config.dataDir, env),
    ...integrationChecks(deps.config, deps.integrations, env),
    llmCheck(deps.config, env),
    ...claimChecks(claims, now),
    vercelEnvCheck(deps.config, env),
    adminTokenCheck(deps.config, env),
    latestDeploymentCheck(deployment),
  ];

  const seq = await deps.db.nextSequence("ops_report");
  const report: OpsReport = {
    id: `ops_${String(seq).padStart(6, "0")}`,
    at: now.toISOString(),
    checks,
    summary: summarizeChecks(checks),
    mode: deps.integrations.deploy.mode,
  };
  if (deployment.ok && deployment.deployment) report.deployment = deployment.deployment;

  await reports(deps.db).upsert(report);
  await pruneReports(deps.db);

  const counts = countChecks(checks);
  await deps.ledger.append({
    ts: report.at,
    actor: OPS_ACTOR,
    action: "ops.check",
    category: "ops",
    mode: report.mode,
    detail: {
      reportId: report.id,
      ...counts,
      failing: checks.filter((c) => c.status === "fail").map((c) => c.name),
      warnings: checks.filter((c) => c.status === "warn").map((c) => c.name),
      ledgerOk: verification.ok,
      ledgerHead: verification.headHash,
    },
  });
  return report;
}

/* ───────────────────────────── Deployments ───────────────────────────── */

export type ProductionGate = { allowed: true; report: OpsReport } | { allowed: false; reason: string; report?: OpsReport };

/** Pure production-deploy gate: the latest ops check must exist, be recent, and contain no `fail`. */
export function productionGate(latest: OpsReport | undefined, now: Date, maxAgeMins = OPS_CHECK_MAX_AGE_MINS): ProductionGate {
  if (!latest) {
    return { allowed: false, reason: "Production deploys require a passing ops check, and none has been run. Run an ops check (POST /api/ops/check) first." };
  }
  const ageMins = Math.floor((now.getTime() - Date.parse(latest.at)) / 60_000);
  if (ageMins > maxAgeMins) {
    return {
      allowed: false,
      report: latest,
      reason: `Production deploys require an ops check from the last ${maxAgeMins} minutes; the latest (${latest.id}) is ${ageMins} minutes old. Run a new ops check first.`,
    };
  }
  const failing = latest.checks.filter((c) => c.status === "fail");
  if (failing.length > 0) {
    return {
      allowed: false,
      report: latest,
      reason: `Production deploy blocked: ops check ${latest.id} has ${failing.length} failing check${failing.length === 1 ? "" : "s"}: ${failing.map((c) => `${c.name} — ${c.detail}`).join(" | ")}`,
    };
  }
  return { allowed: true, report: latest };
}

export async function triggerDeployment(deps: OpsDeps, target: "preview" | "production", reason: string): Promise<DeploymentRecord> {
  if (target !== "preview" && target !== "production") throw new ValidationError('target must be "preview" or "production"', [{ path: "target", message: "invalid" }]);
  const why = typeof reason === "string" ? reason.trim() : "";
  if (!why) throw new ValidationError("reason is required", [{ path: "reason", message: "required" }]);

  const now = deps.now();
  const ts = now.toISOString();
  const ref = deps.config.vercel.gitRef;
  const mode = deps.integrations.deploy.mode;
  const auditReason = why.slice(0, 200);

  let gateReportId: string | undefined;
  if (target === "production") {
    const gate = productionGate(await latestOpsReport(deps.db), now);
    if (!gate.allowed) {
      await deps.ledger.append({
        ts,
        actor: OPS_ACTOR,
        action: "ops.deploy.blocked",
        category: "ops",
        mode,
        detail: { target, ref, reason: auditReason, gateReportId: gate.report?.id, failing: gate.report?.checks.filter((c) => c.status === "fail").map((c) => c.name) ?? [] },
      });
      throw new ConflictError(gate.reason);
    }
    gateReportId = gate.report.id;
  }

  let deployment: DeploymentRecord;
  try {
    deployment = await deps.integrations.deploy.createDeployment({ target, ref, reason: why });
  } catch (err) {
    await deps.ledger.append({ ts, actor: OPS_ACTOR, action: "ops.deploy.failed", category: "ops", mode, detail: { target, ref, reason: auditReason, gateReportId, error: errorMessage(err) } });
    throw err;
  }

  await deps.ledger.append({
    ts,
    actor: OPS_ACTOR,
    action: "ops.deploy.triggered",
    category: "ops",
    mode: deployment.mode,
    detail: { deploymentId: deployment.id, target, state: deployment.state, ref: deployment.ref ?? ref, url: deployment.url, reason: auditReason, gateReportId },
  });
  return deployment;
}

function isInFlight(d: DeploymentRecord): boolean {
  return d.state === "QUEUED" || d.state === "BUILDING";
}

/** Newest first; in-flight deployments are polled once (that is what advances the mock lifecycle). */
export async function listDeployments(deps: OpsDeps, limit = DEFAULT_LIST_LIMIT): Promise<DeploymentRecord[]> {
  const deploy = deps.integrations.deploy;
  const listed = await deploy.listDeployments(limit);
  const toPoll = new Set(listed.filter(isInFlight).slice(0, MAX_POLLS_PER_LIST).map((d) => d.id));
  const refreshed = await Promise.all(listed.map((d) => (toPoll.has(d.id) ? deploy.getDeployment(d.id).catch(() => d) : Promise.resolve(d))));
  return refreshed.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export { authorizeCronRequest, bearerToken, constantTimeEqual } from "./cron-auth";
export type { CronAuthFailure, CronAuthInput, CronAuthResult } from "./cron-auth";
export { DeployRequestSchema, parseDeployRequest, MAX_DEPLOY_REASON } from "./deploy-request";
export type { DeployRequestBody } from "./deploy-request";
export { CHECK_NAMES, summarizeChecks } from "./checks";
export type { OpsCheck, OpsEnv } from "./checks";
