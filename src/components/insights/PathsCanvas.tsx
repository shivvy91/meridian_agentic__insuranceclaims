/**
 * PathsCanvas — the directly-follows overlay on the charter's swimlanes (server component, no client JS).
 *
 * Reuses the charter diagram's geometry (computeCharterLayout, roundedPath, GEOMETRY) so a step sits where it sits
 * on the Process Charter page. Three kinds of flow, each with a cue that does not depend on colour:
 *   - declared and taken: a solid line whose width grows with the count, labelled with the number of traversals;
 *   - declared, never taken: a thin dotted line labelled 0;
 *   - observed but not declared by the charter: a dashed arc labelled "! n", routed through the node-free margins.
 * The same information follows as a table (the text equivalent), so nothing is available only in the drawing.
 */
import type { FlowEdge, PathsReport, ProcessCharter, StepId } from "@/core/types";
import { EmptyState } from "@/components/ui";
import { computeCharterLayout, GEOMETRY, roundedPath, wrapText, type NodeBox } from "@/components/charter/layout";
import { stepTallies } from "@/insights/paths";
import { laneClass } from "@/lib/claims-view";
import { InsightStyles } from "./InsightStyles";

export interface PathsCanvasProps {
  charter: ProcessCharter;
  report: PathsReport;
  /** Column order (pass STEP_ORDER); defaults to the charter's node order. */
  order?: readonly StepId[];
  /** Unique prefix for SVG ids when several canvases share a page. */
  idPrefix?: string;
}

type FlowKind = "taken" | "idle" | "undeclared";

interface Point {
  x: number;
  y: number;
}

const pairKey = (from: string, to: string) => `${from}→${to}`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const round = (n: number) => Math.round(n * 10) / 10;

const GUTTER = (GEOMETRY.columnWidth - GEOMETRY.nodeWidth) / 2;
/** Boundary i sits above lane i (the same rule the charter layout uses). */
const boundaryY = (i: number) => GEOMETRY.padding + i * GEOMETRY.laneHeight;

/**
 * Where a declared flow's count goes: the node-free spot the charter diagram uses for an edge label (above the two
 * cards for a same-lane neighbour, on the nearest lane boundary otherwise).
 */
function declaredAnchor(from: NodeBox, to: NodeBox): Point {
  const start = { x: from.x + from.width, y: from.y + from.height / 2 };
  const end = { x: to.x, y: to.y + to.height / 2 };
  if (to.column - from.column === 1) {
    const x = (start.x + end.x) / 2;
    if (from.laneIndex === to.laneIndex) return { x, y: from.y - 9 };
    const lo = Math.min(from.laneIndex, to.laneIndex) + 1;
    const hi = Math.max(from.laneIndex, to.laneIndex);
    const mid = (start.y + end.y) / 2;
    let best = boundaryY(lo);
    for (let i = lo; i <= hi; i++) if (Math.abs(boundaryY(i) - mid) < Math.abs(best - mid)) best = boundaryY(i);
    return { x, y: best };
  }
  const lane = boundaryY(to.laneIndex > from.laneIndex ? from.laneIndex + 1 : from.laneIndex);
  return { x: (start.x + GUTTER + end.x - GUTTER) / 2, y: lane };
}

/**
 * Route for a pair the charter does not declare. It leaves and enters the cards below their middle (declared flows
 * use the middle), runs inside the source lane's node-free margin, and turns in the gutters between columns, so it
 * never crosses a card. `slot` staggers parallel arcs. A step followed by itself is a small loop above its card.
 */
function undeclaredRoute(from: NodeBox, to: NodeBox, slot: number): { path: string; label: Point } {
  if (from.node.id === to.node.id) {
    const cx = from.x + from.width / 2;
    const top = from.y;
    return { path: `M${round(cx - 16)},${round(top)} C${round(cx - 16)},${round(top - 20)} ${round(cx + 16)},${round(top - 20)} ${round(cx + 16)},${round(top)}`, label: { x: cx + 34, y: top - 9 } };
  }
  const drop = 20;
  const start = { x: from.x + from.width, y: from.y + from.height / 2 + drop };
  const end = { x: to.x, y: to.y + to.height / 2 + drop };
  const down = to.laneIndex > from.laneIndex;
  const offset = 6 + (slot % 2) * 5;
  const runY = down ? boundaryY(from.laneIndex + 1) - offset : boundaryY(from.laneIndex) + offset;
  const gx1 = start.x + GUTTER - 3;
  const gx2 = end.x - GUTTER + 3;
  const points = [start, { x: gx1, y: start.y }, { x: gx1, y: runY }, { x: gx2, y: runY }, { x: gx2, y: end.y }, end];
  return { path: roundedPath(points, 5), label: { x: (gx1 + gx2) / 2, y: runY } };
}

