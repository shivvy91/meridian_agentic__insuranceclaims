/**
 * Process Charter amendments, whatever their origin: reviewer corrections merged by the Calibration Log, a
 * conformance pattern, a what-if filed as an impact study, or a verified Sourcebook finding.
 * Open amendments can be accepted (the charter version bumps and the change is logged) or rejected by the
 * governance lead; resolved ones show who decided and when.
 *
 * Each card also carries the amendment's latest Proving Run (a replay of past claims against the proposed change)
 * or "No proving run on file", and, while the amendment is open, the button that records one. The replay informs the
 * decision; it never makes it.
 */
import Link from "next/link";
import type { AmendmentSource, CharterAmendment, ProcessCharter, ProvingRun } from "@/core/types";
import { ActionButton } from "@/components/ActionButton";
import { AmendmentProvingRun, type HypotheticalFineness } from "@/components/insights/ProvingRunPanel";
import { Badge, type BadgeTone, Card, EmptyState, JsonDetails } from "@/components/ui";
import { latestRunForAmendment } from "@/insights/proving-run";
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

/** What stands behind an amendment that no reviewer correction motivated (so its evidence list is empty by design). */
const NO_CLAIM_EVIDENCE: Partial<Record<AmendmentSource, string>> = {
  impact_study: "Filed from a what-if proving run, not from reviewer corrections: the replay below is its evidence.",
  sourcebook: "Drafted from a source document, not from reviewer corrections: the quotation below is its evidence.",
};

function ProposalCard({
  proposal,
  charter,
  provingRuns,
  fineness,
}: {
  proposal: CharterAmendment;
  charter: ProcessCharter;
  provingRuns: readonly ProvingRun[];
  fineness: HypotheticalFineness | undefined;
}) {
  const endpoint = `/api/charter/amendments/${encodeURIComponent(proposal.id)}`;
  const target = proposal.targetNode ? (charter.nodes.find((n) => n.id === proposal.targetNode)?.label ?? titleCase(proposal.targetNode)) : undefined;
  const change = describeProposalChange(proposal.change);
  const noClaimEvidence = NO_CLAIM_EVIDENCE[proposal.source];
  const provenance = proposal.source === "sourcebook" ? proposal.provenance : undefined;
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
          <span className="small muted">Evidence claims ({proposal.evidenceClaimIds.length}):</span>
          {proposal.evidenceClaimIds.length === 0 && noClaimEvidence ? <span className="small muted">{noClaimEvidence}</span> : null}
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
        {provenance && (
          <p className="pr-provenance">
            From <span className="mono">{provenance.sourceId}</span> ({provenance.sourceTitle}), drafting run <span className="mono">{provenance.draftingRunId}</span>, finding{" "}
            <span className="mono">{provenance.findingId}</span>. Quoted from the document: &ldquo;{provenance.quote}&rdquo; The quotation was found in the document; that does not make the document
            right.
          </p>
        )}
        <AmendmentProvingRun
          proposal={proposal}
          run={latestRunForAmendment(provingRuns, proposal)}
          activeVersion={charter.version}
          requestedBy={GOVERNANCE_REVIEWER}
          fineness={fineness}
        />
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

/**
 * `provingRuns` are the recorded runs (any order); each card picks the latest one for its amendment. Optional so a
 * caller without them still renders every card, with "No proving run on file". `fineness` maps an open amendment's
 * id to the Fineness Check of the charter as it would read with that amendment accepted.
 */
export function AmendmentList({
  proposals,
  charter,
  provingRuns = [],
  fineness,
}: {
  proposals: CharterAmendment[];
  charter: ProcessCharter;
  provingRuns?: readonly ProvingRun[];
  fineness?: ReadonlyMap<string, HypotheticalFineness>;
}) {
  if (proposals.length === 0) {
    return (
      <EmptyState title="No charter amendments">
        When a reviewer overrides the agents (a different decision, or a payout more than 5% off), the Assayer proposes a change to the Process Charter here. A what-if filed from
        Process Insights, or a finding filed from the Sourcebook, appears here as well.
      </EmptyState>
    );
  }
  const open = proposals.filter((p) => p.status === "proposed");
  const resolved = proposals.filter((p) => p.status !== "proposed");
  return (
    <div className="stack">
      <CharterStyles />
      {[...open, ...resolved].map((p) => (
        <ProposalCard key={p.id} proposal={p} charter={charter} provingRuns={provingRuns} fineness={fineness?.get(p.id)} />
      ))}
    </div>
  );
}
