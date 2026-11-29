/**
 * Assayer grades: every GradeReport on the claim (pre-decision routing grade and final grade),
 * newest first — overall score and letter, dimension bars, conformance deviations, routing decision
 * with its reasons, per-agent scores, recommendations and narrative.
 */
import type { GradeReport } from "@/core/types";
import { Badge, EmptyState, GradeBadge, ModeBadge, SeverityBadge } from "@/components/ui";
import { formatDateTime, titleCase } from "@/lib/format";
import { ClaimStyles } from "./ClaimStyles";
import { DimensionBars, scoreTone } from "./DimensionBars";

const STAGE_LABEL: Record<GradeReport["stage"], string> = { pre_decision: "Pre-decision grade", final: "Final grade" };

function GradeBlock({ grade, agentNames }: { grade: GradeReport; agentNames?: Readonly<Record<string, string>> }) {
  const routed = grade.routing.decision === "straight_through";
  return (
    <article className="grade-block stack" aria-label={`${STAGE_LABEL[grade.stage]} ${grade.letter}`}>
      <div className="row-between">
        <div className="row">
          <h3 className="card-title">{STAGE_LABEL[grade.stage]}</h3>
          <GradeBadge letter={grade.letter} score={grade.overallScore} />
          <ModeBadge mode={grade.mode} />
        </div>
        <span className="small muted">
          {formatDateTime(grade.gradedAt)} · charter v{grade.charterVersion}
        </span>
      </div>

      <div className="grid-2">
        <div className="stack-sm">
          <h4 className="section-title">Dimensions</h4>
          <DimensionBars dimensions={grade.dimensions} />
        </div>
        <div className="stack">
          {grade.stage === "pre_decision" && (
            <div className={`callout ${routed ? "callout-success" : "callout-warning"}`}>
              <p className="callout-title">Routing: {routed ? "straight-through" : "human review"}</p>
              {grade.routing.reasons.length > 0 && (
                <ul className="plain-list">
                  {grade.routing.reasons.map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="stack-sm">
            <h4 className="section-title">Deviations from the Process Charter ({grade.deviations.length})</h4>
            {grade.deviations.length === 0 ? (
              <p className="small muted">The execution trace conforms to the charter.</p>
            ) : (
              <ul className="check-list">
                {grade.deviations.map((d, i) => (
                  <li key={i}>
                    <span className="sev-chip">
                  <SeverityBadge severity={d.severity} />
                </span>
                    <span>
                      <strong>{titleCase(d.type)}</strong>
                      {d.step && <span className="muted"> · {titleCase(d.step)}</span>}
                      {d.control && <span className="mono"> {d.control}</span>}
                      <span className="fact-sub">{d.detail}</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {grade.agentScores.length > 0 && (
            <div className="stack-sm">
              <h4 className="section-title">Agent scores</h4>
              <ul className="check-list">
                {grade.agentScores.map((a) => (
                  <li key={a.agent}>
                    <span className="score-chip">
                      <Badge tone={scoreTone(a.score)}>
                        <span className="tabular">{Math.round(a.score)}</span>
                      </Badge>
                    </span>
                    <span>
                      <strong>{agentNames?.[a.agent] ?? titleCase(a.agent)}</strong>
                      {a.notes && <span className="fact-sub">{a.notes}</span>}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>

      {grade.recommendations.length > 0 && (
        <div className="stack-sm">
          <h4 className="section-title">Recommendations</h4>
          <ul className="plain-list">
            {grade.recommendations.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </div>
      )}
      {grade.narrative && (
        <div className="stack-sm">
          <h4 className="section-title">Narrative</h4>
          <p className="prose-text">{grade.narrative}</p>
        </div>
      )}
    </article>
  );
}

export function GradesPanel({ grades, agentNames }: { grades: GradeReport[]; agentNames?: Readonly<Record<string, string>> }) {
  if (grades.length === 0) {
    return <EmptyState title="Not graded yet">The assayer grades the run against the Process Charter before the decision and again at close.</EmptyState>;
  }
  const [latest, ...older] = [...grades].sort((a, b) => b.gradedAt.localeCompare(a.gradedAt));
  return (
    <div className="stack">
      <ClaimStyles />
      <GradeBlock grade={latest} agentNames={agentNames} />
      {older.map((g) => (
        <details key={g.id} className="grade-block grade-older">
          <summary>
            {STAGE_LABEL[g.stage]} <GradeBadge letter={g.letter} score={g.overallScore} />
            <span className="small muted">
              {formatDateTime(g.gradedAt)}
              {g.stage === "pre_decision" ? ` · routed ${g.routing.decision === "straight_through" ? "straight-through" : "to human review"}` : ""}
            </span>
          </summary>
          <GradeBlock grade={g} agentNames={agentNames} />
        </details>
      ))}
    </div>
  );
}
