/**
 * Ops health checks — small, mostly pure functions that each return one `{ name, status, detail }` line.
 *
 * Severity model (production deploys are gated on "no fail"):
 *   pass — operating as configured (default offline modes — mock adapters, simulated LLM — are a pass)
 *   warn — needs an operator's attention but does not make a release unsafe (regulatory backlog, stuck
 *          claims, ephemeral storage, opted-in integration that fell back to mock, …)
 *   fail — the platform is broken or a live integration is configured so that it will fail
 *          (tampered ledger, unwritable data dir, live Stripe without required settings, production cron
 *          endpoint locked because CRON_SECRET is missing)
 * Details are specific (counts, ids, missing variable names) and never contain secret values.
 */
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "@/core/config";
import type { Integrations } from "@/core/integrations";
import { extensionLapse, runningClocks } from "@/core/regulatory";
import type { ClaimRecord, DeploymentRecord, ExecutionMode, LedgerVerification, OpsReport } from "@/core/types";
import { parseGitRepo } from "@/integrations/vercel/live";

export type OpsCheck = OpsReport["checks"][number];
export type OpsEnv = Readonly<Record<string, string | undefined>>;

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** A claim left `in_progress` this long without an update is treated as stalled (the run crashed mid-step). */
export const STALL_THRESHOLD_MINS = 15;
/** Mirrors the SLA sweep's §7B lead time: clocks due this soon are reported as "due soon". */
export const DUE_SOON_DAYS = 3;
const MAX_LISTED = 5;

export const CHECK_NAMES = {
  ledger: "Audit ledger integrity",
  dataDir: "Data directory writable",
  stripe: "Stripe Global Payouts",
  salesforce: "Salesforce FSC",
  email: "Email (Resend)",
  vercel: "Vercel deploy API",
  llm: "LLM mode",
  sla: "MDL-902 SLA backlog",
  stuck: "Stuck claims",
  vercelEnv: "Vercel environment & CRON_SECRET",
  adminToken: "Admin API token",
  deployment: "Latest deployment",
} as const;

function isSet(env: OpsEnv, name: string): boolean {
  return (env[name] ?? "").trim() !== "";
}

