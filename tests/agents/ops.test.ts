import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CHECK_NAMES,
  MAX_STORED_REPORTS,
  OPS_ACTOR,
  latestOpsReport,
  listDeployments,
  listOpsReports,
  parseDeployRequest,
  productionGate,
  runOpsCheck,
  triggerDeployment,
  type OpsDeps,
  type OpsEnv,
} from "@/agents/ops";
import { loadConfig, type AppConfig } from "@/core/config";
import { getDatabase } from "@/core/db";
import { ConflictError, ValidationError } from "@/core/errors";
import type { DeployClient, Integrations } from "@/core/integrations";
import { createLedger } from "@/core/ledger";
import { extendDecisionClock, initComplianceState, markProofOfLoss, rearmStatusClock, refreshClockStatuses, satisfyClock } from "@/core/regulatory";
import type { AuditEvent, ClaimRecord, ExecutionMode, OpsReport } from "@/core/types";
import { createMockDeployClient } from "@/integrations/vercel";
import { adminTokenRequiredReason } from "@/app/api/_lib/http";

const T0 = new Date("2026-11-20T15:00:00.000Z");
const DAY = 86_400_000;
const MIN = 60_000;
const ago = (ms: number) => new Date(T0.getTime() - ms).toISOString();

const unused = (what: string) => () => Promise.reject(new Error(`${what} is not used in ops tests`));

function stubIntegrations(deploy: DeployClient, modes: { payments?: ExecutionMode; crm?: ExecutionMode; email?: ExecutionMode } = {}): Integrations {
  return {
    payments: { mode: modes.payments ?? "mock", provider: "stripe_global_payouts", ensureRecipient: unused("ensureRecipient"), createPayout: unused("createPayout"), getPayout: unused("getPayout") },
    crm: {
      mode: modes.crm ?? "mock",
      describeFields: async () => new Set<string>(),
      create: unused("crm.create"),
      update: unused("crm.update"),
      upsertByExternalId: unused("crm.upsert"),
      findOne: async () => undefined,
      list: async () => [],
    },
    email: { mode: modes.email ?? "mock", send: unused("email.send") },
    deploy,
  };
}

interface DepsOptions {
  env?: OpsEnv;
  claims?: ClaimRecord[] | (() => Promise<ClaimRecord[]>);
  configure?: (c: AppConfig) => void;
  modes?: { payments?: ExecutionMode; crm?: ExecutionMode; email?: ExecutionMode };
  deploy?: (config: AppConfig, deps: Pick<OpsDeps, "db">) => DeployClient;
}

function makeDeps(opts: DepsOptions = {}): OpsDeps & { clock: { now: Date } } {
  const dataDir = mkdtempSync(join(tmpdir(), "meridian-ops-test-"));
  const db = getDatabase(dataDir);
  const config = loadConfig();
  config.dataDir = dataDir;
  opts.configure?.(config);
  const clock = { now: T0 };
  const deploy = opts.deploy ? opts.deploy(config, { db }) : createMockDeployClient(config, db, { now: () => clock.now });
  const claims = opts.claims;
  return {
    config,
    db,
    ledger: createLedger(db),
    integrations: stubIntegrations(deploy, opts.modes),
    listClaims: typeof claims === "function" ? claims : async () => claims ?? [],
    now: () => new Date(clock.now.getTime()),
    env: opts.env ?? {},
    clock,
  };
}

function claim(id: string, patch: Partial<ClaimRecord> = {}): ClaimRecord {
  const at = ago(DAY);
  return {
    id,
    createdAt: at,
    updatedAt: at,
    status: "awaiting_human",
    submission: { channel: "web", receivedAt: at, narrative: "test" },
    grades: [],
    crm: { participantIds: [], claimItemIds: [], claimCoverageIds: [], warnings: [] },
    communications: [],
    compliance: initComplianceState({ notificationAt: at, jurisdiction: "TX" }),
    run: { charterVersion: "1.0.0", steps: [], trace: [] },
    ...patch,
  };
}

const byName = (report: OpsReport, name: string) => {
  const check = report.checks.find((c) => c.name === name);
  if (!check) throw new Error(`missing check ${name}`);
  return check;
};

async function opsEvents(deps: OpsDeps, action: string): Promise<AuditEvent[]> {
  return (await deps.ledger.list({ category: "ops" })).filter((e) => e.action === action);
}

