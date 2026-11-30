/**
 * Charter Dossier — BPMN 2.0 XML for a charter version (WP6).
 *
 * One process, not executable: a lane set from the charter's lanes, a service task per agent step and a user task
 * per human step, an exclusive gateway after every step that has more than one way out (the edge conditions become
 * the flow names), a start and an end event, each control as a text annotation associated with its step, and
 * diagram coordinates taken from the charter layout (lanes, columns and lane rows from `computeCharterLayout`,
 * spread horizontally so events and gateways fit between the tasks).
 *
 * What this is not: it is checked structurally by tests (ids unique, every reference resolves, element counts match
 * the charter) and has NOT been validated against the BPMN schema; open it in a modeler before calling it
 * interoperable. It flattens the review gate into one user task: a straight-through approval recorded by policy and
 * a decision made by a person are the same element here. It is a description; nothing runs from it.
 *
 * A string builder with no XML library. Every value from the charter goes through `xmlText` (one printable line,
 * with the characters XML 1.0 forbids removed and markup characters written as entities), element ids are generated
 * from sanitised step ids and indexes, never from raw control ids, and no CDATA section or processing instruction
 * is written.
 */
import { CANONICAL_STEP_ORDER } from "@/agents/assayer/charter";
import { computeCharterLayout } from "@/components/charter/layout";
import type { CharterControl, CharterEdge, CharterNode, ProcessCharter } from "@/core/types";
import { ENFORCEMENT_LABEL, controlEnforcement, enforcementNote } from "../control-coverage";
import { citesOutsideRegistry, isCataloguedReference } from "../hallmarks";
import { WARRANT_LABEL, stepWarrant } from "../warrants";
import { GENERATED_NOTE, canonicalCharterHash, printableLine } from "./canonical";
import type { DossierContext } from "./index";

/* ───────────────────────────── Escaping ───────────────────────────── */

const XML_ENTITIES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

/**
 * An untrusted value as XML character data, safe in element content and in a double-quoted attribute: one line of
 * printable text (`printableLine` removes everything XML 1.0 forbids, and more), with & < > " ' written as entities.
 */