function optedIn(env: OpsEnv): Set<string> {
  return new Set(
    (env.MERIDIAN_LIVE_INTEGRATIONS ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

function listWithMore(items: string[]): string {
  const shown = items.slice(0, MAX_LISTED).join("; ");
  return items.length > MAX_LISTED ? `${shown}; +${items.length - MAX_LISTED} more` : shown;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function short(text: string, max = 80): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

/* ───────────────────────────── Ledger & storage ───────────────────────────── */

export function ledgerCheck(v: LedgerVerification): OpsCheck {
  if (v.ok) {
    return { name: CHECK_NAMES.ledger, status: "pass", detail: `Hash chain intact: ${plural(v.count, "event")} verified, head ${v.headHash.slice(0, 12)}…` };
  }
  return {
    name: CHECK_NAMES.ledger,
    status: "fail",
    detail: `Hash chain broken at seq ${v.brokenAtSeq ?? "?"} of ${v.count}: ${v.reason ?? "verification failed"}. The audit trail can no longer prove claim files unaltered (MDL-902 §4).`,
  };
}

export type ProbeResult = { ok: true } | { ok: false; code: string };

/** Writes and removes a uniquely named probe file. */
export function probeWritable(dir: string): ProbeResult {
  const file = join(dir, `.ops-probe-${process.pid}-${randomUUID()}`);
  try {
    writeFileSync(file, "ok", { flag: "wx" });
    rmSync(file, { force: true });
    return { ok: true };
  } catch (err) {
    const code = typeof err === "object" && err !== null && "code" in err && typeof err.code === "string" ? err.code : err instanceof Error ? err.name : "unknown";
    return { ok: false, code };
  }
}

export function dataDirCheck(dataDir: string, env: OpsEnv, probe: (dir: string) => ProbeResult = probeWritable): OpsCheck {
  const name = CHECK_NAMES.dataDir;
  if (dataDir === ":memory:") return { name, status: "warn", detail: "In-memory store: nothing persists across restarts." };
  const result = probe(dataDir);
  if (!result.ok) {
    return { name, status: "fail", detail: `Cannot write to ${dataDir} (${result.code}): claims, the audit ledger and mock systems cannot persist.` };
  }
  if (isSet(env, "VERCEL")) {
    return {
      name,
      status: "warn",
      detail: `${dataDir} is writable but is per-instance ephemeral storage on Vercel: data is lost on cold starts and not shared between instances. Swap src/core/db.ts for Postgres/KV before production use.`,
    };
  }
  return { name, status: "pass", detail: `Wrote and removed a probe file in ${dataDir}.` };
}

/* ───────────────────────────── Integrations ───────────────────────────── */

interface IntegrationSpec {
  key: "stripe" | "salesforce" | "email" | "vercel";
  name: string;
  /** Credential env vars that, with the opt-in, switch the adapter live. */
  credentials: string[];
  configLive: boolean;
  adapterMode: ExecutionMode;
  mockDetail: string;
  liveDetail: string;
  liveIssues: { fail: string[]; warn: string[] };
}

function integrationSpecs(config: AppConfig, integrations: Integrations): IntegrationSpec[] {
  const s = config.stripe;
  const stripeMissing = [
    ["STRIPE_API_VERSION", s.apiVersion],
    ["STRIPE_FINANCIAL_ACCOUNT_ID", s.financialAccountId],
    ["STRIPE_DEFAULT_RECIPIENT_ID", s.defaultRecipientId],
    ["STRIPE_DEFAULT_PAYOUT_METHOD_ID", s.defaultPayoutMethodId],
  ]
    .filter(([, v]) => !v)
    .map(([k]) => k as string);

  const sfUrl = config.salesforce.instanceUrl ?? "";
  const fromDomain = /@([^>\s]+)>?\s*$/.exec(config.email.from)?.[1] ?? "";
  const repo = parseGitRepo(config.vercel.gitRepo);

  return [
    {
      key: "stripe",
      name: CHECK_NAMES.stripe,
      credentials: ["STRIPE_SECRET_KEY"],
      configLive: s.live,
      adapterMode: integrations.payments.mode,
      mockDetail: "Mock: in-process Global Payouts v2 sandbox — no money moves.",
      liveDetail: `Live: v2 Outbound Payments (API version ${s.apiVersion ?? "unset"}), webhook signing ${s.webhookSecret ? "configured" : "not configured"}.`,
      liveIssues: {
        fail: stripeMissing.length > 0 ? [`live payouts are enabled but ${stripeMissing.join(", ")} ${stripeMissing.length === 1 ? "is" : "are"} not set, so every payout will fail`] : [],
        warn: s.webhookSecret
          ? []
          : ["STRIPE_WEBHOOK_SECRET is not set: the webhook route rejects events in live mode, so payout status changes after the first poll are never applied"],
      },
    },
    {
      key: "salesforce",
      name: CHECK_NAMES.salesforce,
      credentials: ["SALESFORCE_INSTANCE_URL", "SALESFORCE_CLIENT_ID", "SALESFORCE_CLIENT_SECRET"],
      configLive: config.salesforce.live,
      adapterMode: integrations.crm.mode,
      mockDetail: "Mock: in-process FSC org (Account, InsurancePolicy, Claim and related records).",
      liveDetail: `Live: FSC REST API ${config.salesforce.apiVersion} via client-credentials OAuth; upserts on ${config.salesforce.externalIdField}.`,
      liveIssues: {
        fail: /^https:\/\//i.test(sfUrl) ? [] : ["SALESFORCE_INSTANCE_URL must be an https:// My Domain URL"],
        warn: [],
      },
    },
    {
      key: "email",
      name: CHECK_NAMES.email,
      credentials: ["RESEND_API_KEY"],
      configLive: config.email.live,
      adapterMode: integrations.email.mode,
      mockDetail: "Mock: letters are stored in the local outbox, not sent.",
      liveDetail: `Live: Resend; ${config.email.redirectAllTo ? "every email is redirected to the configured demo inbox" : "emails go to claimant addresses"}.`,
      liveIssues: {
        fail: [],
        warn: [
          ...(config.email.redirectAllTo ? [] : ["MERIDIAN_EMAIL_REDIRECT_TO is not set, so live letters go to real claimant addresses"]),
          ...(/\.example$/i.test(fromDomain) ? [`MERIDIAN_FROM_EMAIL uses the placeholder domain ${fromDomain}; Resend only sends from verified domains`] : []),
        ],
      },
    },
    {
      key: "vercel",
      name: CHECK_NAMES.vercel,
      credentials: ["VERCEL_TOKEN"],
      configLive: config.vercel.live,
      adapterMode: integrations.deploy.mode,
      mockDetail: "Mock: simulated deployments (QUEUED → BUILDING → READY).",
      liveDetail: `Live: Vercel REST API for project ${config.vercel.projectId ?? config.vercel.projectName ?? "(unnamed)"}${repo ? ` from ${repo.org}/${repo.repo}@${config.vercel.gitRef}` : ""}${config.vercel.teamId ? " (team scoped)" : ""}.`,
      liveIssues: {
        fail: [],
        warn: repo ? [] : ['VERCEL_GIT_REPO is not set as "owner/repo", so deploy triggers will fail'],
      },
    },
  ];
}

function integrationCheck(spec: IntegrationSpec, env: OpsEnv): OpsCheck {
  const expected: ExecutionMode = spec.configLive ? "live" : "mock";
  if (spec.adapterMode !== expected) {
    return {
      name: spec.name,
      status: "warn",
      detail: `Configuration selects ${expected} but the running adapter is ${spec.adapterMode}; restart or reset the service to apply the configuration.`,
    };
  }
  if (spec.adapterMode === "live") {
    const { fail, warn } = spec.liveIssues;
    if (fail.length > 0) return { name: spec.name, status: "fail", detail: `${spec.liveDetail} Problem: ${[...fail, ...warn].join("; ")}.` };
    if (warn.length > 0) return { name: spec.name, status: "warn", detail: `${spec.liveDetail} Attention: ${warn.join("; ")}.` };
    return { name: spec.name, status: "pass", detail: spec.liveDetail };
  }
  if (optedIn(env).has(spec.key)) {
    const missing = spec.credentials.filter((n) => !isSet(env, n));
    return {
      name: spec.name,
      status: "warn",
      detail: `MERIDIAN_LIVE_INTEGRATIONS includes ${spec.key} but ${missing.length > 0 ? `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set` : "the live adapter is not active"} — running the mock instead.`,
    };
  }
  return { name: spec.name, status: "pass", detail: spec.mockDetail };
}

export function integrationChecks(config: AppConfig, integrations: Integrations, env: OpsEnv): OpsCheck[] {
  return integrationSpecs(config, integrations).map((spec) => integrationCheck(spec, env));
}

export function llmCheck(config: AppConfig, env: OpsEnv): OpsCheck {
  const name = CHECK_NAMES.llm;
  const keySet = isSet(env, "ANTHROPIC_API_KEY");
  if (config.llm.mode === "llm") {
    if (!keySet) {
      return { name, status: "warn", detail: "MERIDIAN_LLM_MODE=llm but ANTHROPIC_API_KEY is not set: every Claude call will fail and fall back to the deterministic simulation." };
    }
    return {
      name,
      status: "pass",
      detail: `Claude: model ${config.llm.model ?? "auto-selected (newest Opus-family)"}; server-side refusal fallback ${config.llm.serverFallback ? "on" : "off"}; agents fall back to simulation on errors.`,
    };
  }
  return {
    name,
    status: "pass",
    detail: keySet
      ? "Simulated (forced by MERIDIAN_LLM_MODE=simulated although ANTHROPIC_API_KEY is set): AI agents run their deterministic rules engines."
      : "Simulated: AI agents run their deterministic rules engines (set ANTHROPIC_API_KEY to reason with Claude).",
  };
}

/* ───────────────────────────── Claims backlog ───────────────────────────── */

/**
 * Open MDL-902 clocks past due as of `asOf`. Evaluated against `dueAt` rather than the stored status so a
 * time-travel SLA sweep (which marks future-dated breaches) does not pollute the real-time picture. An open
 * decision clock whose §7B extension holds is not counted: the 45-day status-letter cadence governs it. Once a status
 * letter is missed the extension has lapsed and the decision clock counts from its own due date again (runningClocks).
 */
export function slaBacklogCheck(claims: ClaimRecord[], asOf: Date): OpsCheck {
  const name = CHECK_NAMES.sla;
  const now = asOf.getTime();
  const open = claims.filter((c) => c.status !== "closed");
  const running = open.flatMap((c) => runningClocks(c.compliance.clocks, asOf).map((k) => ({ claim: c, clock: k, due: Date.parse(k.dueAt) })));
  const overdue = running.filter((r) => r.due < now).sort((a, b) => a.due - b.due);
  const dueSoon = running.filter((r) => r.due >= now && r.due - now <= DUE_SOON_DAYS * DAY_MS);

  if (overdue.length === 0) {
    return {
      name,
      status: "pass",
      detail: `No MDL-902 clocks past due across ${plural(open.length, "open claim")}${dueSoon.length > 0 ? `; ${plural(dueSoon.length, "clock")} due within ${DUE_SOON_DAYS} days` : ""}.`,
    };
  }
  const claimCount = new Set(overdue.map((r) => r.claim.id)).size;
  const items = overdue.map((r) => {
    const days = Math.max(1, Math.ceil((now - r.due) / DAY_MS));
    const lapsed = extensionLapse(r.claim.compliance.clocks, r.clock, asOf).length > 0 ? ", its §7B extension lapsed" : "";
    return `${r.claim.id} ${r.clock.key} (${r.clock.regulatoryRef}) due ${r.clock.dueAt.slice(0, 10)}, ${plural(days, "day")} overdue${lapsed}`;
  });
  return {
    name,
    status: "warn",
    detail: `${plural(overdue.length, "clock")} past due on ${plural(claimCount, "open claim")}: ${listWithMore(items)}. Work the review queue and run the SLA sweep.`,
  };
}

/** Claims whose run failed (retryable via advance) or that sat in_progress past the stall threshold. */
export function stuckClaimsCheck(claims: ClaimRecord[], asOf: Date): OpsCheck {
  const name = CHECK_NAMES.stuck;
  const now = asOf.getTime();
  const items: string[] = [];
  for (const c of claims) {
    if (c.status === "failed") {
      const step = c.run.steps.find((s) => s.status === "failed");
      items.push(`${c.id} failed${step ? ` at ${step.id}` : ""}${step?.error ? `: ${short(step.error)}` : ""}`);
    } else if (c.status === "in_progress") {
      const idleMins = Math.floor((now - Date.parse(c.updatedAt)) / MINUTE_MS);
      if (idleMins >= STALL_THRESHOLD_MINS) {
        const step = c.run.steps.find((s) => s.status === "running");
        items.push(`${c.id} in_progress with no update for ${idleMins} min${step ? ` (step ${step.id})` : ""}`);
      }
    }
  }
  if (items.length === 0) return { name, status: "pass", detail: `No failed or stalled claims among ${plural(claims.length, "claim")}.` };
  return {
    name,
    status: "warn",
    detail: `${plural(items.length, "claim")} need${items.length === 1 ? "s" : ""} attention: ${listWithMore(items)}. Retry with POST /api/claims/{id}/advance once the cause is fixed.`,
  };
}

/* ───────────────────────────── Platform environment ───────────────────────────── */

export function vercelEnvCheck(config: AppConfig, env: OpsEnv): OpsCheck {
  const name = CHECK_NAMES.vercelEnv;
  const cronSecret = !!config.security.cronSecret;
  if (!isSet(env, "VERCEL")) {
    return {
      name,
      status: "pass",
      detail: `Not running on Vercel (VERCEL unset). CRON_SECRET is ${cronSecret ? "set: /api/cron/sla-sweep requires it" : "not set: /api/cron/sla-sweep is open outside production"}.`,
    };
  }
  const vercelEnv = (env.VERCEL_ENV ?? "").trim() || "unknown";
  if (cronSecret) {
    return { name, status: "pass", detail: `Vercel ${vercelEnv} deployment; CRON_SECRET is set, so /api/cron/sla-sweep only accepts Vercel Cron's bearer token.` };
  }
  if (vercelEnv === "production") {
    return {
      name,
      status: "fail",
      detail: "CRON_SECRET is not set on this production deployment: /api/cron/sla-sweep rejects every request, so the daily MDL-902 sweep (§7B status letters, breach detection) will not run.",
    };
  }
  return {
    name,
    status: "warn",
    detail: `CRON_SECRET is not set on this ${vercelEnv} deployment: anyone can trigger /api/cron/sla-sweep. Set it for every environment.`,
  };
}

/**
 * The admin guard's rule (requireAdmin / adminTokenRequiredReason in src/app/api/_lib/http.ts), restated here so the
 * detail can name the live integrations: with no token, a production deployment or any live integration refuses every
 * mutating route (503); otherwise they are open. A local run with live integrations is not a deployment, so that case
 * is worded by the integrations alone.
 */
export function adminTokenCheck(config: AppConfig, env: OpsEnv): OpsCheck {
  const name = CHECK_NAMES.adminToken;
  if (config.security.adminToken) return { name, status: "pass", detail: "MERIDIAN_ADMIN_TOKEN is set: mutating API routes require it (Bearer header or a signed admin session cookie)." };
  const production = env.VERCEL_ENV === "production" || env.MERIDIAN_DEPLOYMENT === "production";
  const live = [config.stripe.live && "stripe", config.salesforce.live && "salesforce", config.email.live && "email", config.vercel.live && "vercel"].filter(Boolean);
  if (production || live.length > 0) {
    return {
      name,
      status: "fail",
      detail: `MERIDIAN_ADMIN_TOKEN is not set ${production ? "on a production deployment" : `and live integrations are enabled (${live.join(", ")})`}: mutating API routes fail closed (503) until it is configured.`,
    };
  }
  if (isSet(env, "VERCEL")) {
    return {
      name,
      status: "warn",
      detail: "MERIDIAN_ADMIN_TOKEN is not set: anyone who can reach this deployment can reset data, record reviews, run SLA sweeps and trigger deployments.",
    };
  }
  return { name, status: "pass", detail: "POC mode: MERIDIAN_ADMIN_TOKEN is not set, so mutating API routes are open (acceptable for local use only)." };
}

/* ───────────────────────────── Deployments ───────────────────────────── */

export type DeploymentProbe = { ok: true; deployment?: DeploymentRecord; mode: ExecutionMode } | { ok: false; error: string; mode: ExecutionMode };

export function latestDeploymentCheck(probe: DeploymentProbe): OpsCheck {
  const name = CHECK_NAMES.deployment;
  const simulated = probe.mode === "mock" ? " (simulated)" : "";
  if (!probe.ok) return { name, status: "warn", detail: `Could not query deployments: ${short(probe.error, 200)}` };
  const d = probe.deployment;
  if (!d) return { name, status: "pass", detail: `No deployments recorded yet${simulated}.` };
  const what = `${d.target} deployment ${d.id}`;
  switch (d.state) {
    case "READY":
      return { name, status: "pass", detail: `${what} is READY at ${d.url}${simulated}.` };
    case "QUEUED":
    case "BUILDING":
      return { name, status: "pass", detail: `${what} is ${d.state} (started ${d.createdAt})${simulated}.` };
    default:
      return {
        name,
        status: "warn",
        detail: `${what} ended ${d.state}${simulated}${d.inspectorUrl ? ` — build logs: ${d.inspectorUrl}` : ""}. The previously promoted deployment keeps serving production.`,
      };
  }
}

/* ───────────────────────────── Summary ───────────────────────────── */

export function countChecks(checks: OpsCheck[]): { pass: number; warn: number; fail: number } {
  return {
    pass: checks.filter((c) => c.status === "pass").length,
    warn: checks.filter((c) => c.status === "warn").length,
    fail: checks.filter((c) => c.status === "fail").length,
  };
}

export function summarizeChecks(checks: OpsCheck[]): string {
  const { pass, warn, fail } = countChecks(checks);
  const names = (status: OpsCheck["status"]) =>
    checks
      .filter((c) => c.status === status)
      .map((c) => c.name)
      .join(", ");
  if (fail > 0) {
    return `${fail} failing, ${warn} warning, ${pass} passing of ${checks.length} checks. Failing: ${names("fail")}. Production deploys are blocked until these pass.`;
  }
  if (warn > 0) return `No failures: ${pass} of ${checks.length} checks pass; ${plural(warn, "warning")} (${names("warn")}).`;
  return `All ${checks.length} checks passed.`;
}