describe("runOpsCheck", () => {
  it("passes every check for a clean offline setup, stores the report, and audits ops.check as ops-agent", async () => {
    const deps = makeDeps();
    const report = await runOpsCheck(deps);

    expect(report.checks.map((c) => c.name)).toEqual(Object.values(CHECK_NAMES));
    expect(report.checks.filter((c) => c.status !== "pass")).toEqual([]);
    expect(report.summary).toBe(`All ${report.checks.length} checks passed.`);
    expect(report).toMatchObject({ id: "ops_000001", at: T0.toISOString(), mode: "mock" });
    expect(report.deployment).toBeUndefined();
    expect(byName(report, CHECK_NAMES.stripe).detail).toMatch(/^Mock:/);
    expect(byName(report, CHECK_NAMES.llm).detail).toMatch(/^Simulated/);

    expect(await latestOpsReport(deps.db)).toEqual(report);
    const [event] = await opsEvents(deps, "ops.check");
    expect(event).toMatchObject({ actor: OPS_ACTOR, category: "ops", mode: "mock", ts: T0.toISOString() });
    expect(event.actor).toEqual({ type: "agent", id: "ops-agent" });
    expect(event.detail).toMatchObject({ reportId: report.id, pass: report.checks.length, warn: 0, fail: 0, failing: [], warnings: [], ledgerOk: true });
  });

  it("fails the ledger check when a stored audit event was tampered with", async () => {
    const deps = makeDeps();
    await deps.ledger.append({ actor: { type: "system", id: "test" }, action: "test.one", category: "workflow", detail: { n: 1 } });
    await deps.ledger.append({ actor: { type: "system", id: "test" }, action: "test.two", category: "workflow", detail: { n: 2 } });
    const audit = deps.db.collection<AuditEvent>("audit");
    const [first] = (await audit.list()).sort((a, b) => a.seq - b.seq);
    await audit.upsert({ ...first, detail: { n: 999 } });

    const report = await runOpsCheck(deps);
    const ledger = byName(report, CHECK_NAMES.ledger);
    expect(ledger.status).toBe("fail");
    expect(ledger.detail).toContain("broken at seq 1 of 2");
    expect(ledger.detail).toContain("tampered");
    expect(report.summary).toMatch(/^1 failing.*Failing: Audit ledger integrity\. Production deploys are blocked/);
  });

  it("fails when the data dir is not writable and warns that /tmp on Vercel is ephemeral", async () => {
    const blocker = join(mkdtempSync(join(tmpdir(), "meridian-ops-file-")), "not-a-dir");
    writeFileSync(blocker, "x");
    const unwritable = makeDeps({ configure: (c) => (c.dataDir = join(blocker, "data")) });
    const check = byName(await runOpsCheck(unwritable), CHECK_NAMES.dataDir);
    expect(check.status).toBe("fail");
    expect(check.detail).toMatch(/Cannot write to .*not-a-dir\/data \((ENOTDIR|ENOENT)\)/);

    const onVercel = makeDeps({ env: { VERCEL: "1", VERCEL_ENV: "preview", CRON_SECRET: "s" }, configure: (c) => (c.security.cronSecret = "s") });
    const ephemeral = byName(await runOpsCheck(onVercel), CHECK_NAMES.dataDir);
    expect(ephemeral.status).toBe("warn");
    expect(ephemeral.detail).toContain("per-instance ephemeral storage on Vercel");
  });

  it("reports the MDL-902 SLA backlog as of now: overdue clocks on open claims, ignoring closed claims and time-travel artifacts", async () => {
    const overdue = claim("CLM-2026-000001", { compliance: initComplianceState({ notificationAt: ago(20 * DAY), jurisdiction: "TX" }) });
    const closed = claim("CLM-2026-000002", { status: "closed", compliance: initComplianceState({ notificationAt: ago(60 * DAY), jurisdiction: "TX" }) });
    // A future-dated sweep stamped "breached" on a clock that is not actually due yet.
    const travelled = claim("CLM-2026-000003");
    for (const c of travelled.compliance.clocks) c.status = "breached";

    const report = await runOpsCheck(makeDeps({ claims: [overdue, closed, travelled] }));
    const sla = byName(report, CHECK_NAMES.sla);
    expect(sla.status).toBe("warn");
    expect(sla.detail).toMatch(/^1 clock past due on 1 open claim: CLM-2026-000001 ack_15d \(NAIC MDL-902 §6A\) due \d{4}-\d{2}-\d{2}, 5 days overdue/);
    expect(sla.detail).not.toContain("CLM-2026-000002");
    expect(sla.detail).not.toContain("CLM-2026-000003");
    expect(report.summary).toMatch(/^No failures/);
  });

  it("does not count a §7A decision clock extended by a timely §7B more-time notice as past due (as the engine does not)", async () => {
    // Notified 30 days ago, acknowledged, proofs of loss 28 days ago: the decision clock was due 7 days ago.
    const decisionPastDue = (id: string, extend: boolean) => {
      const compliance = initComplianceState({ notificationAt: ago(30 * DAY), jurisdiction: "TX" });
      satisfyClock(compliance.clocks, "ack_15d", ago(29 * DAY));
      markProofOfLoss(compliance, ago(28 * DAY));
      if (extend) expect(extendDecisionClock(compliance.clocks, ago(26 * DAY))).toBeDefined();
      return claim(id, { compliance });
    };
    const extended = decisionPastDue("CLM-2026-000030", true);
    const unextended = decisionPastDue("CLM-2026-000031", false);
    expect(refreshClockStatuses(structuredClone(extended.compliance.clocks), T0)).toEqual([]);
    expect(refreshClockStatuses(structuredClone(unextended.compliance.clocks), T0)).toEqual(["decision_21d"]);

    const alone = byName(await runOpsCheck(makeDeps({ claims: [extended] })), CHECK_NAMES.sla);
    expect(alone).toMatchObject({ status: "pass", detail: "No MDL-902 clocks past due across 1 open claim." });

    const both = byName(await runOpsCheck(makeDeps({ claims: [extended, unextended] })), CHECK_NAMES.sla);
    expect(both.status).toBe("warn");
    expect(both.detail).toMatch(/^1 clock past due on 1 open claim: CLM-2026-000031 decision_21d \(NAIC MDL-902 §7A\) due \d{4}-\d{2}-\d{2}, 7 days overdue/);
    expect(both.detail).not.toContain("CLM-2026-000030");
  });

  it("counts the extended decision clock as past due again once a missed §7B status letter voided the extension", async () => {
    // Notified 50 days ago; proofs of loss 28 days ago (decision due 7 days ago), extended 26 days ago; the cycle-1 status
    // letter fell due 5 days ago.
    const extendedThenLetter = (id: string, letterDaysAgo?: number) => {
      const compliance = initComplianceState({ notificationAt: ago(50 * DAY), jurisdiction: "TX" });
      satisfyClock(compliance.clocks, "ack_15d", ago(49 * DAY));
      markProofOfLoss(compliance, ago(28 * DAY));
      expect(extendDecisionClock(compliance.clocks, ago(26 * DAY))).toBeDefined();
      if (letterDaysAgo !== undefined) expect(rearmStatusClock(compliance, ago(letterDaysAgo * DAY))).toBeDefined();
      return claim(id, { compliance });
    };
    const lapsed = extendedThenLetter("CLM-2026-000040");
    const sla = byName(await runOpsCheck(makeDeps({ claims: [lapsed] })), CHECK_NAMES.sla);
    expect(sla.status).toBe("warn");
    expect(sla.detail).toMatch(/^2 clocks past due on 1 open claim: /);
    expect(sla.detail).toMatch(/CLM-2026-000040 decision_21d \(NAIC MDL-902 §7A\) due \d{4}-\d{2}-\d{2}, 7 days overdue, its §7B extension lapsed/);
    expect(sla.detail).toMatch(/CLM-2026-000040 status_45d \(NAIC MDL-902 §7B\) due \d{4}-\d{2}-\d{2}, 5 days overdue/);

    // The letter went out on time (6 days ago): the extension holds and nothing is past due.
    const kept = extendedThenLetter("CLM-2026-000041", 6);
    expect(byName(await runOpsCheck(makeDeps({ claims: [kept] })), CHECK_NAMES.sla)).toMatchObject({ status: "pass" });
  });

  it("passes the SLA check when nothing is overdue and mentions clocks due soon", async () => {
    const dueSoon = claim("CLM-2026-000010", { compliance: initComplianceState({ notificationAt: ago(13 * DAY), jurisdiction: "TX" }) });
    const sla = byName(await runOpsCheck(makeDeps({ claims: [dueSoon] })), CHECK_NAMES.sla);
    expect(sla).toMatchObject({ status: "pass" });
    expect(sla.detail).toBe("No MDL-902 clocks past due across 1 open claim; 1 clock due within 3 days.");
  });

  it("flags failed claims and claims stalled in_progress, but not a run that is merely in flight", async () => {
    const failed = claim("CLM-2026-000020", {
      status: "failed",
      run: { charterVersion: "1.0.0", trace: [], steps: [{ id: "payment", agent: "payment-agent", status: "failed", attempts: 1, error: "Payout failed: recipient account closed" }] },
    });
    const stalled = claim("CLM-2026-000021", {
      status: "in_progress",
      updatedAt: ago(30 * MIN),
      run: { charterVersion: "1.0.0", trace: [], steps: [{ id: "verify", agent: "verification-agent", status: "running", attempts: 1 }] },
    });
    const running = claim("CLM-2026-000022", { status: "in_progress", updatedAt: ago(2 * MIN) });

    const stuck = byName(await runOpsCheck(makeDeps({ claims: [failed, stalled, running] })), CHECK_NAMES.stuck);
    expect(stuck.status).toBe("warn");
    expect(stuck.detail).toContain("2 claims need attention");
    expect(stuck.detail).toContain("CLM-2026-000020 failed at payment: Payout failed: recipient account closed");
    expect(stuck.detail).toContain("CLM-2026-000021 in_progress with no update for 30 min (step verify)");
    expect(stuck.detail).not.toContain("CLM-2026-000022");
  });

  it("fails both claim checks (without throwing) when claims cannot be loaded", async () => {
    const report = await runOpsCheck(makeDeps({ claims: () => Promise.reject(new Error("claims.json is corrupt")) }));
    expect(byName(report, CHECK_NAMES.sla)).toMatchObject({ status: "fail", detail: "Could not load claims: claims.json is corrupt" });
    expect(byName(report, CHECK_NAMES.stuck).status).toBe("fail");
  });

  it("checks Vercel env sanity: production without CRON_SECRET fails, preview warns, configured passes", async () => {
    const prod = await runOpsCheck(makeDeps({ env: { VERCEL: "1", VERCEL_ENV: "production" } }));
    expect(byName(prod, CHECK_NAMES.vercelEnv)).toMatchObject({ status: "fail" });
    expect(byName(prod, CHECK_NAMES.vercelEnv).detail).toContain("/api/cron/sla-sweep rejects every request");
    // No admin token on production → mutating routes fail closed, and the check fails (blocks prod deploys).
    expect(byName(prod, CHECK_NAMES.adminToken)).toMatchObject({ status: "fail" });

    const preview = await runOpsCheck(makeDeps({ env: { VERCEL: "1", VERCEL_ENV: "preview" } }));
    expect(byName(preview, CHECK_NAMES.vercelEnv)).toMatchObject({ status: "warn" });
    expect(byName(preview, CHECK_NAMES.vercelEnv).detail).toContain("preview deployment: anyone can trigger");

    const configured = await runOpsCheck(
      makeDeps({
        env: { VERCEL: "1", VERCEL_ENV: "production" },
        configure: (c) => {
          c.security.cronSecret = "cron-secret-value";
          c.security.adminToken = "admin-token-value";
        },
      }),
    );
    expect(byName(configured, CHECK_NAMES.vercelEnv)).toMatchObject({ status: "pass" });
    expect(byName(configured, CHECK_NAMES.adminToken)).toMatchObject({ status: "pass" });
    expect(JSON.stringify(configured)).not.toMatch(/cron-secret-value|admin-token-value/);
  });

  it("says mutating routes are open only where the admin guard leaves them open, and refused wherever it requires a token", async () => {
    const mocked = (c: AppConfig) => {
      for (const id of ["stripe", "salesforce", "email", "vercel"] as const) c[id].live = false;
    };
    const liveEmail = (c: AppConfig) => {
      mocked(c);
      c.email.live = true;
    };
    const check = async (env: OpsEnv, configure: (c: AppConfig) => void) => {
      const deps = makeDeps({ env, configure });
      return { check: byName(await runOpsCheck(deps), CHECK_NAMES.adminToken), reason: adminTokenRequiredReason(deps.config, env) };
    };

    const local = await check({}, mocked);
    expect(local.reason).toBeUndefined();
    expect(local.check).toEqual({ name: CHECK_NAMES.adminToken, status: "pass", detail: "POC mode: MERIDIAN_ADMIN_TOKEN is not set, so mutating API routes are open (acceptable for local use only)." });

    const preview = await check({ VERCEL: "1", VERCEL_ENV: "preview" }, mocked);
    expect(preview.reason).toBeUndefined();
    expect(preview.check).toMatchObject({ status: "warn", detail: expect.stringContaining("anyone who can reach this deployment can reset data") });

    const showcase = await check({ VERCEL: "1", VERCEL_ENV: "production" }, mocked);
    expect(showcase.reason).toBe("production");
    expect(showcase.check).toMatchObject({ status: "fail", detail: "MERIDIAN_ADMIN_TOKEN is not set on a production deployment: mutating API routes fail closed (503) until it is configured." });

    // A local run with live integrations is not a deployment: the detail names the integrations, not a deployment.
    const localLive = await check({}, liveEmail);
    expect(localLive.reason).toBe("live_integrations");
    expect(localLive.check).toMatchObject({ status: "fail", detail: "MERIDIAN_ADMIN_TOKEN is not set and live integrations are enabled (email): mutating API routes fail closed (503) until it is configured." });

    const previewLive = await check({ VERCEL: "1", VERCEL_ENV: "preview" }, liveEmail);
    expect(previewLive.reason).toBe("live_integrations");
    expect(previewLive.check.status).toBe("fail");

    // Never "open" where the guard refuses, never "fail closed" where it allows.
    for (const { check: c, reason } of [local, preview, showcase, localLive, previewLive]) {
      expect(c.detail.includes("fail closed (503)")).toBe(reason !== undefined);
      expect(/are open|anyone who can reach/.test(c.detail)).toBe(reason === undefined);
    }
  });

  it("fails a live Stripe rail missing required settings and warns on risky live email", async () => {
    const report = await runOpsCheck(
      makeDeps({
        modes: { payments: "live", email: "live" },
        configure: (c) => {
          c.stripe = { ...c.stripe, live: true, secretKey: "sk_test_x", apiVersion: undefined, financialAccountId: "fa_1", defaultRecipientId: "acct_1", defaultPayoutMethodId: "usba_1", webhookSecret: undefined };
          c.email = { ...c.email, live: true, resendApiKey: "re_x", redirectAllTo: undefined };
        },
      }),
    );
    const stripe = byName(report, CHECK_NAMES.stripe);
    expect(stripe.status).toBe("fail");
    expect(stripe.detail).toContain("STRIPE_API_VERSION is not set, so every payout will fail");
    expect(stripe.detail).toContain("STRIPE_WEBHOOK_SECRET");
    expect(stripe.detail).not.toContain("sk_test_x");
    const email = byName(report, CHECK_NAMES.email);
    expect(email.status).toBe("warn");
    expect(email.detail).toContain("MERIDIAN_EMAIL_REDIRECT_TO is not set");
    expect(email.detail).toContain("placeholder domain meridian-mutual.example");
  });

  it("warns when an integration is opted in without credentials, or the running adapter disagrees with config", async () => {
    const report = await runOpsCheck(makeDeps({ env: { MERIDIAN_LIVE_INTEGRATIONS: "stripe, vercel" }, configure: (c) => (c.salesforce.live = true) }));
    expect(byName(report, CHECK_NAMES.stripe)).toMatchObject({ status: "warn", detail: expect.stringContaining("includes stripe but STRIPE_SECRET_KEY is not set") });
    expect(byName(report, CHECK_NAMES.vercel)).toMatchObject({ status: "warn", detail: expect.stringContaining("includes vercel but VERCEL_TOKEN is not set") });
    expect(byName(report, CHECK_NAMES.salesforce)).toMatchObject({ status: "warn", detail: expect.stringContaining("selects live but the running adapter is mock") });
    expect(byName(report, CHECK_NAMES.email).status).toBe("pass");
  });

  it("reports the LLM mode, warning when llm mode is forced without an API key", async () => {
    const forced = await runOpsCheck(makeDeps({ configure: (c) => (c.llm.mode = "llm") }));
    expect(byName(forced, CHECK_NAMES.llm)).toMatchObject({ status: "warn", detail: expect.stringContaining("ANTHROPIC_API_KEY is not set") });
    const live = await runOpsCheck(makeDeps({ env: { ANTHROPIC_API_KEY: "sk-ant-x" }, configure: (c) => (c.llm.mode = "llm") }));
    expect(byName(live, CHECK_NAMES.llm)).toMatchObject({ status: "pass", detail: expect.stringContaining("auto-selected (newest Opus-family)") });
    expect(JSON.stringify(live)).not.toContain("sk-ant-x");
  });

  it("includes the latest deployment (polled once) and warns when deployments cannot be queried", async () => {
    const deps = makeDeps();
    const created = await deps.integrations.deploy.createDeployment({ target: "preview", reason: "demo" });
    const report = await runOpsCheck(deps);
    expect(report.deployment).toMatchObject({ id: created.id, state: "BUILDING" });
    expect(byName(report, CHECK_NAMES.deployment)).toMatchObject({ status: "pass", detail: expect.stringContaining("is BUILDING") });

    const broken = makeDeps({
      deploy: () => ({ mode: "live", createDeployment: unused("create"), getDeployment: unused("get"), listDeployments: () => Promise.reject(new Error("Vercel API GET /v6/deployments failed (401)")) }),
    });
    const brokenReport = await runOpsCheck(broken);
    expect(byName(brokenReport, CHECK_NAMES.deployment)).toMatchObject({ status: "warn", detail: "Could not query deployments: Vercel API GET /v6/deployments failed (401)" });
    expect(brokenReport.mode).toBe("live");
  });

  it(`keeps only the newest ${MAX_STORED_REPORTS} reports`, async () => {
    const deps = makeDeps();
    for (let i = 0; i < MAX_STORED_REPORTS + 2; i++) await runOpsCheck(deps);
    const stored = await listOpsReports(deps.db);
    expect(stored).toHaveLength(MAX_STORED_REPORTS);
    expect(stored[0].id).toBe(`ops_${String(MAX_STORED_REPORTS + 2).padStart(6, "0")}`);
    expect(stored.some((r) => r.id === "ops_000001")).toBe(false);
  });
});

