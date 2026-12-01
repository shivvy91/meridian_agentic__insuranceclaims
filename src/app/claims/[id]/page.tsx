// Import the runtime first: it loads the agent registry, which must be the root of the agent import
// graph (see src/core/runtime.ts) before the assayer module below is evaluated.
import { getMeridian } from "@/core/runtime";
import { STEP_ORDER } from "@/agents/registry";
import { buildCharterOverlay } from "@/agents/assayer";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionButton } from "@/components/ActionButton";
import { EventTable } from "@/components/audit/EventTable";
import { AiTracePanel } from "@/components/claim/AiTracePanel";
import { ClaimStyles } from "@/components/claim/ClaimStyles";
import { CommunicationsPanel } from "@/components/claim/CommunicationsPanel";
import { CompliancePanel } from "@/components/claim/CompliancePanel";
import { CrmPanel } from "@/components/claim/CrmPanel";
import { GradesPanel } from "@/components/claim/GradesPanel";
import { HumanReviewPanel } from "@/components/claim/HumanReviewPanel";
import { IntakePanel } from "@/components/claim/IntakePanel";
import { PaymentPanel } from "@/components/claim/PaymentPanel";
import { ReviewHistory } from "@/components/claim/ReviewHistory";
import { StepRail } from "@/components/claim/StepRail";
import { RecommendationBadge, VerificationPanel } from "@/components/claim/VerificationPanel";
import { canAdvance, isReviewable, stepLabels } from "@/components/claim/claim-view";
import { CharterCanvas } from "@/components/charter/CharterCanvas";
import { Card, GradeBadge, KpiTile, Money, PageHeader, StatusBadge } from "@/components/ui";
import { loadConfig } from "@/core/config";
import type { CrmRecord } from "@/core/integrations";
import type { MeridianService } from "@/core/service";
import type { ClaimRecord } from "@/core/types";
import { getScenario } from "@/data/scenarios";
import { displayClock, nowForClaim } from "@/lib/display-clock";
import { claimAmountCents, claimantName, latestGrade, lossType, policyNumber } from "@/lib/claims-view";
import { formatDateTime, titleCase } from "@/lib/format";

export const dynamic = "force-dynamic";

type PageParams = Promise<{ id: string }>;

function decodeId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export async function generateMetadata({ params }: { params: PageParams }): Promise<Metadata> {
  const { id } = await params;
  return { title: `${decodeId(id)} · Claim file` };
}

async function loadCrm(svc: MeridianService, claimId: string): Promise<{ records: CrmRecord[]; error?: string }> {
  try {
    return { records: await svc.crmRecords(claimId) };
  } catch (err) {
    return { records: [], error: err instanceof Error ? err.message : "CRM lookup failed" };
  }
}

const SECTIONS = [
  ["run", "Run"],
  ["charter-overlay", "Charter overlay"],
  ["evidence", "Intake & verification"],
  ["grades", "Grades"],
  ["ai-trace", "AI trace"],
  ["review", "Review"],
  ["letters", "Letters"],
  ["settlement", "Payment & FSC"],
  ["compliance", "Compliance"],
  ["audit", "Audit trail"],
] as const;

function SectionNav() {
  return (
    <nav className="tabs claim-nav" aria-label="Claim file sections">
      {SECTIONS.map(([id, label]) => (
        <a key={id} href={`#${id}`}>
          {label}
        </a>
      ))}
    </nav>
  );
}

function StatusCallout({ claim }: { claim: ClaimRecord }) {
  const failed = claim.run.steps.find((s) => s.status === "failed");
  if (claim.status === "failed" && failed) {
    return (
      <div className="callout callout-danger" role="alert">
        <p className="callout-title">Run halted at {titleCase(failed.id)}</p>
        <p className="small">{failed.error ?? failed.summary ?? "The step failed."} Use “Advance” to retry from the failed step.</p>
      </div>
    );
  }
  if (isReviewable(claim.status)) {
    return (
      <div className="callout callout-warning" role="note">
        <p className="callout-title">{claim.status === "info_requested" ? "Waiting on information from the claimant" : "Waiting for a human decision"}</p>
        <p className="small">
          <a href="#review">Go to the review panel</a> to approve, adjust, deny (citing the provision) or request information.
        </p>
      </div>
    );
  }
  return null;
}

