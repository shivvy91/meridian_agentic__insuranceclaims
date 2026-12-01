import type { Metadata } from "next";
import { latestOpsReport } from "@/agents/ops";
import { ActionButton } from "@/components/ActionButton";
import { AdminTokenForm } from "@/components/forms/AdminTokenForm";
import { SlaSweepForm } from "@/components/forms/SlaSweepForm";
import { Badge, Card, DefinitionList, EmptyState, ModeBadge, Mono, PageHeader, type BadgeTone } from "@/components/ui";
import { loadConfig } from "@/core/config";
import { getDatabase } from "@/core/db";
import { getMeridian } from "@/core/runtime";
import type { DeploymentRecord, IntegrationStatus, OpsReport } from "@/core/types";
import { agentsUsingIntegration } from "@/lib/claims-view";
import { formatDateTime, formatRelative } from "@/lib/format";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Integrations & Ops" };

/** What switching each adapter to live actually changes (and the safety rails that stay on). */
const GOES_LIVE: Record<IntegrationStatus["id"], string> = {
  anthropic:
    "The Submission, Verification, Communications, and Assayer agents reason with Claude through structured outputs. Payout and coverage math stays in code; the deterministic simulation remains the fallback on refusals or API errors.",
  stripe:
    "Approved payouts are disbursed as Stripe Global Payouts v2 Outbound Payments from your financial account to the configured default recipient, with idempotency keys; signed webhooks update payout status.",
  salesforce:
    "Claim files sync to Financial Services Cloud — Account, InsurancePolicy, Claim, ClaimParticipant, ClaimItem, ClaimCoverage, ClaimPaymentSummary — with describe-driven field mapping and external-id upserts.",
  email:
    "Claimant letters are delivered through Resend instead of the local outbox. Set MERIDIAN_EMAIL_REDIRECT_TO to route every message to a demo inbox.",
  vercel: "The Ops agent creates and monitors real Vercel deployments for the configured project and git repository.",
};

const DEPLOY_TONE: Record<DeploymentRecord["state"], BadgeTone> = { QUEUED: "info", BUILDING: "info", READY: "success", ERROR: "danger", CANCELED: "neutral" };
const CHECK_TONE: Record<OpsReport["checks"][number]["status"], BadgeTone> = { pass: "success", warn: "warning", fail: "danger" };

function IntegrationCard({ status, usedBy }: { status: IntegrationStatus; usedBy: string[] }) {
  return (
    <Card
      className="integration-card"
      title={status.label}
      subtitle={usedBy.length > 0 ? `Used by ${usedBy.join(", ")}` : undefined}
      actions={
        <>
          <ModeBadge mode={status.mode} />
          <Badge tone={status.configured ? "success" : "neutral"}>{status.configured ? "Configured" : "Not configured"}</Badge>
        </>
      }
    >
      <p className="small">{status.detail}</p>
      <div>
        <h3 className="section-title">{status.mode === "live" || status.mode === "llm" ? "Live behavior" : "What goes live"}</h3>
        <p className="small muted">{GOES_LIVE[status.id]}</p>
      </div>
      <div>
        <h3 className="section-title">{status.missingEnv.length > 0 ? "Set to go live" : "Environment"}</h3>
        {status.missingEnv.length > 0 ? (
          <ul className="env-list" aria-label={`Missing environment variables for ${status.label}`}>
            {status.missingEnv.map((name) => (
              <li key={name}>
                <code>{name}</code>
              </li>
            ))}
          </ul>
        ) : (
          <p className="small status-ok">All required variables are set (values are never displayed).</p>
        )}
      </div>
    </Card>
  );
}

