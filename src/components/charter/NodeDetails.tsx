/**
 * One card per Process Charter step: lane, owning agent, target cycle time, description, and its controls
 * (kind + regulatory reference) — the governed specification each run is graded against.
 */
import type { CharterControl, ProcessCharter, StepId } from "@/core/types";
import { Badge, type BadgeTone, Card, Mono } from "@/components/ui";
import { laneClass } from "@/lib/claims-view";
import { titleCase } from "@/lib/format";
import { formatMinutes } from "./governance-view";
import { CharterStyles } from "./CharterStyles";

const CONTROL_TONE: Record<CharterControl["kind"], BadgeTone> = {
  precondition: "info",
  sla: "warning",
  four_eyes: "accent",
  evidence: "neutral",
  segregation_of_duties: "danger",
};

export function NodeDetails({ charter, order, agentNames }: { charter: ProcessCharter; order?: readonly StepId[]; agentNames?: Readonly<Record<string, string>> }) {
  const rank = (id: StepId) => {
    const i = order?.indexOf(id) ?? -1;
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  const nodes = [...charter.nodes].sort((a, b) => rank(a.id) - rank(b.id));
  return (
    <div className="grid-3">
      <CharterStyles />
      {nodes.map((node, i) => (
        <Card
          key={node.id}
          id={`node-${node.id}`}
          className={`node-card ${laneClass(node.lane)}`}
          title={`${i + 1}. ${node.label}`}
          subtitle={
            <span className="node-meta">
              <span>{node.lane}</span>
              <span>{node.agent === "human" ? "Human reviewer" : (agentNames?.[node.agent] ?? titleCase(node.agent))}</span>
              <span>Target {formatMinutes(node.expectedDurationMins)}</span>
            </span>
          }
        >
          <div className="stack-sm">
            <p className="node-desc">{node.description}</p>
            {node.controls.length === 0 ? (
              <p className="small muted">No controls on this step.</p>
            ) : (
              <ul className="ctrl-list" aria-label={`Controls on ${node.label}`}>
                {node.controls.map((c) => (
                  <li key={c.id} className="ctrl-item">
                    <div className="ctrl-head">
                      <Mono>{c.id}</Mono>
                      <Badge tone={CONTROL_TONE[c.kind] ?? "neutral"}>{titleCase(c.kind)}</Badge>
                      {c.regulatoryRef && <Badge tone="accent">{c.regulatoryRef}</Badge>}
                    </div>
                    <span>{c.description}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Card>
      ))}
    </div>
  );
}