/** Decided payout next to the agents' recommendation (or the recommendation alone while undecided). */
function PayoutTile({ claim }: { claim: ClaimRecord }) {
  const v = claim.verification;
  const recommended = v ? (
    <span className="row row-tight">
      <span>
        Recommended <Money cents={v.recommendedPayoutCents} />
      </span>
      <RecommendationBadge recommendation={v.recommendation} />
    </span>
  ) : (
    "Not verified yet"
  );
  if (!claim.decision) {
    // A third-party claimant is owed nothing under the insured's first-party coverage (verification records $0 and why).
    const pending = claim.intake?.claimant.role === "third_party" ? "Third-party claimant: no first-party payable amount" : "Decision pending";
    return <KpiTile label="Recommended payout" value={<Money cents={v?.recommendedPayoutCents} />} hint={v ? <>{pending} · <RecommendationBadge recommendation={v.recommendation} /></> : "Not verified yet"} tone="info" />;
  }
  const d = claim.decision;
  return (
    <KpiTile
      label={d.outcome === "approved" ? "Decided payout" : "Decision"}
      value={d.outcome === "approved" ? <Money cents={d.payoutCents} /> : "Denied"}
      hint={recommended}
      tone={d.outcome === "approved" ? "success" : "danger"}
    />
  );
}