describe("production gate", () => {
  const report = (at: Date, statuses: ("pass" | "warn" | "fail")[]): OpsReport => ({
    id: "ops_000007",
    at: at.toISOString(),
    checks: statuses.map((status, i) => ({ name: `check ${i}`, status, detail: `detail ${i}` })),
    summary: "",
    mode: "mock",
  });

  it("requires a recent ops check with no failing checks (warnings are fine)", () => {
    expect(productionGate(undefined, T0)).toMatchObject({ allowed: false, reason: expect.stringContaining("none has been run") });
    expect(productionGate(report(new Date(T0.getTime() - 61 * MIN), ["pass"]), T0)).toMatchObject({ allowed: false, reason: expect.stringContaining("61 minutes old") });
    const blocked = productionGate(report(T0, ["pass", "fail", "warn", "fail"]), T0);
    expect(blocked).toMatchObject({ allowed: false, reason: expect.stringContaining("has 2 failing checks: check 1 — detail 1 | check 3 — detail 3") });
    expect(productionGate(report(new Date(T0.getTime() - 59 * MIN), ["pass", "warn"]), T0)).toMatchObject({ allowed: true });
  });
});

describe("triggerDeployment", () => {
  it("deploys previews without a gate and audits ops.deploy.triggered", async () => {
    const deps = makeDeps();
    const deployment = await triggerDeployment(deps, "preview", "  try the new review queue  ");
    expect(deployment).toMatchObject({ target: "preview", state: "QUEUED", mode: "mock", ref: "main" });
    const [event] = await opsEvents(deps, "ops.deploy.triggered");
    expect(event.actor).toEqual(OPS_ACTOR);
    expect(event.detail).toMatchObject({ deploymentId: deployment.id, target: "preview", state: "QUEUED", reason: "try the new review queue" });
    expect(event.detail.gateReportId).toBeUndefined();
  });

  it("blocks production when no ops check has been run, auditing the blocked attempt", async () => {
    const deps = makeDeps();
    await expect(triggerDeployment(deps, "production", "release")).rejects.toBeInstanceOf(ConflictError);
    expect(await deps.integrations.deploy.listDeployments()).toEqual([]);
    const [blocked] = await opsEvents(deps, "ops.deploy.blocked");
    expect(blocked.detail).toMatchObject({ target: "production", failing: [] });
  });

  it("blocks production while the latest check has a failure, and names it", async () => {
    const deps = makeDeps({ env: { VERCEL: "1", VERCEL_ENV: "production" }, configure: (c) => (c.security.adminToken = "configured-token") });
    const report = await runOpsCheck(deps);
    const err = await triggerDeployment(deps, "production", "release").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as Error).message).toContain(`ops check ${report.id} has 1 failing check: ${CHECK_NAMES.vercelEnv}`);
    const [blocked] = await opsEvents(deps, "ops.deploy.blocked");
    expect(blocked.detail).toMatchObject({ gateReportId: report.id, failing: [CHECK_NAMES.vercelEnv] });
    expect(await deps.integrations.deploy.listDeployments()).toEqual([]);
  });

  it("deploys production after a passing check (warnings allowed) and records the gating report", async () => {
    const overdue = claim("CLM-2026-000030", { compliance: initComplianceState({ notificationAt: ago(20 * DAY), jurisdiction: "TX" }) });
    const deps = makeDeps({ claims: [overdue] });
    const report = await runOpsCheck(deps);
    expect(report.checks.some((c) => c.status === "warn")).toBe(true);

    const deployment = await triggerDeployment(deps, "production", "MDL-902 letter copy fix");
    expect(deployment).toMatchObject({ target: "production", state: "QUEUED" });
    const [event] = await opsEvents(deps, "ops.deploy.triggered");
    expect(event.detail).toMatchObject({ deploymentId: deployment.id, target: "production", gateReportId: report.id });
  });

  it("blocks production when the passing check is stale", async () => {
    const deps = makeDeps();
    await runOpsCheck(deps);
    deps.clock.now = new Date(T0.getTime() + 2 * 60 * MIN);
    await expect(triggerDeployment(deps, "production", "release")).rejects.toThrow(/120 minutes old/);
  });

  it("validates input and audits deploy failures before rethrowing", async () => {
    const deps = makeDeps();
    await expect(triggerDeployment(deps, "staging" as never, "x")).rejects.toBeInstanceOf(ValidationError);
    await expect(triggerDeployment(deps, "preview", "   ")).rejects.toBeInstanceOf(ValidationError);

    const failing = makeDeps({
      deploy: () => ({ mode: "live", createDeployment: () => Promise.reject(new Error("Vercel API POST /v13/deployments failed (403 forbidden)")), getDeployment: unused("get"), listDeployments: async () => [] }),
    });
    await expect(triggerDeployment(failing, "preview", "x")).rejects.toThrow(/403 forbidden/);
    const [event] = await opsEvents(failing, "ops.deploy.failed");
    expect(event.detail).toMatchObject({ target: "preview", error: "Vercel API POST /v13/deployments failed (403 forbidden)" });
  });
});

