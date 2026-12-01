import { getMeridian } from "@/core/runtime";
import type { Metadata } from "next";
import Link from "next/link";
import { ClaimStyles } from "@/components/claim/ClaimStyles";
import { RecommendationBadge } from "@/components/claim/VerificationPanel";
import { latestPreDecisionGrade, sortByUrgency, urgencyTone } from "@/components/claim/claim-view";
import { Badge, Card, EmptyState, GradeBadge, KpiTile, Money, PageHeader, StatusBadge } from "@/components/ui";
import type { ClaimRecord, SlaClockKey } from "@/core/types";
import { claimAmountCents, claimantName, lossType, nextDeadline } from "@/lib/claims-view";
import { displayClock, nowForClaim } from "@/lib/display-clock";
import { formatCountdown, formatDateTime, formatRelative, titleCase } from "@/lib/format";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Review Queue" };

const CLOCK_SHORT: Record<SlaClockKey, string> = {
  ack_15d: "Acknowledgment · §6A",
  decision_21d: "Decision · §7A",
  status_45d: "Status letter · §7B",
};

const MAX_REASONS = 3;

/** Why a person must decide: the gate's reasons, else the Assayer's routing reasons. */
function routingReasons(claim: ClaimRecord): string[] {
  const fromGate = claim.review?.reasons ?? [];
  return fromGate.length > 0 ? fromGate : (latestPreDecisionGrade(claim)?.routing.reasons ?? []);
}

function QueueRow({ claim, now }: { claim: ClaimRecord; now: Date }) {
  const clock = nextDeadline(claim, now);
  const grade = latestPreDecisionGrade(claim);
  const reasons = routingReasons(claim);
  const v = claim.verification;
  const href = `/claims/${encodeURIComponent(claim.id)}`;
  return (
    <tr>
      <td className="nowrap">
        <span className="queue-stack">
          <Link href={href} className="mono">
            {claim.id}
          </Link>
          <StatusBadge status={claim.status} />
          <Link href={`${href}#review`} className="btn btn-primary btn-sm" aria-label={`Review ${claim.id}`}>
            Review
          </Link>
        </span>
      </td>
      <td>
        {claimantName(claim)}
        <span className="fact-sub" title={formatDateTime(claim.submission.receivedAt)}>
          Received {formatRelative(claim.submission.receivedAt, now)}
        </span>
      </td>
      <td className="nowrap">
        <Money cents={claimAmountCents(claim)} />
        <span className="fact-sub">{lossType(claim) ? titleCase(lossType(claim) ?? "") : "Loss type pending"}</span>
      </td>
      <td>
        {v ? (
          <span className="queue-stack">
            <RecommendationBadge recommendation={v.recommendation} />
            <span className="small">
              <Money cents={v.recommendedPayoutCents} />
            </span>
          </span>
        ) : (
          <span className="muted">—</span>
        )}
      </td>
      <td>
        <GradeBadge letter={grade?.letter} score={grade?.overallScore} />
      </td>
      <td className="queue-reasons-cell">
        {reasons.length === 0 ? (
          <span className="muted">—</span>
        ) : (
          <ul className="queue-reasons">
            {reasons.slice(0, MAX_REASONS).map((r, i) => (
              <li key={i}>{r}</li>
            ))}
            {reasons.length > MAX_REASONS && <li>+{reasons.length - MAX_REASONS} more</li>}
          </ul>
        )}
      </td>
      <td className="nowrap">
        {clock ? (
          <span className="queue-stack">
            <Badge tone={urgencyTone(clock.dueAt, now)} title={`${clock.label} — due ${formatDateTime(clock.dueAt)}`}>
              {formatCountdown(clock.dueAt, now)}
            </Badge>
            <span className="small muted">{CLOCK_SHORT[clock.key]}</span>
          </span>
        ) : (
          <span className="muted">No clock running</span>
        )}
      </td>
    </tr>
  );
}

export default async function ReviewQueuePage() {
  const svc = getMeridian();
  const [waiting, cohort] = await Promise.all([svc.reviewQueue(), svc.cohortStatus()]);
  const clock = displayClock(new Date(), cohort, waiting);
  const queue = sortByUrgency(waiting, (c) => nowForClaim(clock, c));
  const awaiting = queue.filter((c) => c.status === "awaiting_human").length;
  const infoRequested = queue.length - awaiting;
  const tones = queue.map((c) => urgencyTone(nextDeadline(c, nowForClaim(clock, c))?.dueAt, nowForClaim(clock, c)));
  const overdue = tones.filter((t) => t === "danger").length;
  const dueSoon = tones.filter((t) => t === "warning").length;

  return (
    <div className="stack">
      <ClaimStyles />
      <PageHeader
        eyebrow="Human-in-the-loop"
        title="Review Queue"
        subtitle="Claims the Assayer routed to a person, most urgent MDL-902 deadline first."
      />

      <div className="kpi-grid" role="list" aria-label="Queue summary">
        <div role="listitem">
          <KpiTile label="In queue" value={queue.length} tone="accent" />
        </div>
        <div role="listitem">
          <KpiTile label="Awaiting decision" value={awaiting} hint="routed by the Assayer" tone="warning" />
        </div>
        <div role="listitem">
          <KpiTile label="Information requested" value={infoRequested} hint="waiting on the claimant" tone="info" />
        </div>
        <div role="listitem">
          <KpiTile label="Overdue clocks" value={overdue} hint="past an MDL-902 deadline" tone={overdue > 0 ? "danger" : "success"} />
        </div>
        <div role="listitem">
          <KpiTile label="Due within 3 days" value={dueSoon} tone={dueSoon > 0 ? "warning" : undefined} />
        </div>
      </div>

      <Card title="Waiting on a person" subtitle="Approve, adjust, deny with the provision relied on, or request information." className="card-flush">
        {queue.length === 0 ? (
          <div className="card-body">
            <EmptyState title="The queue is clear">
              <p>
                No claim is waiting for a human decision. Straight-through claims are decided automatically; others appear here after grading. Load demo claims from the{" "}
                <Link href="/">Command Center</Link> or file a new FNOL from <Link href="/claims/new">Claims</Link>.
              </p>
            </EmptyState>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <caption className="sr-only">Claims awaiting human review, sorted by the most urgent open SLA clock</caption>
              <thead>
                <tr>
                  <th scope="col">Claim</th>
                  <th scope="col">Claimant</th>
                  <th scope="col">Loss · type</th>
                  <th scope="col">Recommendation</th>
                  <th scope="col">Grade</th>
                  <th scope="col">Why routed</th>
                  <th scope="col">SLA</th>
                </tr>
              </thead>
              <tbody>
                {queue.map((claim) => (
                  <QueueRow key={claim.id} claim={claim} now={nowForClaim(clock, claim)} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