export default async function ClaimFilePage({ params }: { params: PageParams }) {
  const id = decodeId((await params).id);
  const svc = getMeridian();
  const claim = await svc.getClaim(id);
  if (!claim) notFound();

  const [charter, events, crm, policies, cohort] = await Promise.all([svc.getCharter(), svc.listAudit({ claimId: id }), loadCrm(svc, id), svc.policies(), svc.cohortStatus()]);
  // A synthetic claim's clocks read against the cohort's simulated clock, a real claim's against the wall clock.
  const now = nowForClaim(displayClock(new Date(), cohort, [claim]), claim);
  const agentNames: Record<string, string> = Object.fromEntries(svc.agents().map((a) => [a.id, a.name]));
  const overlay = buildCharterOverlay(claim, charter);
  const grade = latestGrade(claim);
  const scenario = claim.submission.scenario ? getScenario(claim.submission.scenario) : undefined;
  const policyNo = policyNumber(claim);
  const policy = policyNo ? policies.find((p) => p.policyNumber.toLowerCase() === policyNo.toLowerCase()) : undefined;
  const claimant = claimantName(claim);
  const v = claim.verification;
  const reviewable = isReviewable(claim.status);
  const labels = stepLabels(charter.nodes);

  return (
    <div className="stack">
      <ClaimStyles />
      <PageHeader
        eyebrow="Claim file"
        title={claim.id}
        subtitle={
          <>
            {scenario ? `${scenario.title} · ` : ""}Received {formatDateTime(claim.submission.receivedAt)} via {claim.submission.channel}
          </>
        }
        actions={
          <>
            {canAdvance(claim.status) && (
              <ActionButton endpoint={`/api/claims/${encodeURIComponent(claim.id)}/advance`} label="Advance run" pendingLabel="Advancing…" variant="primary" />
            )}
            <a className="btn btn-secondary" href={`/api/claims/${encodeURIComponent(claim.id)}/audit-pack`} download={`${claim.id}-audit-pack.json`}>
              Download audit pack
            </a>
            <Link className="btn btn-ghost" href="/claims">
              All claims
            </Link>
          </>
        }
      />

      <div className="kpi-grid" role="list" aria-label="Claim summary">
        <div role="listitem">
          <KpiTile label="Status" value={<StatusBadge status={claim.status} />} hint={`Updated ${formatDateTime(claim.updatedAt)}`} />
        </div>
        <div role="listitem">
          <KpiTile
            label="Policy"
            value={<span className="kpi-text mono">{policyNo ?? "Unresolved"}</span>}
            hint={policy ? `${titleCase(policy.lineOfBusiness)} · ${policy.state} · ${titleCase(policy.status)}` : `Jurisdiction ${claim.compliance.jurisdiction}`}
          />
        </div>
        <div role="listitem">
          <KpiTile
            label="Claimant"
            value={<span className="kpi-text">{claimant}</span>}
            hint={<span className="kpi-break">{claim.intake?.claimant.email ?? claim.submission.claimantEmail ?? "No email on file"}</span>}
          />
        </div>
        <div role="listitem">
          <KpiTile label="Estimated loss" value={<Money cents={claimAmountCents(claim)} />} hint={lossType(claim) ? titleCase(lossType(claim) ?? "") : "Loss type pending"} />
        </div>
        <div role="listitem">
          <PayoutTile claim={claim} />
        </div>
        <div role="listitem">
          <KpiTile
            label="Latest grade"
            value={<GradeBadge letter={grade?.letter} score={grade?.overallScore} />}
            hint={grade ? `${grade.stage === "final" ? "Final" : "Pre-decision"} · charter v${grade.charterVersion}` : "Not graded yet"}
            tone="accent"
          />
        </div>
      </div>

      <StatusCallout claim={claim} />
      <SectionNav />

      <Card id="run" className="claim-section" title="Run" subtitle={`Process Charter v${claim.run.charterVersion} · ${claim.run.trace.length} trace entries`}>
        <StepRail steps={claim.run.steps} labels={labels} agentNames={agentNames} />
      </Card>

      <Card id="charter-overlay" className="claim-section" title="Charter overlay" subtitle={`This claim's execution drawn on ${charter.name} v${charter.version}`}>
        <CharterCanvas charter={charter} overlay={overlay} order={STEP_ORDER} agentNames={agentNames} idPrefix="claim-charter" title={`${claim.id} on ${charter.name} v${charter.version}`} />
      </Card>

      <div className="grid-2 claim-section" id="evidence">
        <Card id="intake" title="Intake" subtitle="Submission agent — structured FNOL">
          <IntakePanel claim={claim} />
        </Card>
        <Card id="verification" title="Verification" subtitle="Coverage, documents and fraud signals">
          <VerificationPanel claim={claim} />
        </Card>
      </div>

      <Card id="grades" className="claim-section" title="Assayer grades" subtitle="Six-dimension grade of the run against the Process Charter">
        <GradesPanel grades={claim.grades} agentNames={agentNames} />
      </Card>

      <AiTracePanel claim={claim} events={events} agentNames={agentNames} />

      <Card
        id="review"
        className="claim-section"
        title="Human review"
        subtitle={reviewable ? "Human-in-the-loop decision gate" : "Review gate record"}
      >
        <div className="stack">
          {reviewable && (
            <HumanReviewPanel
              claimId={claim.id}
              status={claim.status}
              recommendation={v?.recommendation}
              recommendedPayoutCents={v?.recommendedPayoutCents}
              coverage={v?.coverageMatched ? { name: v.coverageMatched.name, limitCents: v.coverageMatched.limitCents } : undefined}
              exclusions={v?.exclusionsTriggered ?? []}
              missingInformation={claim.intake?.missingInformation ?? []}
              thirdPartyClaimant={claim.intake?.claimant.role === "third_party"}
            />
          )}
          {reviewable && <hr className="divider" />}
          <ReviewHistory claim={claim} />
        </div>
      </Card>

      <Card id="letters" className="claim-section" title="Communications" subtitle={`${claim.communications.length} letter${claim.communications.length === 1 ? "" : "s"} on file`}>
        <CommunicationsPanel communications={claim.communications} />
      </Card>

      <div className="stack claim-section" id="settlement">
        <Card id="payment" title="Payment" subtitle="Stripe Global Payouts">
          <PaymentPanel claim={claim} claimantName={claimant} />
        </Card>
        <Card id="crm" title="Salesforce FSC" subtitle={`${crm.records.length} linked record${crm.records.length === 1 ? "" : "s"}`}>
          <CrmPanel links={claim.crm} records={crm.records} error={crm.error} externalIdField={loadConfig().salesforce.externalIdField} />
        </Card>
      </div>

      <Card id="compliance" className="claim-section" title="Compliance" subtitle="NAIC MDL-902 clocks, findings and attestation">
        <CompliancePanel compliance={claim.compliance} now={now} />
      </Card>

      <Card
        id="audit"
        className="claim-section"
        title="Audit trail"
        subtitle={`${events.length} hash-chained event${events.length === 1 ? "" : "s"} for this claim, oldest first`}
        actions={
          <Link className="btn btn-ghost btn-sm" href={`/audit?claimId=${encodeURIComponent(claim.id)}`}>
            Open in audit ledger
          </Link>
        }
      >
        <EventTable events={events} anchorPrefix="claim-evt" emptyMessage="No audit events recorded for this claim yet." />
      </Card>
    </div>
  );
}
