/**
 * Verification panel: coverage facts, the deterministic payout math (payout = max(0, min(loss, limit) −
 * deductible)), exclusions, document checks, fraud signals and the agent's recommendation + rationale.
 */
import type { ClaimRecord, VerificationResult } from "@/core/types";
import { Badge, type BadgeTone, DefinitionList, EmptyState, ModeBadge, Money, SeverityBadge } from "@/components/ui";
import { formatDate, formatDateTime, formatPercent } from "@/lib/format";
import { ClaimStyles } from "./ClaimStyles";
import { payoutBreakdown } from "./claim-view";

const RECOMMENDATION: Record<VerificationResult["recommendation"], { label: string; tone: BadgeTone }> = {
  approve: { label: "Approve", tone: "success" },
  deny: { label: "Deny", tone: "danger" },
  investigate: { label: "Investigate", tone: "warning" },
};

export function RecommendationBadge({ recommendation }: { recommendation: VerificationResult["recommendation"] }) {
  const meta = RECOMMENDATION[recommendation];
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}

function Check({ ok, yes = "Yes", no = "No" }: { ok: boolean; yes?: string; no?: string }) {
  return (
    <span className={ok ? "check-pass" : "check-fail"}>
      <span className="check-mark" aria-hidden="true">
        {ok ? "✓" : "✗"}
      </span>
      {ok ? yes : no}
    </span>
  );
}

function fraudTone(score: number): "success" | "warning" | "danger" {
  return score >= 0.5 ? "danger" : score > 0.25 ? "warning" : "success";
}

export function VerificationPanel({ claim }: { claim: ClaimRecord }) {
  const v = claim.verification;
  if (!v) return <EmptyState title="Verification has not run yet">Coverage, documents and fraud signals appear here once the verification agent runs.</EmptyState>;
  const math = payoutBreakdown(claim);
  const fraud = Math.min(1, Math.max(0, v.fraudScore));

  return (
    <div className="stack">
      <ClaimStyles />
      <div className="row-between">
        <div className="row row-tight">
          <span className="small muted">Recommendation</span>
          <RecommendationBadge recommendation={v.recommendation} />
          <span className="small muted">confidence {formatPercent(v.confidence)}</span>
        </div>
        <div className="row row-tight">
          <span className="small muted">{formatDateTime(v.verifiedAt)}</span>
          <ModeBadge mode={v.mode} />
        </div>
      </div>
      {v.rationale && <p className="prose-text">{v.rationale}</p>}

      <DefinitionList
        items={[
          { label: "Policy found", value: <Check ok={v.policyFound} /> },
          { label: "In force at date of loss", value: <Check ok={v.policyInForceAtLoss} /> },
          { label: "Covered peril", value: <Check ok={v.covered} yes="Covered" no="Not covered" /> },
          {
            label: "Coverage matched",
            value: v.coverageMatched ? (
              <span>
                {v.coverageMatched.name} <span className="mono">{v.coverageMatched.code}</span>
              </span>
            ) : (
              <span className="muted">None</span>
            ),
          },
          {
            label: "Proofs of loss",
            value: (
              <span>
                <Check ok={v.proofOfLossComplete} yes="Complete" no="Incomplete" />
                {claim.compliance.proofOfLossReceivedAt && <span className="fact-sub">Received {formatDate(claim.compliance.proofOfLossReceivedAt)} — §7A 21-day clock running</span>}
              </span>
            ),
          },
          { label: "Recommended reserve", value: <Money cents={v.recommendedReserveCents} /> },
          ...(v.duplicateOfClaimId ? [{ label: "Possible duplicate of", value: <span className="mono">{v.duplicateOfClaimId}</span> }] : []),
        ]}
      />

      <div className="stack-sm">
        <h3 className="section-title">Coverage match &amp; payout math</h3>
        <div className="table-wrap">
          <table className="table row-head-table">
            <caption>Payout = max(0, min(loss, limit) − deductible), computed in code — never by the model.</caption>
            <tbody>
              <tr>
                <th scope="row">Claimed loss</th>
                <td className="num">
                  <Money cents={math.lossCents} />
                </td>
              </tr>
              <tr>
                <th scope="row">Coverage limit</th>
                <td className="num">
                  <Money cents={math.limitCents} />
                </td>
              </tr>
              <tr>
                <th scope="row">Covered amount (lesser of loss and limit)</th>
                <td className="num">
                  <Money cents={math.cappedCents} />
                </td>
              </tr>
              <tr>
                <th scope="row">Less deductible</th>
                <td className="num">{math.deductibleCents === undefined ? "—" : <>−<Money cents={math.deductibleCents} /></>}</td>
              </tr>
              <tr className="is-total">
                <th scope="row">Recommended payout</th>
                <td className="num">
                  <Money cents={math.recommendedPayoutCents} />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        {math.differs &&
          (claim.intake?.claimant.role === "third_party" && v.covered ? (
            <p className="small muted">
              No first-party amount is payable: the claimant is a third party. The arithmetic above (<Money cents={math.computedPayoutCents} />) is the insured&apos;s
              own coverage, shown for reference. A third-party claim is decided under the insured&apos;s liability coverage once liability is established; this proof of
              concept models first-party coverage only.
            </p>
          ) : (
            <p className="small muted">
              The recommendation differs from the arithmetic above (<Money cents={math.computedPayoutCents} />) because coverage was not confirmed for this loss; a
              non-covered claim pays $0.
            </p>
          ))}
      </div>

      <div className="stack-sm">
        <h3 className="section-title">Exclusions triggered</h3>
        {v.exclusionsTriggered.length === 0 ? (
          <p className="small muted">No policy exclusions apply.</p>
        ) : (
          <ul className="plain-list">
            {v.exclusionsTriggered.map((e) => (
              <li key={e.provision}>
                <strong>{e.provision}</strong>
                <span className="fact-sub">{e.reason}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="stack-sm">
        <h3 className="section-title">Document checks</h3>
        {v.documentChecks.length === 0 ? (
          <p className="small muted">No document checks recorded.</p>
        ) : (
          <ul className="check-list">
            {v.documentChecks.map((d) => (
              <li key={d.check}>
                <span className={`check-mark ${d.passed ? "check-pass" : "check-fail"}`} aria-label={d.passed ? "Passed" : "Failed"} role="img">
                  {d.passed ? "✓" : "✗"}
                </span>
                <span>
                  <strong>{d.check}</strong>
                  <span className="fact-sub">{d.detail}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="stack-sm">
        <div className="row-between">
          <h3 className="section-title">Fraud signals</h3>
          <span className="small">
            Fraud score <strong className="tabular">{fraud.toFixed(2)}</strong>
          </span>
        </div>
        <div className="bar-track" role="img" aria-label={`Fraud score ${fraud.toFixed(2)} of 1`}>
          <div className={`bar-fill tone-${fraudTone(fraud)}`} style={{ width: `${fraud * 100}%` }} />
        </div>
        {v.fraudSignals.length === 0 ? (
          <p className="small muted">No fraud signals detected.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Signal</th>
                  <th scope="col">Severity</th>
                  <th scope="col">Detail</th>
                </tr>
              </thead>
              <tbody>
                {v.fraudSignals.map((s) => (
                  <tr key={s.code}>
                    <td className="mono nowrap">{s.code}</td>
                    <td>
                      <SeverityBadge severity={s.severity} />
                    </td>
                    <td>{s.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
