/**
 * Pure geometry for the Process Charter swimlane diagram (no React, no DOM) — CharterCanvas renders the result.
 *
 * Layout model:
 *  - one horizontal band per lane present on the charter, ordered to keep edges short (see laneOrder);
 *  - one column per step, in execution order (STEP_ORDER), so a node's x is its position in the run;
 *  - nodes never sit on lane boundaries or in the gutters between columns, which leaves those as free
 *    routing channels: an edge between adjacent columns is a smooth S-curve inside the gutter, and any
 *    other edge (skips, back-edges) runs gutter → lane boundary → gutter with rounded corners, so no
 *    edge is ever drawn through a node card.
 */
import type { CharterEdge, CharterNode, ProcessCharter, StepId } from "@/core/types";

export type LaneName = CharterNode["lane"];

/** Canonical top-to-bottom lane order (lanes absent from the charter are dropped). */
export const LANE_ORDER: readonly LaneName[] = ["Intake", "Adjudication", "Governance", "Settlement", "Communications", "Systems of Record"];

/**
 * Sized so ten columns stay legible at ~85% scale in a typical content column; the canvas scrolls
 * horizontally below its CSS min-width rather than shrinking text further.
 */
export const GEOMETRY = {
  padding: 12,
  laneLabelWidth: 108,
  columnWidth: 116,
  nodeWidth: 102,
  nodeHeight: 84,
  /** (laneHeight − nodeHeight) / 2 = 18px of node-free margin above and below each card for labels. */
  laneHeight: 120,
  cornerRadius: 7,
} as const;

export interface LaneBox {
  name: LaneName;
  index: number;
  y: number;
  height: number;
}

