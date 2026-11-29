/**
 * CharterCanvas — a dependency-free SVG renderer of the Process Charter (server-safe: no hooks, no client JS).
 *
 * Swimlanes (one band per lane present), nodes in run order left-to-right, edges as smooth curves with
 * arrowheads and guard labels. With an `overlay` (buildCharterOverlay) it becomes a claim's execution view:
 * nodes tinted by step status (plus a glyph, so status never relies on colour alone), the traversed
 * path highlighted, and deviation counts badged on nodes. Colours come from the theme's CSS variables,
 * so the canvas follows light/dark mode automatically.
 */
import type { CharterOverlay } from "@/agents/assayer";
import type { ConformanceDeviation, ExecutionMode, ProcessCharter, StepId, StepStatus } from "@/core/types";
import { laneClass } from "@/lib/claims-view";
import { titleCase } from "@/lib/format";
import { computeCharterLayout, GEOMETRY, type NodeBox, wrapText } from "./layout";

type OverlayStatus = StepStatus | "not_reached";
type NodeVisual = "completed" | "active" | "failed" | "skipped" | "idle";

const VISUAL: Record<OverlayStatus, NodeVisual> = {
  completed: "completed",
  running: "active",
  waiting: "active",
  failed: "failed",
  skipped: "skipped",
  pending: "idle",
  not_reached: "idle",
};

const STATUS_LABEL: Record<OverlayStatus, string> = {
  completed: "Completed",
  running: "Running",
  waiting: "Waiting",
  failed: "Failed",
  skipped: "Skipped",
  pending: "Pending",
  not_reached: "Not reached",
};

const MODE_LABEL: Record<ExecutionMode, string> = { llm: "LLM", simulated: "Simulated", mock: "Mock", live: "Live", human: "Human", system: "System" };

/** 10×10 glyphs drawn with strokes — the non-colour cue for each node status. */
const STATUS_GLYPH: Record<NodeVisual, string> = {
  completed: "M1.5,5.5 L4,8 L8.5,2",
  failed: "M2,2 L8,8 M8,2 L2,8",
  active: "M3.5,2 V8 M6.5,2 V8",
  skipped: "M1,5 H7.5 M5,2.5 L8,5 L5,7.5",
  idle: "M5,2 A3,3 0 1 1 4.99,2",
};

const SHIELD_GLYPH = "M4.5,0.6 L8.4,2 V4.8 C8.4,7 6.7,8.6 4.5,9.4 C2.3,8.6 0.6,7 0.6,4.8 V2 Z";

const SEVERITY_RANK: Record<ConformanceDeviation["severity"], number> = { info: 0, warning: 1, critical: 2 };

export interface CharterCanvasProps {
  charter: ProcessCharter;
  /** Execution overlay for one claim (buildCharterOverlay); omit for the plain governed charter. */
  overlay?: CharterOverlay;
  /** Column order (pass STEP_ORDER); defaults to the charter's node order. */
  order?: readonly StepId[];
  /** Display names for agent ids (e.g. from the agent roster). */
  agentNames?: Readonly<Record<string, string>>;
  /** Unique prefix for SVG ids when several canvases share a page. */
  idPrefix?: string;
  /** Accessible title; defaults to the charter name and version. */
  title?: string;
  showLegend?: boolean;
}

