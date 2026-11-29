/**
 * Human-review record: why the claim was routed to a person (or bypassed by straight-through policy),
 * every reviewer action in order, and the final adjudication on file.
 */
import type { ClaimRecord, HumanDecision } from "@/core/types";
import { Badge, type BadgeTone, EmptyState, Money } from "@/components/ui";
import { formatDateTime } from "@/lib/format";
import { ClaimStyles } from "./ClaimStyles";

const DECISION_META: Record<HumanDecision, { label: string; tone: BadgeTone }> = {
  approve: { label: "Approved", tone: "success" },
  adjust: { label: "Adjusted", tone: "info" },
  deny: { label: "Denied", tone: "danger" },
  request_info: { label: "Requested info", tone: "warning" },
};

export function DecisionBadge({ decision }: { decision: HumanDecision }) {
  const meta = DECISION_META[decision];
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}

export function ReviewHistory({ claim }: { claim: ClaimRecord }) {
  const review = claim.review;
  const decision = claim.decision;
  if (!review && !decision) {
    return <EmptyState title="No review activity yet">The review gate runs after the assayer grades the claim.</EmptyState>;
  }

  return (
    <div className="stack">
      <ClaimStyles />
      {decision && (
        <div className={`callout ${decision.outcome === "approved" ? "callout-success" : "callout-danger"}`}>
          <p className="callout-title">
            Decision on file: {decision.outcome === "approved" ? "approved" : "denied"}
            {decision.outcome === "approved" && (
              <>
                {" "}
                — <Money cents={decision.payoutCents} />
              </>
            )}
          </p>
          <p className="small">
            By {decision.decidedBy.type === "human" ? "reviewer" : decision.decidedBy.type} <span className="mono">{decision.decidedBy.id}</span> on{" "}
            {formatDateTime(decision.decidedAt)}
          </p>
          {decision.provision && (
            <p className="small">
              Provision relied on: <strong>{decision.provision}</strong>
            </p>
          )}
        </div>
      )}

      {review?.straightThrough ? (
        <div className="stack-sm">
          <h3 className="section-title">Straight-through processing</h3>
          <p className="small">Bypassed human review under the straight-through policy on {formatDateTime(review.straightThrough.at)}.</p>
          {review.straightThrough.reasons.length > 0 && (
            <ul className="plain-list">
              {review.straightThrough.reasons.map((r, i) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        review && (
          <div className="stack-sm">
            <h3 className="section-title">Why a person is reviewing</h3>
            <p className="small muted">Requested {formatDateTime(review.requestedAt)}</p>
            {review.reasons.length > 0 ? (
              <ul className="plain-list">
                {review.reasons.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            ) : (
              <p className="small muted">No routing reasons recorded.</p>
            )}
          </div>
        )
      )}

      <div className="stack-sm">
        <h3 className="section-title">Reviewer actions</h3>
        {!review || review.history.length === 0 ? (
          <p className="small muted">No reviewer has acted on this claim yet.</p>
        ) : (
          <ol className="check-list">
            {review.history.map((h, i) => (
              <li key={`${h.decidedAt}-${i}`}>
                <DecisionBadge decision={h.decision} />
                <span>
                  <strong className="mono">{h.reviewer}</strong> <span className="muted small">· {formatDateTime(h.decidedAt)}</span>
                  {h.reasonCode && (
                    <>
                      {" "}
                      <Badge>{h.reasonCode}</Badge>
                    </>
                  )}
                  {h.approvedPayoutCents !== undefined && (
                    <span className="fact-sub">
                      Approved amount <Money cents={h.approvedPayoutCents} />
                    </span>
                  )}
                  {h.denialProvision && <span className="fact-sub">Provision: {h.denialProvision}</span>}
                  {h.infoRequested && h.infoRequested.length > 0 && <span className="fact-sub">Requested: {h.infoRequested.join("; ")}</span>}
                  {h.notes && <span className="fact-sub">Notes: {h.notes}</span>}
                </span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}
