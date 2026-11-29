/**
 * Process Charter amendments raised from human corrections (Calibration Log) or conformance patterns.
 * Open amendments can be accepted (the charter version bumps and the change is logged) or rejected by the
 * governance lead; resolved ones show who decided and when.
 */
import Link from "next/link";
import type { AmendmentSource, CharterAmendment, ProcessCharter } from "@/core/types";
import { ActionButton } from "@/components/ActionButton";
import { Badge, type BadgeTone, Card, EmptyState, JsonDetails } from "@/components/ui";
import { formatDateTime, titleCase } from "@/lib/format";
import { describeProposalChange } from "./governance-view";
import { CharterStyles } from "./CharterStyles";

/** Handle recorded as the resolver of charter amendments from this page (POC: no per-user auth). */
export const GOVERNANCE_REVIEWER = "governance.lead";

const STATUS_TONE: Record<CharterAmendment["status"], BadgeTone> = { proposed: "warning", accepted: "success", rejected: "neutral" };

/** Where an amendment came from. A Record so a new AmendmentSource cannot be shown under another origin's label. */
const SOURCE_LABEL: Record<AmendmentSource, string> = {
  human_correction: "From human corrections",
  conformance_pattern: "From conformance pattern",
  impact_study: "From impact study",
  sourcebook: "From Sourcebook",
};

function ProposalCard({ proposal, charter }: { proposal: CharterAmendment; charter: ProcessCharter }) {
  const endpoint = `/api/charter/amendments/${encodeURIComponent(proposal.id)}`;
  const target = proposal.targetNode ? (charter.nodes.find((n) => n.id === proposal.targetNode)?.label ?? titleCase(proposal.targetNode)) : undefined;
  const change = describeProposalChange(proposal.change);
  return (
    <Card
      id={`proposal-${proposal.id}`}
      className="proposal-card"
      title={proposal.title}
      subtitle={
        <span className="row row-tight">
          <Badge tone={STATUS_TONE[proposal.status]}>{titleCase(proposal.status)}</Badge>
          <Badge tone="info">{SOURCE_LABEL[proposal.source] ?? "Origin not recorded"}</Badge>
          <span>Raised {formatDateTime(proposal.createdAt)}</span>
          {target && proposal.targetNode && (
            <span>
              · step <a href={`#node-${proposal.targetNode}`}>{target}</a>
            </span>
          )}
        </span>
      }
      actions={
        proposal.status === "proposed" ? (
          <>
            <ActionButton
              endpoint={endpoint}
              body={{ status: "accepted", reviewer: GOVERNANCE_REVIEWER }}
              label="Accept"
              pendingLabel="Accepting…"
              variant="primary"
              size="sm"
              confirm={`Accept "${proposal.title}"? The change is applied to the Process Charter and its version is bumped.`}
            />
            <ActionButton
              endpoint={endpoint}
              body={{ status: "rejected", reviewer: GOVERNANCE_REVIEWER }}
              label="Reject"
              pendingLabel="Rejecting…"
              variant="ghost"
              size="sm"
            />
          </>
        ) : undefined
      }
    >
      <div className="stack-sm">
        <p className="node-desc">{proposal.description}</p>
        {change ? <p className="proposal-change">{change}</p> : null}
        <JsonDetails summary="Proposed change (raw)" data={proposal.change} />
        <div className="row row-tight">
          <span className="small muted">Evidence ({proposal.evidenceClaimIds.length}):</span>
          <ul className="evidence-list">
            {proposal.evidenceClaimIds.map((id) => (
              <li key={id}>
                <Link href={`/claims/${encodeURIComponent(id)}`} className="pill mono">
                  {id}
                </Link>
              </li>
            ))}
          </ul>
        </div>
        {proposal.status !== "proposed" && (
          <p className="small muted">
            {titleCase(proposal.status)} by <span className="mono">{proposal.resolvedBy ?? "unknown"}</span>
            {proposal.resolvedAt ? ` on ${formatDateTime(proposal.resolvedAt)}` : ""}.
          </p>
        )}
      </div>
    </Card>
  );
}

export function AmendmentList({ proposals, charter }: { proposals: CharterAmendment[]; charter: ProcessCharter }) {
  if (proposals.length === 0) {
    return (
      <EmptyState title="No charter amendments">
        When a reviewer overrides the agents (a different decision, or a payout more than 5% off), the assayer proposes a change to the Process Charter here.
      </EmptyState>
    );
  }
  const open = proposals.filter((p) => p.status === "proposed");
  const resolved = proposals.filter((p) => p.status !== "proposed");
  return (
    <div className="stack">
      <CharterStyles />
      {[...open, ...resolved].map((p) => (
        <ProposalCard key={p.id} proposal={p} charter={charter} />
      ))}
    </div>
  );
}
