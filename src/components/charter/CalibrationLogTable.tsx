/**
 * Calibration Log: every final human decision next to what the agents recommended, whether they
 * agreed, and the disagreement that may have produced a Process Charter amendment.
 */
import Link from "next/link";
import type { CalibrationEntry } from "@/core/types";
import { Badge, EmptyState, GradeBadge, Money } from "@/components/ui";
import { formatDateTime } from "@/lib/format";
import { DecisionBadge } from "@/components/claim/ReviewHistory";
import { RecommendationBadge } from "@/components/claim/VerificationPanel";
import { CharterStyles } from "./CharterStyles";

export function CalibrationLogTable({ entries }: { entries: CalibrationEntry[] }) {
  if (entries.length === 0) {
    return <EmptyState title="No human decisions yet">Decide a claim in the review queue to compare the reviewer with the agents.</EmptyState>;
  }
  const agreed = entries.filter((e) => e.agreed).length;
  return (
    <div className="stack-sm">
      <CharterStyles />
      <div className="table-wrap">
        <table className="table">
          <caption>
            Human–agent agreement: {agreed} of {entries.length} decision{entries.length === 1 ? "" : "s"}.
          </caption>
          <thead>
            <tr>
              <th scope="col">Claim</th>
              <th scope="col">Reviewer</th>
              <th scope="col">Agent recommendation</th>
              <th scope="col">Human decision</th>
              <th scope="col">Agreed</th>
              <th scope="col">Delta</th>
              <th scope="col">Reason</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id}>
                <td className="nowrap">
                  <Link href={`/claims/${encodeURIComponent(e.claimId)}`} className="mono">
                    {e.claimId}
                  </Link>
                  <span className="fact-sub">{formatDateTime(e.at)}</span>
                </td>
                <td className="mono nowrap">{e.reviewer}</td>
                <td>
                  <span className="row row-tight">
                    <RecommendationBadge recommendation={e.agentRecommendation.recommendation} />
                    <Money cents={e.agentRecommendation.payoutCents} />
                    {e.agentRecommendation.gradeLetter && <GradeBadge letter={e.agentRecommendation.gradeLetter} />}
                  </span>
                </td>
                <td>
                  <span className="row row-tight">
                    <DecisionBadge decision={e.humanDecision.decision} />
                    <Money cents={e.humanDecision.payoutCents} />
                  </span>
                </td>
                <td>
                  {e.agreed ? (
                    <span className="agree-yes">
                      <span aria-hidden="true">✓</span> Agreed
                    </span>
                  ) : (
                    <span className="agree-no">
                      <span aria-hidden="true">✗</span> Overrode
                    </span>
                  )}
                </td>
                <td className="small">{e.delta || "—"}</td>
                <td>
                  {e.reasonCode ? <Badge>{e.reasonCode}</Badge> : <span className="muted">—</span>}
                  {e.proposalId && (
                    <span className="fact-sub">
                      <a href={`#proposal-${e.proposalId}`}>View amendment</a>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
