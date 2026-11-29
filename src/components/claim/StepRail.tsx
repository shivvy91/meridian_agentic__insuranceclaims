/**
 * Horizontal run stepper: one card per workflow step with its owning agent, execution mode, status,
 * duration and summary. Wraps into rows on narrow screens (grid auto-fill).
 */
import type { StepId, StepState, StepStatus } from "@/core/types";
import { Badge, type BadgeTone, ModeBadge } from "@/components/ui";
import { formatDuration, titleCase } from "@/lib/format";
import { ClaimStyles } from "./ClaimStyles";
import { currentStepId } from "./claim-view";

const STATUS_TONE: Record<StepStatus, BadgeTone> = {
  pending: "neutral",
  running: "info",
  waiting: "warning",
  completed: "success",
  skipped: "neutral",
  failed: "danger",
};

export interface StepRailProps {
  steps: StepState[];
  /** Charter node labels keyed by step id (falls back to a title-cased id). */
  labels?: Partial<Record<StepId, string>>;
  /** Agent display names keyed by agent id. */
  agentNames?: Readonly<Record<string, string>>;
}

export function StepRail({ steps, labels, agentNames }: StepRailProps) {
  const current = currentStepId(steps);
  return (
    <>
      <ClaimStyles />
      <ol className="sr-rail" aria-label="Workflow run">
        {steps.map((step, i) => {
          const label = labels?.[step.id] ?? titleCase(step.id);
          const agent = step.agent === "human" ? "Human reviewer" : (agentNames?.[step.agent] ?? titleCase(step.agent));
          const duration = formatDuration(step.startedAt, step.endedAt);
          const isCurrent = step.id === current && step.status !== "pending";
          return (
            <li key={step.id} className={`sr-step sr-${step.status}`} aria-current={isCurrent ? "step" : undefined}>
              <div className="sr-head">
                <span className="sr-index" aria-hidden="true">
                  {i + 1}
                </span>
                <span className="sr-label">{label}</span>
              </div>
              <span className="small muted">{agent}</span>
              <div className="row row-tight">
                <Badge tone={STATUS_TONE[step.status]}>{titleCase(step.status)}</Badge>
                {step.mode && <ModeBadge mode={step.mode} />}
              </div>
              {(step.startedAt || step.attempts > 1) && (
                <span className="small muted tabular">
                  {step.endedAt ? duration : step.startedAt ? "In progress" : ""}
                  {step.attempts > 1 ? ` · ${step.attempts} attempts` : ""}
                </span>
              )}
              {step.summary && (
                <p className="sr-summary small" title={step.summary}>
                  {step.summary}
                </p>
              )}
              {step.error && <p className="sr-error small">{step.error}</p>}
            </li>
          );
        })}
      </ol>
    </>
  );
}