export interface NodeBox {
  node: CharterNode;
  column: number;
  laneIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface EdgeRoute {
  edge: CharterEdge;
  /** SVG path data, ending at the target's left edge (arrowhead attaches there). */
  path: string;
  label?: { text: string; x: number; y: number };
}

export interface CharterLayout {
  width: number;
  height: number;
  lanes: LaneBox[];
  nodes: NodeBox[];
  edges: EdgeRoute[];
}

interface Point {
  x: number;
  y: number;
}

/** Step ids in display order: `order` first, then any charter nodes it does not mention (in charter order). */
export function columnOrder(charter: ProcessCharter, order: readonly StepId[]): StepId[] {
  const present = new Set(charter.nodes.map((n) => n.id));
  const ordered = order.filter((id) => present.has(id));
  const rest = charter.nodes.map((n) => n.id).filter((id) => !ordered.includes(id));
  return [...ordered, ...rest];
}

/** Lanes present on the charter: canonical ones first in LANE_ORDER, unknown lanes after in first-seen order. */
export function lanesPresent(charter: ProcessCharter): LaneName[] {
  const seen: LaneName[] = [];
  for (const n of charter.nodes) if (!seen.includes(n.lane)) seen.push(n.lane);
  const known = LANE_ORDER.filter((l) => seen.includes(l));
  return [...known, ...seen.filter((l) => !known.includes(l))];
}

/** Brute force is exact and cheap up to 7 lanes (720 orderings once the first lane is pinned). */
const MAX_OPTIMIZED_LANES = 7;

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [items.slice()];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

/**
 * Lane order that minimises total vertical edge travel (Σ |lane(from) − lane(to)|), keeping the lane of
 * the first step on top so the charter still reads from the top-left. Ties keep the canonical order.
 */
export function laneOrder(charter: ProcessCharter, columns: readonly StepId[]): LaneName[] {
  const canonical = lanesPresent(charter);
  if (canonical.length <= 2 || canonical.length > MAX_OPTIMIZED_LANES) return canonical;
  const laneOf = new Map(charter.nodes.map((n) => [n.id, n.lane]));
  const first = columns.length > 0 ? laneOf.get(columns[0]) : undefined;
  const pinned = first ? [first] : [];
  const cost = (order: LaneName[]) =>
    charter.edges.reduce((sum, e) => {
      const a = laneOf.get(e.from);
      const b = laneOf.get(e.to);
      return a && b ? sum + Math.abs(order.indexOf(a) - order.indexOf(b)) : sum;
    }, 0);
  let best: LaneName[] | undefined;
  let bestCost = Number.POSITIVE_INFINITY;
  for (const rest of permutations(canonical.filter((l) => l !== first))) {
    const candidate = [...pinned, ...rest];
    const c = cost(candidate);
    if (c < bestCost) {
      best = candidate;
      bestCost = c;
    }
  }
  return best ?? canonical;
}

const round = (n: number) => Math.round(n * 10) / 10;

/** Polyline → path with rounded corners (quadratic arcs of radius ≤ r at every interior vertex). */
export function roundedPath(points: Point[], r: number): string {
  const pts = simplify(points);
  if (pts.length < 2) return "";
  let d = `M${round(pts[0].x)},${round(pts[0].y)}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const cur = pts[i];
    const next = pts[i + 1];
    const inLen = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    const outLen = Math.hypot(next.x - cur.x, next.y - cur.y);
    const radius = Math.min(r, inLen / 2, outLen / 2);
    const a = { x: cur.x - ((cur.x - prev.x) / inLen) * radius, y: cur.y - ((cur.y - prev.y) / inLen) * radius };
    const b = { x: cur.x + ((next.x - cur.x) / outLen) * radius, y: cur.y + ((next.y - cur.y) / outLen) * radius };
    d += ` L${round(a.x)},${round(a.y)} Q${round(cur.x)},${round(cur.y)} ${round(b.x)},${round(b.y)}`;
  }
  const last = pts[pts.length - 1];
  return `${d} L${round(last.x)},${round(last.y)}`;
}

/** Drops repeated points and points that lie on a straight run between their neighbours. */
function simplify(points: Point[]): Point[] {
  const dedup = points.filter((p, i) => i === 0 || p.x !== points[i - 1].x || p.y !== points[i - 1].y);
  return dedup.filter((p, i) => {
    if (i === 0 || i === dedup.length - 1) return true;
    const a = dedup[i - 1];
    const b = dedup[i + 1];
    return !((a.x === p.x && p.x === b.x) || (a.y === p.y && p.y === b.y));
  });
}

export function computeCharterLayout(charter: ProcessCharter, order: readonly StepId[]): CharterLayout {
  const g = GEOMETRY;
  const columns = columnOrder(charter, order);
  const lanes = laneOrder(charter, columns);
  const top = g.padding;
  const left = g.padding + g.laneLabelWidth;

  const laneBoxes: LaneBox[] = lanes.map((name, index) => ({ name, index, y: top + index * g.laneHeight, height: g.laneHeight }));
  const boundaryY = (i: number) => top + i * g.laneHeight; // boundary i sits above lane i

  const nodeBoxes: NodeBox[] = columns.flatMap((id, column) => {
    const node = charter.nodes.find((n) => n.id === id);
    if (!node) return [];
    const laneIndex = lanes.indexOf(node.lane);
    return [
      {
        node,
        column,
        laneIndex,
        x: left + column * g.columnWidth + (g.columnWidth - g.nodeWidth) / 2,
        y: boundaryY(laneIndex) + (g.laneHeight - g.nodeHeight) / 2,
        width: g.nodeWidth,
        height: g.nodeHeight,
      },
    ];
  });
  const byId = new Map(nodeBoxes.map((b) => [b.node.id, b]));
  const gutter = (g.columnWidth - g.nodeWidth) / 2;

  const edges: EdgeRoute[] = charter.edges.flatMap((edge) => {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to || from === to) return [];
    const start = { x: from.x + from.width, y: from.y + from.height / 2 };
    const end = { x: to.x, y: to.y + to.height / 2 };
    const span = to.column - from.column;
    // A stored charter can be edited at rest; a non-text condition is shown as text rather than taking the page down.
    const condition: unknown = edge.condition;
    const labelText = (typeof condition === "string" ? condition : condition == null ? "" : String(condition)).trim() || undefined;

    if (span === 1) {
      // Adjacent columns: an S-curve that stays inside the node-free gutter between them.
      const c = gutter;
      const path = `M${round(start.x)},${round(start.y)} C${round(start.x + c)},${round(start.y)} ${round(end.x - c)},${round(end.y)} ${round(end.x)},${round(end.y)}`;
      return [{ edge, path, label: labelText ? adjacentLabel(labelText, from, to, start, end, boundaryY) : undefined }];
    }

    // Skip or back edge: out into the source's right gutter, along a lane boundary, down the target's left gutter.
    // Leave the source lane toward the target: its lower boundary when heading down, else its upper one.
    const lane = boundaryY(to.laneIndex > from.laneIndex ? from.laneIndex + 1 : from.laneIndex);
    const gx1 = start.x + gutter;
    const gx2 = end.x - gutter;
    const points = [start, { x: gx1, y: start.y }, { x: gx1, y: lane }, { x: gx2, y: lane }, { x: gx2, y: end.y }, end];
    return [{ edge, path: roundedPath(points, g.cornerRadius), label: labelText ? { text: labelText, x: round((gx1 + gx2) / 2), y: round(lane) } : undefined }];
  });

  return {
    width: left + columns.length * g.columnWidth + g.padding,
    height: top + lanes.length * g.laneHeight + g.padding,
    lanes: laneBoxes,
    nodes: nodeBoxes,
    edges,
  };
}

/**
 * Label for an adjacent-column edge. Lane-changing edges label the lane boundary nearest the curve's
 * midpoint (boundaries are node-free, so the pill never covers a card); same-lane edges label the
 * margin above the two cards.
 */
function adjacentLabel(text: string, from: NodeBox, to: NodeBox, start: Point, end: Point, boundaryY: (i: number) => number) {
  const x = round((start.x + end.x) / 2);
  if (from.laneIndex === to.laneIndex) return { text, x, y: round(from.y - 10) };
  const lo = Math.min(from.laneIndex, to.laneIndex) + 1;
  const hi = Math.max(from.laneIndex, to.laneIndex);
  const mid = (start.y + end.y) / 2;
  let best = boundaryY(lo);
  for (let i = lo; i <= hi; i++) if (Math.abs(boundaryY(i) - mid) < Math.abs(best - mid)) best = boundaryY(i);
  return { text, x, y: round(best) };
}

/** Greedy word wrap by an approximate character budget; the last line is ellipsized if text remains. */
export function wrapText(text: string, maxChars: number, maxLines: number): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  let i = 0;
  for (; i < words.length; i++) {
    const word = words[i];
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }
    if (current) lines.push(current);
    if (lines.length === maxLines) {
      current = "";
      break;
    }
    current = word;
  }
  if (current && lines.length < maxLines) lines.push(current);
  const ellipsize = (line: string) => (line.length >= maxChars ? `${line.slice(0, Math.max(1, maxChars - 1))}…` : `${line}…`);
  const out = lines.map((line) => (line.length > maxChars ? ellipsize(line) : line));
  if (i < words.length && out.length > 0 && !out[out.length - 1].endsWith("…")) out[out.length - 1] = ellipsize(out[out.length - 1]);
  return out;
}
