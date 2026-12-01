import Link from "next/link";
import { ActionButton } from "@/components/ActionButton";
import { ActivityFeed } from "@/components/dashboard/ActivityFeed";
import { AgentRoster } from "@/components/dashboard/AgentRoster";
import { CharterFlowStrip } from "@/components/dashboard/CharterFlowStrip";
import { StatusBreakdown } from "@/components/dashboard/StatusBreakdown";
import { Card, EmptyState, KpiTile, PageHeader } from "@/components/ui";
import { getMeridian } from "@/core/runtime";
import type { AuditEvent, DashboardMetrics } from "@/core/types";
import { displayClock, nowForClaim, nowForEvent } from "@/lib/display-clock";
import { claimantName, nextDeadline, queueTitle } from "@/lib/claims-view";
import { formatCents, formatCountdown, formatPercent, shortHash } from "@/lib/format";

export const dynamic = "force-dynamic";

const FEED_SIZE = 12;

function gradeLetter(score: number): string {
  return score >= 90 ? "A" : score >= 80 ? "B" : score >= 70 ? "C" : score >= 60 ? "D" : "F";
}

function Kpis({ metrics, ledger }: { metrics: DashboardMetrics; ledger: { count: number; headHash: string; brokenAtSeq?: number } }) {
  const open = metrics.totalClaims - metrics.byStatus.closed;
  const withReviewer = metrics.byStatus.awaiting_human;
  const withClaimant = metrics.byStatus.info_requested;
  // Short enough for one line in the tile; a zero part is left out ("23 open · 4 to decide · 19 need info").
  const claimsHint = [`${open} open`, withReviewer > 0 && `${withReviewer} to decide`, withClaimant > 0 && `${withClaimant} ${withClaimant === 1 ? "needs" : "need"} info`]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="kpi-grid" role="list" aria-label="Key metrics">
      <div role="listitem">
        <KpiTile label="Claims" value={metrics.totalClaims} hint={claimsHint} tone="accent" />
      </div>
      <div role="listitem">
        <KpiTile
          label="Straight-through"
          value={metrics.decidedClaims === 0 ? "—" : formatPercent(metrics.straightThroughRate)}
          hint={`${metrics.straightThroughClaims} of ${metrics.decidedClaims} decided claims`}
          tone="info"
        />
      </div>
      <div role="listitem">
        <KpiTile
          label="Avg grade"
          value={metrics.avgGradeScore === null ? "—" : `${gradeLetter(metrics.avgGradeScore)} · ${Math.round(metrics.avgGradeScore)}`}
          hint="Assayer, latest grade per claim"
          tone={metrics.avgGradeScore === null ? undefined : metrics.avgGradeScore >= 80 ? "success" : "warning"}
        />
      </div>
      <div role="listitem">
        <KpiTile label="Human–agent agreement" value={formatPercent(metrics.humanAgreementRate)} hint="Calibration Log" tone="accent" />
      </div>
      <div role="listitem">
        <KpiTile
          label="SLA met rate"
          value={formatPercent(metrics.slaMetRate)}
          hint={`${metrics.openSlaClocks} MDL-902 clock${metrics.openSlaClocks === 1 ? "" : "s"} running`}
          tone={metrics.slaMetRate === null ? undefined : metrics.slaMetRate >= 0.95 ? "success" : "warning"}
        />
      </div>
      <div role="listitem">
        <KpiTile label="Total paid" value={formatCents(metrics.totalPaidCents)} hint="posted payouts" tone="success" />
      </div>
      <div role="listitem">
        <KpiTile
          label="Ledger integrity"
          value={metrics.ledgerOk ? "Verified" : "Broken"}
          hint={metrics.ledgerOk ? `${ledger.count.toLocaleString("en-US")} events · head ${shortHash(ledger.headHash, 8)}` : `chain breaks at seq ${ledger.brokenAtSeq ?? "?"}`}
          tone={metrics.ledgerOk ? "success" : "danger"}
        />
      </div>
    </div>
  );
}