interface NodeView {
  box: NodeBox;
  status?: OverlayStatus;
  visual?: NodeVisual;
  deviations: ConformanceDeviation[];
  mode?: ExecutionMode;
  agentName: string;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const edgeKey = (from: StepId, to: StepId) => `${from}→${to}`;

function worstSeverity(deviations: ConformanceDeviation[]): ConformanceDeviation["severity"] {
  return deviations.reduce<ConformanceDeviation["severity"]>((worst, d) => (SEVERITY_RANK[d.severity] > SEVERITY_RANK[worst] ? d.severity : worst), "info");
}

function agentDisplayName(agent: string, names: Readonly<Record<string, string>> | undefined): string {
  if (agent === "human") return "Human reviewer";
  return names?.[agent] ?? titleCase(agent);
}

function describeNode(v: NodeView): string {
  const n = v.box.node;
  const parts = [`${n.label} — ${n.lane} lane`, v.agentName, plural(n.controls.length, "control")];
  if (v.status) parts.push(`status ${STATUS_LABEL[v.status].toLowerCase()}`);
  if (v.mode) parts.push(`mode ${MODE_LABEL[v.mode]}`);
  if (v.deviations.length > 0) parts.push(`${plural(v.deviations.length, "deviation")}: ${v.deviations.map((d) => d.detail).join("; ")}`);
  return parts.join(", ");
}

function describeCharter(charter: ProcessCharter, views: NodeView[], laneCount: number, overlay: CharterOverlay | undefined): string {
  const label = (id: StepId) => charter.nodes.find((n) => n.id === id)?.label ?? id;
  const steps = views.map((v, i) => `${i + 1}. ${describeNode(v)}`).join(". ");
  const guards = charter.edges
    .filter((e) => e.condition)
    .map((e) => `${label(e.from)} to ${label(e.to)} when ${e.condition}`)
    .join("; ");
  const traversed = overlay ? overlay.edges.filter((e) => e.traversed).length : 0;
  return [
    `${charter.name} version ${charter.version}: ${plural(views.length, "step")} across ${plural(laneCount, "lane")}.`,
    steps ? `${steps}.` : "",
    guards ? `Conditional flows: ${guards}.` : "",
    overlay ? `${plural(traversed, "flow")} traversed by this claim.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export function CharterCanvas({ charter, overlay, order, agentNames, idPrefix = "charter", title, showLegend = true }: CharterCanvasProps) {
  const layout = computeCharterLayout(charter, order ?? charter.nodes.map((n) => n.id));
  const overlayNodes = new Map((overlay?.nodes ?? []).map((n) => [n.id, n]));
  const traversed = new Set((overlay?.edges ?? []).filter((e) => e.traversed).map((e) => edgeKey(e.from, e.to)));

  const views: NodeView[] = layout.nodes.map((box) => {
    const o = overlayNodes.get(box.node.id);
    const status: OverlayStatus | undefined = overlay ? (o?.status ?? "not_reached") : undefined;
    return {
      box,
      status,
      visual: status ? VISUAL[status] : undefined,
      deviations: o?.deviations ?? [],
      mode: o?.mode,
      agentName: agentDisplayName(box.node.agent, agentNames),
    };
  });

  const titleId = `${idPrefix}-title`;
  const descId = `${idPrefix}-desc`;
  const arrowId = `${idPrefix}-arrow`;
  const arrowActiveId = `${idPrefix}-arrow-active`;
  const { padding, laneLabelWidth } = GEOMETRY;
  const innerRight = layout.width - padding;

  return (
    <figure className="mc-figure">
      <style href="meridian-charter-canvas" precedence="default">
        {CHARTER_CANVAS_CSS}
      </style>
      <div className="mc-scroll">
        <svg
          className="mc-svg"
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          role="img"
          aria-labelledby={`${titleId} ${descId}`}
          preserveAspectRatio="xMinYMin meet"
        >
          <title id={titleId}>{title ?? `${charter.name} (v${charter.version})`}</title>
          <desc id={descId}>{describeCharter(charter, views, layout.lanes.length, overlay)}</desc>
          <defs>
            <marker id={arrowId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto">
              <path d="M0,0 L10,5 L0,10 z" className="mc-arrow" />
            </marker>
            <marker id={arrowActiveId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto">
              <path d="M0,0 L10,5 L0,10 z" className="mc-arrow mc-arrow-active" />
            </marker>
          </defs>

          <g aria-hidden="true">
            {layout.lanes.map((lane) => {
              const lines = wrapText(lane.name, 15, 2);
              const firstY = lane.y + lane.height / 2 - ((lines.length - 1) * 13) / 2 + 4;
              return (
                <g key={lane.name} className={laneClass(lane.name)}>
                  <rect className={lane.index % 2 === 0 ? "mc-lane" : "mc-lane mc-lane-alt"} x={padding} y={lane.y} width={innerRight - padding} height={lane.height} />
                  <rect className="mc-lane-marker" x={padding + 3} y={lane.y + 12} width={3} height={lane.height - 24} rx={1.5} />
                  <text className="mc-lane-label">
                    {lines.map((line, i) => (
                      <tspan key={`${line}-${i}`} x={padding + 13} y={firstY + i * 13}>
                        {line}
                      </tspan>
                    ))}
                  </text>
                  {lane.index > 0 && <line className="mc-lane-sep" x1={padding} x2={innerRight} y1={lane.y} y2={lane.y} />}
                </g>
              );
            })}
            <line className="mc-lane-sep" x1={padding + laneLabelWidth - 4} x2={padding + laneLabelWidth - 4} y1={padding} y2={layout.height - padding} />
          </g>

          <g aria-hidden="true">
            {layout.edges.map((route) => {
              const isTraversed = traversed.has(edgeKey(route.edge.from, route.edge.to));
              const classes = ["mc-edge", route.edge.condition ? "mc-edge-conditional" : "", isTraversed ? "mc-edge-traversed" : overlay ? "mc-edge-dim" : ""]
                .filter(Boolean)
                .join(" ");
              return <path key={edgeKey(route.edge.from, route.edge.to)} className={classes} d={route.path} markerEnd={`url(#${isTraversed ? arrowActiveId : arrowId})`} />;
            })}
          </g>

