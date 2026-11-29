/**
 * Intake panel: what the submission agent extracted from the FNOL, the damaged items, and the gaps it
 * flagged (missing information drives the human gate and the §6D instructions in the acknowledgment).
 */
import type { ClaimRecord } from "@/core/types";
import { Badge, DefinitionList, EmptyState, ModeBadge, Money } from "@/components/ui";
import { formatDate, formatDateTime, formatPercent, titleCase } from "@/lib/format";
import { ClaimStyles } from "./ClaimStyles";

function ratioTone(ratio: number): "success" | "warning" | "danger" {
  return ratio >= 0.8 ? "success" : ratio >= 0.6 ? "warning" : "danger";
}

function RatioBar({ label, ratio }: { label: string; ratio: number }) {
  const clamped = Math.min(1, Math.max(0, ratio));
  return (
    <div>
      <div className="db-head">
        <span>{formatPercent(clamped)}</span>
      </div>
      <div className="bar-track" role="img" aria-label={`${label}: ${formatPercent(clamped)}`}>
        <div className={`bar-fill tone-${ratioTone(clamped)}`} style={{ width: `${clamped * 100}%` }} />
      </div>
    </div>
  );
}

export function IntakePanel({ claim }: { claim: ClaimRecord }) {
  const intake = claim.intake;
  const attachments = claim.submission.attachments ?? [];
  if (!intake) {
    return <EmptyState title="Intake has not run yet">Advance the run to extract the structured claim from the FNOL.</EmptyState>;
  }
  const itemsTotal = intake.damagedItems.reduce((sum, item) => sum + item.estimatedCents, 0);
  const claimant = intake.claimant;

  return (
    <div className="stack">
      <ClaimStyles />
      <div className="row-between">
        <span className="small muted">Extracted {formatDateTime(intake.extractedAt)}</span>
        <ModeBadge mode={intake.mode} />
      </div>
      {intake.summary && <p className="prose-text">{intake.summary}</p>}

      <DefinitionList
        items={[
          {
            label: "Claimant",
            value: (
              <span>
                {claimant.name} <Badge>{titleCase(claimant.role)}</Badge>
                {(claimant.email || claimant.phone) && <span className="fact-sub">{[claimant.email, claimant.phone].filter(Boolean).join(" · ")}</span>}
              </span>
            ),
          },
          { label: "Policy", value: intake.policyNumber ? <span className="mono">{intake.policyNumber}</span> : <span className="muted">Not resolved</span> },
          { label: "Line of business", value: intake.lineOfBusiness ? titleCase(intake.lineOfBusiness) : "—" },
          { label: "Loss type", value: titleCase(intake.lossType) },
          { label: "Date of loss", value: intake.lossDate ? formatDate(intake.lossDate) : <span className="muted">Not provided</span> },
          { label: "Location", value: intake.lossLocation ?? "—" },
          { label: "Estimated loss", value: <Money cents={intake.estimatedLossCents} /> },
          { label: "Injuries reported", value: intake.injuriesReported ? <Badge tone="warning">Yes</Badge> : "No" },
          { label: "Police report", value: intake.policeReportNumber ? <span className="mono">{intake.policeReportNumber}</span> : "—" },
          { label: "FNOL channel", value: titleCase(claim.submission.channel) },
          { label: "Completeness", value: <RatioBar label="Completeness" ratio={intake.completenessScore} /> },
          { label: "Extraction confidence", value: <RatioBar label="Extraction confidence" ratio={intake.confidence} /> },
        ]}
      />

      {intake.missingInformation.length > 0 ? (
        <div className="callout callout-warning" role="note">
          <p className="callout-title">Missing information ({intake.missingInformation.length})</p>
          <ul className="plain-list">
            {intake.missingInformation.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : (
        <div className="callout callout-success" role="note">
          <p className="callout-title">FNOL complete — no missing information flagged.</p>
        </div>
      )}

      <div className="stack-sm">
        <h3 className="section-title">Damaged items</h3>
        {intake.damagedItems.length === 0 ? (
          <p className="small muted">No itemized damage was extracted.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Item</th>
                  <th scope="col">Category</th>
                  <th scope="col" className="num">
                    Estimate
                  </th>
                </tr>
              </thead>
              <tbody>
                {intake.damagedItems.map((item, i) => (
                  <tr key={`${item.description}-${i}`}>
                    <td>{item.description}</td>
                    <td>{titleCase(item.category)}</td>
                    <td className="num">
                      <Money cents={item.estimatedCents} />
                    </td>
                  </tr>
                ))}
              </tbody>
              {intake.damagedItems.length > 1 && (
                <tfoot>
                  <tr>
                    <th scope="row" colSpan={2}>
                      Total
                    </th>
                    <td className="num">
                      <strong>
                        <Money cents={itemsTotal} />
                      </strong>
                    </td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}
      </div>

      <div className="stack-sm">
        <h3 className="section-title">Attachments</h3>
        {attachments.length === 0 ? (
          <p className="small muted">No attachments were submitted with the FNOL.</p>
        ) : (
          <ul className="check-list">
            {attachments.map((a) => (
              <li key={a.name}>
                <Badge tone="info">{titleCase(a.kind)}</Badge>
                <span>
                  <span className="mono">{a.name}</span>
                  {a.description && <span className="fact-sub">{a.description}</span>}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