export default async function CommandCenterPage() {
  const meridian = getMeridian();
  const [metrics, ledger, statuses, charter, queue, events, cohort, claims] = await Promise.all([
    meridian.metrics(),
    meridian.verifyLedger(),
    meridian.integrationStatus(),
    meridian.getCharter(),
    meridian.reviewQueue(),
    meridian.listAudit({ limit: FEED_SIZE }),
    meridian.cohortStatus(),
    meridian.listClaims(),
  ]);
  const clock = displayClock(new Date(), cohort, claims);
  // An event measured from a simulated present ahead of the wall clock (cohort history) shows its date, not an age:
  // every such event would otherwise read "just now" or "1 day ago" on every visit (ADR 0016, "Time").
  const onSimulatedClock = (e: AuditEvent) => nowForEvent(clock, e).getTime() !== clock.wall.getTime();
  const simulatedAhead = clock.simulated.getTime() > clock.wall.getTime();
  const agents = meridian.agents();
  const isEmpty = metrics.totalClaims === 0;
  const urgent = queue[0];
  const urgentClock = urgent ? nextDeadline(urgent, nowForClaim(clock, urgent)) : undefined;
  // The queue holds claims a reviewer must decide and claims waiting on documents the reviewer asked for.
  const awaitingInfo = queue.filter((c) => c.status === "info_requested").length;
  const awaitingDecision = queue.length - awaitingInfo;

  const actions = (
    <>
      <ActionButton endpoint="/api/demo/seed" label="Load demo claims" pendingLabel="Running agents…" variant="primary" />
      <ActionButton endpoint="/api/sla-sweep" label="Run SLA sweep" pendingLabel="Sweeping…" />
      <ActionButton
        endpoint="/api/demo/reset"
        label="Reset"
        pendingLabel="Resetting…"
        variant="ghost"
        confirm="Reset wipes every claim, the audit ledger, the Calibration Log, charter versions, and all mock systems. Continue?"
      />
    </>
  );

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Command Center"
        title="Agentic claims orchestration"
        subtitle="AI and integration agents execute a governed Process Charter. The Assayer grades every run, people decide at the review gate, and every action lands in a hash-chained audit ledger."
        actions={actions}
      />

      {isEmpty && (
        <EmptyState title="No claims yet — start with the demo book">
          <p>
            <strong>Load demo claims</strong> runs five FNOL scenarios through the agents: a clean auto claim that goes straight through and pays, a
            high-value water loss that waits for an adjuster, a fraud-flagged jewelry theft, a hail claim on a lapsed policy, and an incomplete renters FNOL
            that needs more information.
          </p>
          <div className="row row-center">
            <ActionButton endpoint="/api/demo/seed" label="Load demo claims" pendingLabel="Running agents…" variant="primary" />
            <Link href="/claims/new" className="btn btn-secondary">
              File your own FNOL
            </Link>
          </div>
          <p className="small">Everything runs offline: the LLM is simulated and Stripe, Salesforce, email, and Vercel are sandbox mocks until you configure them.</p>
        </EmptyState>
      )}

      <Kpis metrics={metrics} ledger={ledger} />

      {urgent && (
        <div className="callout callout-warning" role="status">
          <div className="row-between">
            <div>
              <p className="callout-title">{queueTitle(awaitingDecision, awaitingInfo)}</p>
              <p className="small">
                Most urgent: <Link href={`/claims/${encodeURIComponent(urgent.id)}`} className="mono">{urgent.id}</Link> ({claimantName(urgent)})
                {urgentClock && (
                  <>
                    {" — "}
                    {urgentClock.regulatoryRef} clock {formatCountdown(urgentClock.dueAt, nowForClaim(clock, urgent)).toLowerCase()}
                  </>
                )}
              </p>
            </div>
            <Link href="/review" className="btn btn-secondary btn-sm">
              Open review queue
            </Link>
          </div>
        </div>
      )}

      <Card title="How it works — the Process Charter" subtitle={`${charter.name} · v${charter.version} · every claim run is replayed and graded against this charter`}>
        <CharterFlowStrip charter={charter} agents={agents} />
      </Card>

      <div className="grid-2 dashboard-split">
        <Card
          title="Latest activity"
          subtitle={`Latest events on the hash-chained audit ledger${simulatedAhead ? " · synthetic cohort events show their simulated date" : ""}`}
          actions={
            <Link href="/audit" className="small">
              Audit ledger →
            </Link>
          }
        >
          {events.length > 0 ? (
            <ActivityFeed events={[...events].reverse()} agents={agents} nowFor={(e) => nowForEvent(clock, e)} absolute={onSimulatedClock} />
          ) : (
            <p className="muted small">No events yet. Every agent action, decision, letter, and payment will appear here.</p>
          )}
        </Card>
        <Card
          title="Pipeline"
          subtitle="Claims by status"
          actions={
            <Link href="/claims" className="small">
              All claims →
            </Link>
          }
        >
          {isEmpty ? <p className="muted small">The pipeline fills as claims arrive.</p> : <StatusBreakdown byStatus={metrics.byStatus} total={metrics.totalClaims} />}
        </Card>
      </div>

      <Card title="Agent roster" subtitle="Who owns each step, and how each agent is running right now">
        <AgentRoster agents={agents} statuses={statuses} charter={charter} />
      </Card>
    </div>
  );
}
