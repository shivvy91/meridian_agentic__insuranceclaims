/**
 * Compliance view of the claim file: jurisdiction/profile, SLA clocks, findings, and the compliance
 * agent's attestation anchored to the audit-ledger head hash (MDL-902 §4).
 */
import type { ComplianceState } from "@/core/types";
import { Badge, DefinitionList, Mono, SeverityBadge } from "@/components/ui";
import { formatDateTime, shortHash } from "@/lib/format";
import { ClaimStyles } from "./ClaimStyles";
import { ClockList } from "./ClockList";

export function CompliancePanel({ compliance, now }: { compliance: ComplianceState; now: Date }) {
  const attestation = compliance.attestation;
  const findings = [...compliance.findings].sort((a, b) => a.at.localeCompare(b.at));
  return (
    <div className="stack">
      <ClaimStyles />
      <DefinitionList
        items={[
          { label: "Jurisdiction", value: compliance.jurisdiction },
          { label: "Regime", value: compliance.regime === "NAIC_MDL_902" ? "NAIC MDL-902 (Unfair Claims Settlement Practices)" : compliance.regime },
          { label: "Regulatory profile", value: <Mono>{compliance.profileId}</Mono> },
          { label: "Proofs of loss received", value: compliance.proofOfLossReceivedAt ? formatDateTime(compliance.proofOfLossReceivedAt) : <span className="muted">Not yet</span> },
        ]}
      />

      <div className="stack-sm">
        <h3 className="section-title">Timeliness clocks</h3>
        <ClockList clocks={compliance.clocks} now={now} />
      </div>

      <div className="stack-sm">
        <h3 className="section-title">Findings ({findings.length})</h3>
        {findings.length === 0 ? (
          <p className="small muted">No compliance findings recorded.</p>
        ) : (
          <ul className="check-list">
            {findings.map((f, i) => (
              <li key={`${f.code}-${i}`}>
                <span className="sev-chip">
                  <SeverityBadge severity={f.severity} />
                </span>
                <span>
                  <strong className="mono">{f.code}</strong>
                  {f.ref && (
                    <>
                      {" "}
                      <Badge tone="accent">{f.ref}</Badge>
                    </>
                  )}{" "}
                  <span className="small muted">{formatDateTime(f.at)}</span>
                  <span className="fact-sub">{f.detail}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="stack-sm">
        <h3 className="section-title">Attestation</h3>
        {attestation ? (
          <div className={`callout ${attestation.passed ? "callout-success" : "callout-danger"}`}>
            <p className="callout-title">
              {attestation.passed ? "Attested — claim file complete and tamper-evident" : "Attestation failed — critical findings or ledger integrity problem"}
            </p>
            <DefinitionList
              items={[
                { label: "Attested by", value: <Mono>{attestation.by}</Mono> },
                { label: "At", value: formatDateTime(attestation.at) },
                {
                  label: "Ledger head hash",
                  value: (
                    <span title={attestation.ledgerHeadHash}>
                      <Mono>{shortHash(attestation.ledgerHeadHash, 16)}…</Mono>
                    </span>
                  ),
                },
                { label: "Events in ledger", value: <span className="tabular">{attestation.eventCount.toLocaleString("en-US")}</span> },
                { label: "Result", value: attestation.passed ? <Badge tone="success">Passed</Badge> : <Badge tone="danger">Failed</Badge> },
              ]}
            />
          </div>
        ) : (
          <p className="small muted">The compliance agent attests the file when the claim closes.</p>
        )}
      </div>
    </div>
  );
}
