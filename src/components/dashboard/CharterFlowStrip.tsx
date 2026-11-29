import Link from "next/link";
import type { AgentDescriptor } from "@/core/agent";
import type { ProcessCharter } from "@/core/types";
import { agentName, laneClass } from "@/lib/claims-view";

/** The Process Charter as a compact horizontal flow: step number, label, owning agent, colored by lane. */
export function CharterFlowStrip({ charter, agents }: { charter: ProcessCharter; agents: AgentDescriptor[] }) {
  const lanes = [...new Set(charter.nodes.map((n) => n.lane))];
  return (
    <div className="stack-sm">
      <ol className="flow-strip" aria-label={`${charter.name}, version ${charter.version}: ${charter.nodes.length} steps`}>
        {charter.nodes.map((node, i) => (
          <li key={node.id} className={`flow-step ${laneClass(node.lane)}`}>
            <div className="flow-card" title={node.description}>
              <p className="flow-num">STEP {String(i + 1).padStart(2, "0")}</p>
              <p className="flow-label">{node.label}</p>
              <p className="flow-agent">{agentName(node.agent, agents)}</p>
              {node.controls.length > 0 && (
                <p className="flow-agent">
                  {node.controls.length} control{node.controls.length === 1 ? "" : "s"}
                </p>
              )}
            </div>
          </li>
        ))}
      </ol>
      <div className="row-between">
        <div className="lane-legend" aria-label="Lanes">
          {lanes.map((lane) => (
            <span key={lane} className={laneClass(lane)}>
              {lane}
            </span>
          ))}
        </div>
        <Link href="/charter" className="small">
          Open the Process Charter →
        </Link>
      </div>
    </div>
  );
}