export function xmlText(value: unknown): string {
  return printableLine(value).replace(/[&<>"']/g, (c) => XML_ENTITIES[c] ?? c);
}

/** Text for an XML comment: no markup characters and no double hyphen. */
function xmlComment(value: unknown): string {
  return xmlText(value)
    .replace(/-(?=-)/g, "- ")
    .replace(/-$/, "- ");
}

/** An NCName fragment from an arbitrary id: letters, digits and underscores only. */
function slug(value: unknown): string {
  const s = String(value ?? "").replace(/[^A-Za-z0-9_]/g, "_");
  return s === "" ? "x" : s;
}

/** A flow's condition as text; "" for none (null included). Mirrors `text()` of the canonical form. */
function conditionText(value: unknown): string {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}

/* ───────────────────────────── Geometry ───────────────────────────── */

const G = {
  pad: 12,
  laneHeader: 30,
  startPad: 90,
  columnWidth: 190,
  taskWidth: 100,
  taskHeight: 80,
  event: 36,
  gateway: 40,
  annotationWidth: 170,
  annotationHeight: 64,
  annotationGap: 10,
  annotationTop: 36,
} as const;

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

const bounds = (b: Box) => `<dc:Bounds x="${Math.round(b.x)}" y="${Math.round(b.y)}" width="${Math.round(b.width)}" height="${Math.round(b.height)}"/>`;
const waypoint = (x: number, y: number) => `<di:waypoint x="${Math.round(x)}" y="${Math.round(y)}"/>`;

/* ───────────────────────────── The document ───────────────────────────── */

interface FlowNode {
  id: string;
  kind: "startEvent" | "endEvent" | "serviceTask" | "userTask" | "exclusiveGateway";
  name: string;
  documentation?: string;
  lane: string | undefined;
  box: Box;
  /** Column used to route flows that skip columns (gateways share their source step's column). */
  column: number;
  laneIndex: number;
  incoming: string[];
  outgoing: string[];
}

interface Flow {
  id: string;
  from: FlowNode;
  to: FlowNode;
  name?: string;
}

export function renderBpmn(charter: ProcessCharter, ctx: DossierContext): string {
  const nodes: CharterNode[] = Array.isArray(charter.nodes) ? charter.nodes : [];
  const declared = new Set(nodes.map((n) => n.id as string));
  // A stored charter is data at rest: a condition that is not text (an at-rest edit) is read as text, by the same rule
  // as the canonical form, so neither the layout nor a flow name is handed a number, a boolean or an object.
  const edges: CharterEdge[] = (Array.isArray(charter.edges) ? charter.edges : [])
    .filter((e) => declared.has(e.from) && declared.has(e.to) && e.from !== e.to)
    .map((e) => (e.condition === undefined || typeof e.condition === "string" ? e : { ...e, condition: conditionText(e.condition) }));
  // The layout reads nodes and edges as arrays; hand it the defensively read ones.
  const layout = computeCharterLayout({ ...charter, nodes, edges }, CANONICAL_STEP_ORDER);
  const laneBox = new Map(layout.lanes.map((l) => [l.name as string, l]));
  const x0 = G.pad + G.laneHeader + G.startPad;
  const columns = Math.max(1, layout.nodes.reduce((max, b) => Math.max(max, b.column + 1), 0));

  /* Flow nodes: one task per step, with ids that are unique NCNames whatever the step ids contain. */
  const used = new Set<string>();
  const unique = (candidate: string): string => {
    let id = candidate;
    for (let n = 2; used.has(id); n++) id = `${candidate}_${n}`;
    used.add(id);
    return id;
  };
  const taskOf = new Map<string, FlowNode>();
  for (const box of layout.nodes) {
    const node = box.node;
    if (taskOf.has(node.id)) continue;
    const lane = laneBox.get(node.lane);
    const y = (lane?.y ?? G.pad) + ((lane?.height ?? G.taskHeight) - G.taskHeight) / 2;
    taskOf.set(node.id, {
      id: unique(`Task_${slug(node.id)}`),
      kind: node.agent === "human" ? "userTask" : "serviceTask",
      name: node.label,
      documentation: `${node.description} Performed by: ${node.agent === "human" ? "a person" : node.agent}. Warrant: ${WARRANT_LABEL[stepWarrant(node, charter)]}.`,
      lane: node.lane,
      box: { x: x0 + box.column * G.columnWidth, y, width: G.taskWidth, height: G.taskHeight },
      column: box.column,
      laneIndex: box.laneIndex,
      incoming: [],
      outgoing: [],
    });
  }
  const tasks = [...taskOf.values()];

  const outgoingEdges = new Map<string, CharterEdge[]>();
  const incomingCount = new Map<string, number>();
  for (const e of edges) {
    outgoingEdges.set(e.from, [...(outgoingEdges.get(e.from) ?? []), e]);
    incomingCount.set(e.to, (incomingCount.get(e.to) ?? 0) + 1);
  }

  const flowNodes: FlowNode[] = [];
  const flows: Flow[] = [];
  const addFlow = (from: FlowNode, to: FlowNode, name?: string) => {
    const flow: Flow = { id: unique(`Flow_${flows.length + 1}`), from, to, ...(name ? { name } : {}) };
    from.outgoing.push(flow.id);
    to.incoming.push(flow.id);
    flows.push(flow);
  };
  const centreY = (n: FlowNode) => n.box.y + n.box.height / 2;

  /* Start event → every step with no incoming flow. */
  const startSteps = nodes.filter((n) => (incomingCount.get(n.id) ?? 0) === 0).map((n) => taskOf.get(n.id)).filter((t): t is FlowNode => t !== undefined);
  const firstStart = startSteps[0];
  const start: FlowNode = {
    id: unique("StartEvent_1"),
    kind: "startEvent",
    name: "Notice of loss received",
    lane: firstStart?.lane,
    box: { x: G.pad + G.laneHeader + 28, y: (firstStart ? centreY(firstStart) : G.pad + G.event) - G.event / 2, width: G.event, height: G.event },
    column: -1,
    laneIndex: firstStart?.laneIndex ?? 0,
    incoming: [],
    outgoing: [],
  };
  flowNodes.push(start);
  for (const t of startSteps) addFlow(start, t);

  /* Steps, with an exclusive gateway after each step that has more than one way out. */
  for (const node of nodes) {
    const task = taskOf.get(node.id);
    if (!task || flowNodes.includes(task)) continue;
    flowNodes.push(task);
    const out = outgoingEdges.get(node.id) ?? [];
    if (out.length > 1) {
      const gateway: FlowNode = {
        id: unique(`Gateway_${slug(node.id)}`),
        kind: "exclusiveGateway",
        name: `After ${node.label}`,
        lane: task.lane,
        box: { x: task.box.x + G.taskWidth + (G.columnWidth - G.taskWidth - G.gateway) / 2, y: centreY(task) - G.gateway / 2, width: G.gateway, height: G.gateway },
        column: task.column,
        laneIndex: task.laneIndex,
        incoming: [],
        outgoing: [],
      };
      flowNodes.push(gateway);
      addFlow(task, gateway);
      for (const e of out) {
        const target = taskOf.get(e.to);
        if (target) addFlow(gateway, target, e.condition);
      }
    } else {
      for (const e of out) {
        const target = taskOf.get(e.to);
        if (target) addFlow(task, target, e.condition);
      }
    }
  }

  /* Every step with no outgoing flow → end event. */
  const endSteps = nodes.filter((n) => (outgoingEdges.get(n.id)?.length ?? 0) === 0).map((n) => taskOf.get(n.id)).filter((t): t is FlowNode => t !== undefined);
  const lastEnd = endSteps.at(-1);
  const end: FlowNode = {
    id: unique("EndEvent_1"),
    kind: "endEvent",
    name: "Claim closed",
    lane: lastEnd?.lane,
    box: { x: x0 + (columns - 1) * G.columnWidth + G.taskWidth + 28, y: (lastEnd ? centreY(lastEnd) : G.pad + G.event) - G.event / 2, width: G.event, height: G.event },
    column: columns,
    laneIndex: lastEnd?.laneIndex ?? 0,
    incoming: [],
    outgoing: [],
  };
  flowNodes.push(end);
  for (const t of endSteps) addFlow(t, end);

  /* Lanes. */
  const totalWidth = end.box.x + G.event + 28 + G.pad;
  const lanes = layout.lanes.map((lane) => ({
    id: unique(`Lane_${slug(lane.name)}`),
    name: lane.name as string,
    box: { x: G.pad, y: lane.y, width: totalWidth - 2 * G.pad, height: lane.height },
    refs: flowNodes.filter((n) => n.lane === lane.name).map((n) => n.id),
  }));
  const lanesBottom = layout.lanes.reduce<number>((max, l) => Math.max(max, l.y + l.height), G.pad);
  const boundaryY = (laneIndex: number): number => layout.lanes[laneIndex]?.y ?? lanesBottom;

  /* Controls as text annotations, stacked under the lanes in their step's column. */
  const annotations: { id: string; text: string; box: Box; association: string; task: FlowNode }[] = [];
  nodes.forEach((node, n) => {
    const task = taskOf.get(node.id);
    if (!task) return;
    const controls: CharterControl[] = Array.isArray(node.controls) ? node.controls : [];
    controls.forEach((c, i) => {
      const note = enforcementNote(c.id);
      // Read as unknown: a stored reference that is not text is not a registry entry, and is withheld like any other.
      const reference = isCataloguedReference(c.regulatoryRef) ? ` (${c.regulatoryRef})` : citesOutsideRegistry(c.regulatoryRef) ? " (reference withheld: not in the regulatory registry)" : "";
      annotations.push({
        id: unique(`Annotation_${n + 1}_${i + 1}`),
        text: `${c.id} [${c.kind}; ${ENFORCEMENT_LABEL[controlEnforcement(c.id)]}${note ? `: ${note}` : ""}] ${c.description}${reference}`,
        box: {
          x: task.box.x + G.taskWidth / 2 - G.annotationWidth / 2,
          y: lanesBottom + G.annotationTop + i * (G.annotationHeight + G.annotationGap),
          width: G.annotationWidth,
          height: G.annotationHeight,
        },
        association: unique(`Association_${n + 1}_${i + 1}`),
        task,
      });
    });
  });

  /* Flow routing: straight when level, a step in the gutter for neighbours, along a lane boundary otherwise. */
  const route = (f: Flow): string[] => {
    const sx = f.from.box.x + f.from.box.width;
    const sy = centreY(f.from);
    const tx = f.to.box.x;
    const ty = centreY(f.to);
    if (Math.round(sy) === Math.round(ty) && tx > sx) return [waypoint(sx, sy), waypoint(tx, ty)];
    const span = f.to.column - f.from.column;
    if (span === 1 || (span === 0 && tx > sx) || f.from.column < 0 || f.to.column >= columns) {
      const mx = tx > sx ? tx - 14 : sx + 14;
      return [waypoint(sx, sy), waypoint(mx, sy), waypoint(mx, ty), waypoint(tx, ty)];
    }
    const boundary = boundaryY(f.to.laneIndex > f.from.laneIndex ? f.from.laneIndex + 1 : f.from.laneIndex);
    const gx1 = sx + 14;
    const gx2 = tx - 14;
    return [waypoint(sx, sy), waypoint(gx1, sy), waypoint(gx1, boundary), waypoint(gx2, boundary), waypoint(gx2, ty), waypoint(tx, ty)];
  };

  /* Serialise. */
  const hash = canonicalCharterHash(charter);
  const stamp = ctx.fineness.stamp === "final" ? "FINAL" : "DRAFT";
  const processId = unique("Process_charter");
  const lines: string[] = [];
  const put = (indent: number, text: string) => lines.push(`${"  ".repeat(indent)}${text}`);

  put(0, '<?xml version="1.0" encoding="UTF-8"?>');
  put(0, `<!-- Charter version ${xmlComment(charter.version)}. Canonical SHA-256 ${hash}. ${xmlComment(GENERATED_NOTE)} Stamp ${stamp}. -->`);
  put(
    0,
    '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:di="http://www.omg.org/spec/DD/20100524/DI" ' +
      `id="${unique("Definitions_charter")}" targetNamespace="urn:meridian:process-charter" exporter="Meridian Charter Dossier" exporterVersion="1">`,
  );
  put(1, `<bpmn:process id="${processId}" name="${xmlText(charter.name)}" isExecutable="false">`);
  put(
    2,
    `<bpmn:documentation>${xmlText(
      `Charter version ${charter.version}. Canonical SHA-256 ${hash}. ${GENERATED_NOTE} Stamp ${stamp}. Descriptive, not executable. The review gate is one user task: a straight-through approval recorded by policy and a decision made by a person are not separate elements here. Structurally checked, not validated against the BPMN schema.`,
    )}</bpmn:documentation>`,
  );

  put(2, `<bpmn:laneSet id="${unique("LaneSet_1")}">`);
  for (const lane of lanes) {
    put(3, `<bpmn:lane id="${lane.id}" name="${xmlText(lane.name)}">`);
    for (const ref of lane.refs) put(4, `<bpmn:flowNodeRef>${ref}</bpmn:flowNodeRef>`);
    put(3, "</bpmn:lane>");
  }
  put(2, "</bpmn:laneSet>");

  for (const n of flowNodes) {
    put(2, `<bpmn:${n.kind} id="${n.id}" name="${xmlText(n.name)}">`);
    if (n.documentation) put(3, `<bpmn:documentation>${xmlText(n.documentation)}</bpmn:documentation>`);
    for (const id of n.incoming) put(3, `<bpmn:incoming>${id}</bpmn:incoming>`);
    for (const id of n.outgoing) put(3, `<bpmn:outgoing>${id}</bpmn:outgoing>`);
    put(2, `</bpmn:${n.kind}>`);
  }
  for (const f of flows) {
    put(2, `<bpmn:sequenceFlow id="${f.id}"${f.name ? ` name="${xmlText(f.name)}"` : ""} sourceRef="${f.from.id}" targetRef="${f.to.id}"/>`);
  }
  for (const a of annotations) {
    put(2, `<bpmn:textAnnotation id="${a.id}">`);
    put(3, `<bpmn:text>${xmlText(a.text)}</bpmn:text>`);
    put(2, "</bpmn:textAnnotation>");
    put(2, `<bpmn:association id="${a.association}" sourceRef="${a.task.id}" targetRef="${a.id}"/>`);
  }
  put(1, "</bpmn:process>");

  put(1, `<bpmndi:BPMNDiagram id="${unique("Diagram_1")}">`);
  put(2, `<bpmndi:BPMNPlane id="${unique("Plane_1")}" bpmnElement="${processId}">`);
  for (const lane of lanes) {
    put(3, `<bpmndi:BPMNShape id="${unique(`${lane.id}_di`)}" bpmnElement="${lane.id}" isHorizontal="true">`);
    put(4, bounds(lane.box));
    put(3, "</bpmndi:BPMNShape>");
  }
  for (const n of flowNodes) {
    put(3, `<bpmndi:BPMNShape id="${unique(`${n.id}_di`)}" bpmnElement="${n.id}"${n.kind === "exclusiveGateway" ? ' isMarkerVisible="true"' : ""}>`);
    put(4, bounds(n.box));
    put(3, "</bpmndi:BPMNShape>");
  }
  for (const a of annotations) {
    put(3, `<bpmndi:BPMNShape id="${unique(`${a.id}_di`)}" bpmnElement="${a.id}">`);
    put(4, bounds(a.box));
    put(3, "</bpmndi:BPMNShape>");
  }
  for (const f of flows) {
    put(3, `<bpmndi:BPMNEdge id="${unique(`${f.id}_di`)}" bpmnElement="${f.id}">`);
    for (const w of route(f)) put(4, w);
    put(3, "</bpmndi:BPMNEdge>");
  }
  for (const a of annotations) {
    put(3, `<bpmndi:BPMNEdge id="${unique(`${a.association}_di`)}" bpmnElement="${a.association}">`);
    put(4, waypoint(a.task.box.x + G.taskWidth / 2, a.task.box.y + G.taskHeight));
    put(4, waypoint(a.box.x + G.annotationWidth / 2, a.box.y));
    put(3, "</bpmndi:BPMNEdge>");
  }
  put(2, "</bpmndi:BPMNPlane>");
  put(1, "</bpmndi:BPMNDiagram>");
  put(0, "</bpmn:definitions>");
  return `${lines.join("\n")}\n`;
}