function OpsReportView({ report, now }: { report: OpsReport; now: Date }) {
  const counts = { pass: 0, warn: 0, fail: 0 };
  for (const c of report.checks) counts[c.status] += 1;
  return (
    <div className="stack-sm">
      <div className="row">
        <Badge tone={counts.fail > 0 ? "danger" : counts.warn > 0 ? "warning" : "success"}>
          {counts.fail > 0 ? `${counts.fail} failing` : counts.warn > 0 ? `${counts.warn} warning${counts.warn === 1 ? "" : "s"}` : "All checks pass"}
        </Badge>
        <ModeBadge mode={report.mode} />
        <span className="small muted">
          <time dateTime={report.at} title={formatDateTime(report.at)}>
            {formatRelative(report.at, now)}
          </time>{" "}
          · <Mono>{report.id}</Mono>
        </span>
      </div>
      <p className="small">{report.summary}</p>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Check</th>
              <th scope="col">Status</th>
              <th scope="col">Detail</th>
            </tr>
          </thead>
          <tbody>
            {report.checks.map((c) => (
              <tr key={c.name}>
                <td className="nowrap">{c.name}</td>
                <td>
                  <Badge tone={CHECK_TONE[c.status]}>{c.status.toUpperCase()}</Badge>
                </td>
                <td className="small">{c.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function DeploymentsTable({ deployments, now }: { deployments: DeploymentRecord[]; now: Date }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Deployment</th>
            <th scope="col">Target</th>
            <th scope="col">State</th>
            <th scope="col">URL</th>
            <th scope="col">Created</th>
            <th scope="col">Mode</th>
          </tr>
        </thead>
        <tbody>
          {deployments.map((d) => (
            <tr key={d.id}>
              <td>
                <Mono>{d.id}</Mono>
                {d.ref && <div className="small muted">ref {d.ref}</div>}
              </td>
              <td>
                <Badge tone={d.target === "production" ? "accent" : "neutral"}>{d.target}</Badge>
              </td>
              <td>
                <Badge tone={DEPLOY_TONE[d.state]}>{d.state}</Badge>
              </td>
              <td className="small">
                {d.mode === "live" ? (
                  <a href={d.url.startsWith("http") ? d.url : `https://${d.url}`} target="_blank" rel="noopener noreferrer">
                    {d.url}
                  </a>
                ) : (
                  <span className="mono" title="Simulated deployment — no real URL">
                    {d.url}
                  </span>
                )}
              </td>
              <td className="nowrap small">
                <time dateTime={d.createdAt} title={formatDateTime(d.createdAt)}>
                  {formatRelative(d.createdAt, now)}
                </time>
              </td>
              <td>
                <ModeBadge mode={d.mode} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default async function IntegrationsPage() {
  const meridian = getMeridian();
  const config = loadConfig();
  const now = new Date();
  const [statuses, deployments, report] = await Promise.all([
    meridian.integrationStatus(),
    meridian.listDeployments(),
    // Read-only view of the stored report (same db instance getMeridian() serves); running a check is a POST.
    latestOpsReport(getDatabase(config.dataDir)),
  ]);
  const agents = meridian.agents();
  const anthropic = statuses.find((s) => s.id === "anthropic");
  const adminRequired = config.security.adminToken !== undefined;
  const liveCount = statuses.filter((s) => s.mode === "live" || s.mode === "llm").length;
  // The mock Vercel adapter lists only deployments requested from this console, never the site's real ones.
  const deployMock = statuses.find((s) => s.id === "vercel")?.mode !== "live";

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Platform"
        title="Integrations & Ops"
        subtitle="Every external system ships a sandbox mock and a live adapter. A live adapter is used only when its credentials are present and it is opted in via MERIDIAN_LIVE_INTEGRATIONS."
        actions={<Badge tone={liveCount > 0 ? "success" : "neutral"}>{liveCount === 0 ? "Fully offline" : `${liveCount} of ${statuses.length} live`}</Badge>}
      />

      {adminRequired && (
        <div className="callout callout-info">
          <p className="callout-title">Admin token required for actions</p>
          <p className="small">MERIDIAN_ADMIN_TOKEN is set, so mutating actions (demo seed/reset, reviews, sweeps, deployments) need an admin session in this browser.</p>
          <AdminTokenForm />
        </div>
      )}

      <Card title="Language model" subtitle="Claude powers the AI agents when an API key is configured">
        <DefinitionList
          items={[
            { label: "Mode", value: <ModeBadge mode={anthropic?.mode ?? config.llm.mode} /> },
            {
              label: "Model",
              value: config.llm.model ? <Mono>{config.llm.model}</Mono> : config.llm.mode === "llm" ? "Auto-selected (newest Opus-family model from the Models API)" : "— (simulated)",
            },
            { label: "Status", value: anthropic?.detail ?? "—" },
            { label: "Server-side refusal fallback", value: config.llm.serverFallback ? "On" : "Off" },
          ]}
        />
      </Card>

      <section className="stack-sm" aria-labelledby="integrations-title">
        <h2 className="section-title" id="integrations-title">
          External systems
        </h2>
        <div className="grid-2">
          {statuses
            .filter((s) => s.id !== "anthropic")
            .map((s) => (
              <IntegrationCard key={s.id} status={s} usedBy={agentsUsingIntegration(s.id, agents).map((a) => a.name)} />
            ))}
        </div>
      </section>

      <div className="grid-2">
        <Card
          title="Platform health"
          subtitle="Ops agent checks: ledger integrity, data dir, integration modes, SLA backlog, stuck claims, Vercel env"
          actions={<ActionButton endpoint="/api/ops/check" label="Run ops check" pendingLabel="Checking…" size="sm" />}
        >
          {report ? (
            <OpsReportView report={report} now={now} />
          ) : (
            <EmptyState title="No ops check on record">
              None has run on this server instance yet. Running one is an admin action (Run ops check); a recent check with no failures is required before a
              production deploy.
            </EmptyState>
          )}
        </Card>

        <Card title="SLA sweep" subtitle="NAIC MDL-902 timeliness automation — Vercel Cron runs it daily at 13:00 UTC via /api/cron/sla-sweep">
          <div className="stack">
            <SlaSweepForm />
            <p className="small muted">
              Cron secret: {config.security.cronSecret ? <span className="status-ok">configured</span> : <span className="status-warn">not set (cron route open outside production only)</span>}
            </p>
          </div>
        </Card>
      </div>

      <Card
        title="Deployments"
        subtitle={`${deployMock ? "Simulated by the mock Vercel adapter · " : ""}Vercel project ${config.vercel.projectName ?? "(unnamed)"} · ref ${config.vercel.gitRef}`}
        className="card-flush"
        actions={
          <ActionButton
            endpoint="/api/ops/deploy"
            body={{ target: "preview", reason: "Preview deployment requested from the Integrations & Ops console" }}
            label="Deploy preview"
            pendingLabel="Deploying…"
            size="sm"
          />
        }
      >
        {deployments.length > 0 ? (
          <DeploymentsTable deployments={deployments} now={now} />
        ) : (
          <div className="card-body">
            {deployMock ? (
              <EmptyState title="No simulated deployments on this instance">
                The mock Vercel adapter lists only the deployments requested from this console (Deploy preview is an admin action), and none has been. Real
                deployments of this site are not shown here. Production deploys are gated on a recent ops check with no failures.
              </EmptyState>
            ) : (
              <EmptyState title="No deployments yet">Trigger a preview deployment. Production deploys are gated on a recent ops check with no failures.</EmptyState>
            )}
          </div>
        )}
      </Card>
    </div>
  );
}
