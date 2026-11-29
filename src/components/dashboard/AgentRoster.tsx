import type { AgentDescriptor } from "@/core/agent";
import type { IntegrationStatus, ProcessCharter, StepId } from "@/core/types";
import { Badge, ModeBadge, type BadgeTone } from "@/components/ui";
import { agentModes, agentMonogram } from "@/lib/claims-view";
import { titleCase } from "@/lib/format";

const KIND_META: Record<AgentDescriptor["kind"], { label: string; tone: BadgeTone }> = {
  ai: { label: "AI agent", tone: "accent" },
  integration: { label: "Integration agent", tone: "success" },
  governance: { label: "Governance agent", tone: "info" },
};

function stepLabel(charter: ProcessCharter, step: StepId): string {
  return charter.nodes.find((n) => n.id === step)?.label ?? titleCase(step);
}

/** One card per agent: kind, role, how it is running right now (llm/simulated, live/mock), and its Process Charter steps. */
export function AgentRoster({ agents, statuses, charter }: { agents: AgentDescriptor[]; statuses: IntegrationStatus[]; charter: ProcessCharter }) {
  return (
    <div className="agent-grid">
      {agents.map((agent) => {
        const kind = KIND_META[agent.kind];
        const modes = agentModes(agent.id, statuses);
        return (
          <article key={agent.id} className={`agent-card agent-kind-${agent.kind}`} aria-labelledby={`agent-${agent.id}`}>
            <div className="agent-head">
              <span className="agent-avatar" aria-hidden="true">
                {agentMonogram(agent)}
              </span>
              <div className="agent-head-text">
                <h3 className="agent-name" id={`agent-${agent.id}`}>
                  {agent.name}
                </h3>
                <p className="agent-role">{agent.role}</p>
              </div>
            </div>
            <div className="row row-tight">
              <Badge tone={kind.tone}>{kind.label}</Badge>
              {modes.map((m) => (
                <span key={m.source} className="row row-tight" title={m.source}>
                  <ModeBadge mode={m.mode} />
                  {modes.length > 1 && <span className="small muted">{m.source.split(" ")[0]}</span>}
                </span>
              ))}
            </div>
            <p className="agent-desc">{agent.description}</p>
            <div className="row row-tight">
              {agent.steps.length > 0 ? (
                agent.steps.map((s) => (
                  <span key={s} className="pill small">
                    {stepLabel(charter, s)}
                  </span>
                ))
              ) : (
                <span className="small muted">Platform operations (outside the claim run)</span>
              )}
            </div>
            <p className="small muted">{agent.tools.join(" · ")}</p>
          </article>
        );
      })}
    </div>
  );
}
