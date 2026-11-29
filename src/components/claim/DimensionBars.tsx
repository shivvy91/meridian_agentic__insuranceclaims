/**
 * The assayer's six weighted grade dimensions as labelled score bars with their findings.
 */
import type { GradeDimension } from "@/core/types";
import { formatPercent } from "@/lib/format";
import { ClaimStyles } from "./ClaimStyles";

export function scoreTone(score: number): "success" | "warning" | "danger" {
  return score >= 85 ? "success" : score >= 70 ? "warning" : "danger";
}

export function DimensionBars({ dimensions }: { dimensions: GradeDimension[] }) {
  return (
    <>
      <ClaimStyles />
      <ul className="db-list">
        {dimensions.map((d) => {
          const score = Math.min(100, Math.max(0, d.score));
          return (
            <li key={d.key}>
              <div className="db-head">
                <span>
                  {d.label} <span className="muted small">· weight {formatPercent(d.weight)}</span>
                </span>
                <span className="db-score">{Math.round(score)}</span>
              </div>
              <div className="bar-track" role="img" aria-label={`${d.label}: ${Math.round(score)} of 100`}>
                <div className={`bar-fill tone-${scoreTone(score)}`} style={{ width: `${score}%` }} />
              </div>
              {d.findings.length > 0 && (
                <ul className="db-findings">
                  {d.findings.map((f, i) => (
                    <li key={`${d.key}-${i}`}>{f}</li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}