function CountPill({ at, text, kind, title }: { at: Point; text: string; kind: FlowKind; title: string }) {
  const width = Math.round(text.length * 6.2 + 10);
  return (
    <g className={`pc-count pc-count-${kind}`}>
      <title>{title}</title>
      {/* An opaque base: the tint on top is translucent in the dark theme, and the arc behind it would strike through the count. */}
      <rect className="pc-count-base" x={round(at.x - width / 2)} y={round(at.y - 7.5)} width={width} height={15} rx={4} />
      <rect x={round(at.x - width / 2)} y={round(at.y - 7.5)} width={width} height={15} rx={4} />
      <text x={round(at.x)} y={round(at.y + 3.5)} textAnchor="middle">
        {text}
      </text>
    </g>
  );
}

const KIND_TEXT: Record<FlowKind, string> = {
  taken: "Declared, taken",
  idle: "Declared, never taken",
  undeclared: "Observed, not declared by the charter",
};

function LegendLine({ kind }: { kind: FlowKind }) {
  return (
    <svg className="pc-legend-swatch" viewBox="0 0 34 12" aria-hidden="true" focusable="false">
      <path className={`pc-edge pc-edge-${kind}`} d="M1,6 L33,6" />
    </svg>
  );
}

export function PathsCanvas({ charter, report, order, idPrefix = "paths" }: PathsCanvasProps) {
  if (charter.nodes.length === 0) return <EmptyState title="No charter steps to draw" />;
  const layout = computeCharterLayout(charter, order ?? charter.nodes.map((n) => n.id));
  const boxes = new Map(layout.nodes.map((b) => [b.node.id as string, b]));
  const labelOf = (id: string) => charter.nodes.find((n) => n.id === id)?.label ?? id;
  const counts = new Map(report.edges.map((e) => [pairKey(e.from, e.to), e.count]));
  const maxCount = Math.max(1, ...report.edges.map((e) => e.count));
  const tallies = stepTallies(report);
  const undeclared = report.edges.filter((e) => !e.declared);
  const taken = charter.edges.filter((e) => (counts.get(pairKey(e.from, e.to)) ?? 0) > 0).length;
  const idle = charter.edges.length - taken;

  const titleId = `${idPrefix}-title`;
  const descId = `${idPrefix}-desc`;
  const arrow = (kind: FlowKind) => `${idPrefix}-arrow-${kind}`;
  const { padding, laneLabelWidth } = GEOMETRY;
  const innerRight = layout.width - padding;

  const rows: { edge: Pick<FlowEdge, "from" | "to">; count: number; kind: FlowKind; guard?: string }[] = [
    ...charter.edges.map((e) => {
      const count = counts.get(pairKey(e.from, e.to)) ?? 0;
      return { edge: e, count, kind: (count > 0 ? "taken" : "idle") as FlowKind, guard: e.condition };
    }),
    ...undeclared.map((e) => ({ edge: e, count: e.count, kind: "undeclared" as FlowKind })),
  ];

  return (
    <figure className="pc-figure">
      <style href="meridian-insights-paths-canvas" precedence="default">
        {PATHS_CANVAS_CSS}
      </style>
      <InsightStyles />
      <div className="pc-scroll">
        <svg className="pc-svg" viewBox={`0 0 ${layout.width} ${layout.height}`} role="img" aria-labelledby={`${titleId} ${descId}`} preserveAspectRatio="xMinYMin meet">
          <title id={titleId}>{`Directly-follows overlay on ${charter.name} (v${charter.version})`}</title>
          <desc id={descId}>
            {`${plural(report.caseCount, "claim")}. ${taken} of ${charter.edges.length} declared flows were taken, ${idle} never taken, and ${plural(undeclared.length, "observed pair")} ` +
              `${undeclared.length === 1 ? "is" : "are"} not declared by the charter. The table after the diagram lists every flow with its count.`}
          </desc>
          <defs>
            {(["taken", "idle", "undeclared"] as const).map((kind) => (
              <marker key={kind} id={arrow(kind)} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto">
                <path d="M0,0 L10,5 L0,10 z" className={`pc-arrow pc-arrow-${kind}`} />
              </marker>
            ))}
          </defs>

          <g aria-hidden="true">
            {layout.lanes.map((lane) => {
              const lines = wrapText(lane.name, 15, 2);
              const firstY = lane.y + lane.height / 2 - ((lines.length - 1) * 13) / 2 + 4;
              return (
                <g key={lane.name} className={laneClass(lane.name)}>
                  <rect className={lane.index % 2 === 0 ? "pc-lane" : "pc-lane pc-lane-alt"} x={padding} y={lane.y} width={innerRight - padding} height={lane.height} />
                  <rect className="pc-lane-marker" x={padding + 3} y={lane.y + 12} width={3} height={lane.height - 24} rx={1.5} />
                  <text className="pc-lane-label">
                    {lines.map((line, i) => (
                      <tspan key={`${line}-${i}`} x={padding + 13} y={firstY + i * 13}>
                        {line}
                      </tspan>
                    ))}
                  </text>
                  {lane.index > 0 && <line className="pc-lane-sep" x1={padding} x2={innerRight} y1={lane.y} y2={lane.y} />}
                </g>
              );
            })}
            <line className="pc-lane-sep" x1={padding + laneLabelWidth - 4} x2={padding + laneLabelWidth - 4} y1={padding} y2={layout.height - padding} />
          </g>

          <g aria-hidden="true">
            {layout.edges.map((route) => {
              const count = counts.get(pairKey(route.edge.from, route.edge.to)) ?? 0;
              const kind: FlowKind = count > 0 ? "taken" : "idle";
              // Inline style, because a stylesheet rule would win over a stroke-width attribute.
              const style = kind === "taken" ? { strokeWidth: round(1.5 + 2.5 * (count / maxCount)) } : undefined;
              return <path key={pairKey(route.edge.from, route.edge.to)} className={`pc-edge pc-edge-${kind}`} d={route.path} style={style} markerEnd={`url(#${arrow(kind)})`} />;
            })}
            {undeclared.map((e, i) => {
              const from = boxes.get(e.from);
              const to = boxes.get(e.to);
              if (!from || !to) return null;
              return <path key={pairKey(e.from, e.to)} className="pc-edge pc-edge-undeclared" d={undeclaredRoute(from, to, i).path} markerEnd={`url(#${arrow("undeclared")})`} />;
            })}
          </g>

          <g aria-hidden="true">
            {layout.nodes.map((box) => {
              const tally = tallies.get(box.node.id) ?? { completed: 0, skipped: 0 };
              const labelLines = wrapText(box.node.label, 13, 3);
              return (
                <g key={box.node.id} className={`pc-node${tally.completed === 0 ? " pc-node-unvisited" : ""}`}>
                  <title>{`${box.node.label}: completed ${plural(tally.completed, "time")}${tally.skipped > 0 ? `, skipped ${plural(tally.skipped, "time")}` : ""}`}</title>
                  <rect className="pc-node-box" x={box.x} y={box.y} width={box.width} height={box.height} rx={4} />
                  <text className="pc-node-label">
                    {labelLines.map((line, i) => (
                      <tspan key={`${line}-${i}`} x={box.x + 8} y={box.y + 16 + i * 13.5}>
                        {line}
                      </tspan>
                    ))}
                  </text>
                  <text className="pc-node-meta">
                    {tally.skipped > 0 && (
                      <tspan x={box.x + 8} y={box.y + box.height - 21}>
                        {`${tally.skipped} skipped`}
                      </tspan>
                    )}
                    <tspan x={box.x + 8} y={box.y + box.height - 9}>
                      {`${tally.completed} done`}
                    </tspan>
                  </text>
                </g>
              );
            })}
          </g>

          <g aria-hidden="true">
            {charter.edges.map((e) => {
              const from = boxes.get(e.from);
              const to = boxes.get(e.to);
              if (!from || !to || from === to) return null;
              const count = counts.get(pairKey(e.from, e.to)) ?? 0;
              const kind: FlowKind = count > 0 ? "taken" : "idle";
              return <CountPill key={pairKey(e.from, e.to)} at={declaredAnchor(from, to)} text={String(count)} kind={kind} title={`${labelOf(e.from)} to ${labelOf(e.to)}: ${KIND_TEXT[kind].toLowerCase()}, ${plural(count, "traversal")}`} />;
            })}
            {undeclared.map((e, i) => {
              const from = boxes.get(e.from);
              const to = boxes.get(e.to);
              if (!from || !to) return null;
              return (
                <CountPill
                  key={pairKey(e.from, e.to)}
                  at={undeclaredRoute(from, to, i).label}
                  text={`! ${e.count}`}
                  kind="undeclared"
                  title={`${labelOf(e.from)} to ${labelOf(e.to)}: observed ${plural(e.count, "time")}, not declared by the charter`}
                />
              );
            })}
          </g>
        </svg>
      </div>

      <figcaption>
        <ul className="pc-legend" aria-label="Overlay legend">
          <li>
            <LegendLine kind="taken" />
            <span>Solid line with a number: declared flow, times taken (thicker = more often)</span>
          </li>
          <li>
            <LegendLine kind="idle" />
            <span>Dotted line marked 0: declared flow, never taken</span>
          </li>
          <li>
            <LegendLine kind="undeclared" />
            <span>Dashed arc marked &ldquo;!&rdquo;: observed order the charter does not declare</span>
          </li>
        </ul>
      </figcaption>

      <div className="table-wrap ins-scroll">
        <table className="table">
          <caption>
            Text equivalent of the diagram: every declared flow and every observed directly-follows pair, with the number of times one completed step was directly followed by the other (skipped steps
            excluded).
          </caption>
          <thead>
            <tr>
              <th scope="col">From</th>
              <th scope="col">To</th>
              <th scope="col" className="num">
                Traversals
              </th>
              <th scope="col">Status</th>
              <th scope="col">Charter guard (not evaluated)</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={`${r.kind}-${pairKey(r.edge.from, r.edge.to)}`}>
                <td>
                  {labelOf(r.edge.from)} <span className="pc-id">{r.edge.from}</span>
                </td>
                <td>
                  {labelOf(r.edge.to)} <span className="pc-id">{r.edge.to}</span>
                </td>
                <td className="num">{r.count}</td>
                <td>
                  <span className={`pc-status pc-status-${r.kind}`}>
                    <span aria-hidden="true">{r.kind === "taken" ? "✓" : r.kind === "idle" ? "○" : "!"}</span> {KIND_TEXT[r.kind]}
                  </span>
                </td>
                <td className="small">{r.guard ?? <span className="muted">—</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </figure>
  );
}

const PATHS_CANVAS_CSS = `
.pc-figure { margin: 0; display: grid; gap: 10px; min-width: 0; }
.pc-scroll { overflow-x: auto; -webkit-overflow-scrolling: touch; border: 1px solid var(--border); border-radius: var(--radius); background: var(--panel); }
.pc-svg { display: block; width: 100%; min-width: 1000px; height: auto; font-family: var(--font-sans, system-ui, sans-serif); }
.pc-lane { fill: var(--panel); }
.pc-lane-alt { fill: var(--panel-2); }
.pc-lane-sep { stroke: var(--border); stroke-width: 1; }
.pc-lane-marker { fill: var(--lane-color, var(--border-strong)); }
.pc-lane-label { fill: var(--text-muted); font-size: 10.5px; font-weight: 650; letter-spacing: 0.02em; }
.pc-edge { fill: none; }
.pc-edge-taken { stroke: var(--accent); stroke-width: 2; }
.pc-edge-idle { stroke: var(--text-muted); stroke-width: 1.25; stroke-dasharray: 1.5 4; stroke-linecap: round; opacity: 0.7; }
.pc-edge-undeclared { stroke: var(--warning); stroke-width: 2; stroke-dasharray: 7 4; }
.pc-arrow-taken { fill: var(--accent); }
.pc-arrow-idle { fill: var(--text-muted); opacity: 0.7; }
.pc-arrow-undeclared { fill: var(--warning); }
.pc-node-box { fill: var(--panel); stroke: var(--border-strong, var(--border)); stroke-width: 1.25; }
.pc-node-unvisited .pc-node-box { stroke-dasharray: 4 3; fill: var(--panel-2); }
.pc-node-label { fill: var(--text); font-size: 12px; font-weight: 650; }
.pc-node-meta { fill: var(--text-muted); font-size: 10px; font-weight: 550; font-variant-numeric: tabular-nums; }
.pc-count rect { fill: var(--panel); stroke-width: 1; }
.pc-count rect.pc-count-base { fill: var(--panel); stroke: none; }
.pc-count text { font-size: 10px; font-weight: 700; font-variant-numeric: tabular-nums; }
.pc-count-taken rect { stroke: var(--accent); }
.pc-count-taken text { fill: var(--accent); }
.pc-count-idle rect { stroke: var(--text-muted); stroke-dasharray: 2 2; }
.pc-count-idle text { fill: var(--text-muted); }
.pc-count-undeclared rect { stroke: var(--warning); fill: var(--warning-soft); }
.pc-count-undeclared text { fill: var(--warning-fg); }
.pc-legend { display: flex; flex-wrap: wrap; gap: 6px 18px; list-style: none; margin: 0; padding: 0; font-size: 12px; color: var(--text-muted); }
.pc-legend li { display: inline-flex; align-items: center; gap: 6px; }
.pc-legend-swatch { width: 34px; height: 12px; flex: none; overflow: visible; }
.pc-id { font-family: var(--font-mono); font-size: 0.75rem; color: var(--text-muted); white-space: nowrap; }
.pc-status { white-space: nowrap; }
.pc-status-undeclared { color: var(--warning-fg); font-weight: 600; }
.pc-status-idle { color: var(--text-muted); }
@media (forced-colors: active) {
  .pc-node-box, .pc-edge-taken, .pc-edge-idle, .pc-edge-undeclared { stroke: CanvasText; }
  .pc-arrow { fill: CanvasText; }
}
`;
