// Import the runtime first: it loads the agent registry, which must be the root of the agent import
// graph (see src/core/runtime.ts) before the assayer module below is evaluated.
import { getMeridian } from "@/core/runtime";
import { STEP_ORDER } from "@/agents/registry";
import { aggregateConformance } from "@/agents/assayer";
import type { Metadata } from "next";
import { Badge, Card, KpiTile, PageHeader } from "@/components/ui";
import { ConformanceHeatmap } from "@/components/charter/ConformanceHeatmap";
import { CalibrationLogTable } from "@/components/charter/CalibrationLogTable";
import { CharterCanvas } from "@/components/charter/CharterCanvas";
import { CharterChangelog } from "@/components/charter/CharterChangelog";
import { NodeDetails } from "@/components/charter/NodeDetails";
import { AmendmentList } from "@/components/charter/AmendmentList";
import { formatDateTime, formatPercent } from "@/lib/format";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Process Charter" };

export default async function AssayerPage() {
  const svc = getMeridian();
  const [charter, claims, decisions, proposals] = await Promise.all([svc.getCharter(), svc.listClaims(), svc.listCalibrations(), svc.listAmendments()]);
  const agentNames: Record<string, string> = Object.fromEntries(svc.agents().map((a) => [a.id, a.name]));
  const conformance = aggregateConformance(claims, charter);
  const controlCount = charter.nodes.reduce((sum, n) => sum + n.controls.length, 0);
  const openProposals = proposals.filter((p) => p.status === "proposed").length;
  const agreed = decisions.filter((d) => d.agreed).length;
  const totalDeviations = conformance.reduce((sum, r) => sum + r.deviations, 0);

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Governance · Assayer"
        title={charter.name}
        subtitle={charter.description}
        actions={
          <span className="row row-tight">
            <Badge tone="accent" keepCase>v{charter.version}</Badge>
            <span className="small muted">Updated {formatDateTime(charter.updatedAt)}</span>
          </span>
        }
      />

      <div className="kpi-grid" role="list" aria-label="Process Charter summary">
        <div role="listitem">
          <KpiTile label="Charter version" value={`v${charter.version}`} hint={`${charter.changelog.length} changelog entr${charter.changelog.length === 1 ? "y" : "ies"}`} tone="accent" />
        </div>
        <div role="listitem">
          <KpiTile label="Steps · controls" value={`${charter.nodes.length} · ${controlCount}`} hint={`${charter.edges.length} flows`} />
        </div>
        <div role="listitem">
          <KpiTile label="Claims replayed" value={claims.length} hint={`${totalDeviations} deviation${totalDeviations === 1 ? "" : "s"} found`} tone={totalDeviations > 0 ? "warning" : "success"} />
        </div>
        <div role="listitem">
          <KpiTile
            label="Human–agent agreement"
            value={decisions.length === 0 ? "—" : formatPercent(agreed / decisions.length)}
            hint={`${agreed} of ${decisions.length} decision${decisions.length === 1 ? "" : "s"}`}
            tone="info"
          />
        </div>
        <div role="listitem">
          <KpiTile label="Open amendments" value={openProposals} hint="awaiting governance" tone={openProposals > 0 ? "warning" : undefined} />
        </div>
      </div>

      <Card id="charter" title="Process Charter" subtitle="Swimlanes by owning function; each run is replayed against this governed process.">
        <CharterCanvas charter={charter} order={STEP_ORDER} agentNames={agentNames} idPrefix="governed-charter" />
      </Card>

      <section className="stack-sm" aria-labelledby="steps-title">
        <h2 className="section-title" id="steps-title">
          Step specifications &amp; controls
        </h2>
        <NodeDetails charter={charter} order={STEP_ORDER} agentNames={agentNames} />
      </section>

      <Card id="conformance" title="Conformance heatmap" subtitle="Executions, deviations and cycle time per step across every claim">
        <ConformanceHeatmap rows={conformance} charter={charter} claimCount={claims.length} />
      </Card>

      <Card id="calibrations" title="Calibration Log" subtitle="Agent recommendation vs. human decision — disagreements feed charter amendments">
        <CalibrationLogTable entries={decisions} />
      </Card>

      <section className="stack-sm" aria-labelledby="proposals-title">
        <h2 className="section-title" id="proposals-title">
          Charter amendments ({openProposals} open)
        </h2>
        <AmendmentList proposals={proposals} charter={charter} />
      </section>

      <Card id="changelog" title="Changelog" subtitle={`Current version v${charter.version}`}>
        <CharterChangelog charter={charter} />
      </Card>
    </div>
  );
}