          <g>
            {views.map((v) => (
              <CharterNodeCard key={v.box.node.id} view={v} />
            ))}
          </g>

          <g aria-hidden="true">
            {layout.edges.map((route) => {
              const label = route.label;
              if (!label) return null;
              const isTraversed = traversed.has(edgeKey(route.edge.from, route.edge.to));
              // Up to two lines keeps the pill (≤ 27px) inside the 18px node-free margins either side of a lane boundary.
              const lines = wrapText(label.text, 36, 2);
              const width = Math.round(Math.max(...lines.map((l) => l.length)) * 5.3 + 14);
              const height = lines.length === 1 ? 16 : 27;
              const cls = `mc-edge-label${isTraversed ? " mc-edge-label-active" : overlay ? " mc-edge-label-dim" : ""}`;
              return (
                <g key={`label-${edgeKey(route.edge.from, route.edge.to)}`} className={cls}>
                  <title>{label.text}</title>
                  <rect x={label.x - width / 2} y={label.y - height / 2} width={width} height={height} rx={4} />
                  <text textAnchor="middle">
                    {lines.map((line, i) => (
                      <tspan key={`${line}-${i}`} x={label.x} y={label.y + 3.5 + (i - (lines.length - 1) / 2) * 11}>
                        {line}
                      </tspan>
                    ))}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>
      </div>
      {showLegend && <CharterLegend withOverlay={overlay !== undefined} />}
    </figure>
  );
}

function CharterNodeCard({ view }: { view: NodeView }) {
  const { box, visual, deviations, mode } = view;
  const { node } = box;
  const padX = box.x + 8;
  const labelLines = wrapText(node.label, 13, 3);
  const labelTop = box.y + 16;
  const agentY = labelTop + (labelLines.length - 1) * 13.5 + 15;
  const footerY = box.y + box.height - 9;
  const shortAgent = view.agentName.replace(/\s+Agent$/i, "");
  const severity = deviations.length > 0 ? worstSeverity(deviations) : undefined;
  const description = describeNode(view);

  return (
    <g className={`mc-node${visual ? ` mc-st-${visual}` : ""}`} aria-label={description}>
      <title>{description}</title>
      <rect className="mc-node-box" x={box.x} y={box.y} width={box.width} height={box.height} rx={4} />
      <text className="mc-node-label">
        {labelLines.map((line, i) => (
          <tspan key={`${line}-${i}`} x={padX} y={labelTop + i * 13.5}>
            {line}
          </tspan>
        ))}
      </text>
      <text className="mc-node-agent" x={padX} y={agentY}>
        {wrapText(shortAgent, 16, 1)[0] ?? ""}
      </text>
      <path className="mc-shield" d={SHIELD_GLYPH} transform={`translate(${padX} ${footerY - 8})`} />
      <text className="mc-node-meta" x={padX + 12} y={footerY}>
        {node.controls.length}
        {mode ? ` · ${MODE_LABEL[mode]}` : ""}
      </text>
      {visual && <path className={`mc-glyph mc-glyph-${visual}`} d={STATUS_GLYPH[visual]} transform={`translate(${box.x + box.width - 17} ${footerY - 8.5})`} />}
      {severity && (
        <g className={`mc-dev mc-dev-${severity}`}>
          <circle cx={box.x + box.width - 3} cy={box.y + 3} r={9.5} />
          <text x={box.x + box.width - 3} y={box.y + 6.5} textAnchor="middle">
            {deviations.length > 99 ? "99+" : deviations.length}
          </text>
        </g>
      )}
    </g>
  );
}

type LegendKind = NodeVisual | "plain" | "edge" | "edge-conditional" | "edge-traversed" | "deviation" | "controls";

function LegendSwatch({ kind }: { kind: LegendKind }) {
  if (kind === "edge" || kind === "edge-conditional" || kind === "edge-traversed") {
    const cls = kind === "edge-traversed" ? "mc-edge mc-edge-traversed" : kind === "edge-conditional" ? "mc-edge mc-edge-conditional" : "mc-edge";
    return (
      <svg className="mc-legend-swatch" viewBox="0 0 28 12" aria-hidden="true" focusable="false">
        <path className={cls} d="M1,6 L27,6" />
      </svg>
    );
  }
  if (kind === "deviation") {
    return (
      <svg className="mc-legend-swatch mc-legend-swatch-round" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
        <g className="mc-dev mc-dev-critical">
          <circle cx={10} cy={10} r={8.5} />
          <text x={10} y={13.5} textAnchor="middle">
            2
          </text>
        </g>
      </svg>
    );
  }
  if (kind === "controls") {
    return (
      <svg className="mc-legend-swatch mc-legend-swatch-round" viewBox="-1 -1 12 12" aria-hidden="true" focusable="false">
        <path className="mc-shield" d={SHIELD_GLYPH} />
      </svg>
    );
  }
  return (
    <svg className="mc-legend-swatch" viewBox="0 0 28 16" aria-hidden="true" focusable="false">
      <g className={`mc-node mc-st-${kind}`}>
        <rect className="mc-node-box" x={1} y={1} width={26} height={14} rx={4} />
        {kind !== "plain" && <path className={`mc-glyph mc-glyph-${kind}`} d={STATUS_GLYPH[kind]} transform="translate(9 3)" />}
      </g>
    </svg>
  );
}

function CharterLegend({ withOverlay }: { withOverlay: boolean }) {
  const items: { kind: LegendKind; label: string }[] = withOverlay
    ? [
        { kind: "completed", label: "Completed" },
        { kind: "active", label: "Waiting / running" },
        { kind: "failed", label: "Failed" },
        { kind: "skipped", label: "Skipped" },
        { kind: "idle", label: "Not reached" },
        { kind: "edge-traversed", label: "Traversed flow" },
        { kind: "edge", label: "Flow not taken" },
        { kind: "deviation", label: "Conformance deviations (count)" },
        { kind: "controls", label: "Controls on the step · execution mode" },
      ]
    : [
        { kind: "plain", label: "Step — owning agent" },
        { kind: "controls", label: "Controls on the step" },
        { kind: "edge", label: "Sequence flow" },
        { kind: "edge-conditional", label: "Conditional flow (guard labelled)" },
      ];
  return (
    <figcaption>
      <ul className="mc-legend" aria-label="Charter legend">
        {items.map((item) => (
          <li key={item.kind}>
            <LegendSwatch kind={item.kind} />
            <span>{item.label}</span>
          </li>
        ))}
      </ul>
    </figcaption>
  );
}

const CHARTER_CANVAS_CSS = `
.mc-figure { margin: 0; display: grid; gap: 10px; min-width: 0; }
.mc-scroll { overflow-x: auto; -webkit-overflow-scrolling: touch; border: 1px solid var(--border); border-radius: var(--radius, 10px); background: var(--panel); }
.mc-svg { display: block; width: 100%; min-width: 1000px; height: auto; font-family: var(--font-sans, system-ui, sans-serif); }
.mc-lane { fill: var(--panel); }
.mc-lane-alt { fill: var(--panel-2); }
.mc-lane-sep { stroke: var(--border); stroke-width: 1; }
.mc-lane-marker { fill: var(--lane-color, var(--border-strong)); }
.mc-lane-label { fill: var(--text-muted); font-size: 10.5px; font-weight: 650; letter-spacing: 0.02em; }
.mc-edge { fill: none; stroke: var(--text-muted); stroke-width: 1.5; opacity: 0.75; }
.mc-edge-conditional { stroke-dasharray: 5 4; }
.mc-edge-traversed { stroke: var(--accent); stroke-width: 2.5; opacity: 1; stroke-dasharray: none; }
.mc-edge-dim { opacity: 0.3; }
.mc-arrow { fill: var(--text-muted); }
.mc-arrow-active { fill: var(--accent); }
.mc-edge-label rect { fill: var(--panel); stroke: var(--border); stroke-width: 1; }
.mc-edge-label text { fill: var(--text-muted); font-size: 9.5px; font-weight: 500; }
.mc-edge-label-active rect { stroke: var(--accent); }
.mc-edge-label-active text { fill: var(--accent); font-weight: 650; }
.mc-edge-label-dim { opacity: 0.55; }
.mc-node-box { fill: var(--panel); stroke: var(--border-strong, var(--border)); stroke-width: 1.25; }
.mc-node-label { fill: var(--text); font-size: 12px; font-weight: 650; }
.mc-node-agent { fill: var(--text-muted); font-size: 10.5px; }
.mc-node-meta { fill: var(--text-muted); font-size: 10px; font-weight: 550; }
.mc-shield { fill: none; stroke: var(--text-muted); stroke-width: 1.1; stroke-linejoin: round; }
.mc-glyph { fill: none; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
.mc-st-completed .mc-node-box { stroke: var(--success); fill: color-mix(in srgb, var(--success) 11%, var(--panel)); }
.mc-st-active .mc-node-box { stroke: var(--warning); stroke-width: 2; fill: color-mix(in srgb, var(--warning) 14%, var(--panel)); }
.mc-st-failed .mc-node-box { stroke: var(--danger); stroke-width: 2; fill: color-mix(in srgb, var(--danger) 12%, var(--panel)); }
.mc-st-skipped .mc-node-box { stroke-dasharray: 4 3; fill: var(--panel-2); }
.mc-st-skipped { opacity: 0.8; }
.mc-st-idle { opacity: 0.5; }
.mc-st-plain .mc-node-box { stroke: var(--text-muted); }
.mc-glyph-completed { stroke: var(--success); }
.mc-glyph-active { stroke: var(--warning); }
.mc-glyph-failed { stroke: var(--danger); }
.mc-glyph-skipped, .mc-glyph-idle { stroke: var(--text-muted); }
.mc-dev circle { fill: var(--panel); stroke-width: 2; }
.mc-dev text { font-size: 10px; font-weight: 750; }
.mc-dev-critical circle { stroke: var(--danger); }
.mc-dev-critical text { fill: var(--danger); }
.mc-dev-warning circle { stroke: var(--warning); }
.mc-dev-warning text { fill: var(--warning); }
.mc-dev-info circle { stroke: var(--info); }
.mc-dev-info text { fill: var(--info); }
.mc-legend { display: flex; flex-wrap: wrap; gap: 6px 18px; list-style: none; margin: 0; padding: 0; font-size: 12px; color: var(--text-muted); }
.mc-legend li { display: inline-flex; align-items: center; gap: 6px; }
.mc-legend-swatch { width: 28px; height: 16px; flex: none; overflow: visible; }
.mc-legend-swatch-round { width: 16px; height: 16px; }
@media (forced-colors: active) {
  .mc-node-box, .mc-edge, .mc-shield, .mc-glyph { stroke: CanvasText; }
  .mc-edge-traversed { stroke: Highlight; }
}
`;