describe("listDeployments", () => {
  it("lists newest first and polls in-flight deployments once per call (advancing the mock lifecycle)", async () => {
    const deps = makeDeps();
    const older = await triggerDeployment(deps, "preview", "first");
    deps.clock.now = new Date(T0.getTime() + MIN);
    const newer = await triggerDeployment(deps, "preview", "second");

    const first = await listDeployments(deps);
    expect(first.map((d) => [d.id, d.state])).toEqual([
      [newer.id, "BUILDING"],
      [older.id, "BUILDING"],
    ]);
    const second = await listDeployments(deps);
    expect(second.map((d) => d.state)).toEqual(["READY", "READY"]);
    expect((await listDeployments(deps)).map((d) => d.state)).toEqual(["READY", "READY"]);
  });
});

describe("deploy request validation", () => {
  it("accepts { target, reason } with a trimmed reason and rejects bad input with field issues", () => {
    expect(parseDeployRequest({ target: "production", reason: "  ship it  " })).toEqual({ target: "production", reason: "ship it" });
    const err = (() => {
      try {
        parseDeployRequest({ target: "staging", reason: " " });
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).issues.map((i) => i.path).sort()).toEqual(["reason", "target"]);
    expect(() => parseDeployRequest({ target: "preview", reason: "x".repeat(501) })).toThrow(ValidationError);
    expect(() => parseDeployRequest(null)).toThrow(ValidationError);
  });
});
