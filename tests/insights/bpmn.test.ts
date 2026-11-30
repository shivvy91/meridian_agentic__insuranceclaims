/**
 * Charter Dossier, BPMN 2.0 XML (WP6). The file is checked structurally, with a strict scanner written here (no XML
 * library in the repo): it is well-formed, ids are unique, every reference resolves, the element counts match the
 * charter, every flow node sits in exactly one lane and has a diagram shape, and the geometry is coherent.
 *
 * This is NOT validation against the BPMN schema. The generator, the page and the doc say so; a test here pins that
 * the file itself says so.
 */
import { describe, expect, it } from "vitest";
import "../helpers";
import { DEFAULT_PROCESS_CHARTER, DEFAULT_ROUTING, applyCharterChange, effectiveRouting } from "@/agents/assayer/charter";
import type { CharterNode, ProcessCharter, StepId } from "@/core/types";
import { ENFORCEMENT_LABEL, controlEnforcement } from "@/insights/control-coverage";
import type { DossierContext } from "@/insights/dossier";
import { renderBpmn, xmlText } from "@/insights/dossier/bpmn";
import { GENERATED_NOTE, canonicalCharterHash } from "@/insights/dossier/canonical";
import { assessCharter } from "@/insights/fineness";
import { hallmarksFor } from "@/insights/hallmarks";

const AT = "2026-11-02T12:00:00.000Z";
const base = (): ProcessCharter => structuredClone(DEFAULT_PROCESS_CHARTER);

function contextFor(charter: ProcessCharter): DossierContext {
  const snapshots = new Map<string, ProcessCharter>([[String(charter.version), structuredClone(charter)]]);
  return {
    routing: { operator: DEFAULT_ROUTING, effective: effectiveRouting(DEFAULT_ROUTING, charter) },
    fineness: assessCharter(charter, { snapshots, amendments: [], events: [], isActive: true }),
    hallmarks: hallmarksFor(charter, snapshots, [], []),
    amendments: [],
    isActive: true,
  };
}

const bpmnOf = (charter: ProcessCharter): string => renderBpmn(charter, contextFor(charter));

/* ───────────────────────────── A strict scanner for the XML subset the generator emits ───────────────────────────── */

interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  text: string;
}

const DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';
const QNAME = "[A-Za-z_][\\w.-]*(?::[A-Za-z_][\\w.-]*)?";
const PREFIXES = new Set(["bpmn", "bpmndi", "dc", "di", "xmlns"]);
/** Characters XML 1.0 forbids, built from code points so the non-characters U+FFFE and U+FFFF are never written in this file. */
const XML_FORBIDDEN = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}${String.fromCharCode(12)}${String.fromCharCode(14)}-${String.fromCharCode(31)}${String.fromCharCode(0xfffe, 0xffff)}]`);

function decodeEntities(s: string, where: string): string {
  if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(s)) throw new Error(`bare ampersand in ${where}`);
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, n: string) => String.fromCodePoint(Number.parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Parses the document or throws where an XML parser would: this is the well-formedness check. */
function parseXml(xml: string): XmlElement {
  if (!xml.startsWith(DECLARATION)) throw new Error("missing XML declaration");
  // Characters XML 1.0 forbids, and lone surrogates.
  if (XML_FORBIDDEN.test(xml)) throw new Error("forbidden control character");
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(xml)) throw new Error("lone surrogate");

  const open = new RegExp(`<(${QNAME})((?:\\s+${QNAME}="[^"<]*")*)\\s*(/?)>`, "y");
  const close = new RegExp(`</(${QNAME})\\s*>`, "y");
  const attr = new RegExp(`(${QNAME})="([^"<]*)"`, "g");
  const document: XmlElement = { name: "#document", attrs: {}, children: [], text: "" };
  const stack: XmlElement[] = [document];
  const prefixOk = (name: string) => !name.includes(":") || PREFIXES.has(name.slice(0, name.indexOf(":")));

  let i = DECLARATION.length;
  while (i < xml.length) {
    const top = stack[stack.length - 1];
    if (xml.startsWith("<!--", i)) {
      const end = xml.indexOf("-->", i + 4);
      if (end < 0) throw new Error("unterminated comment");
      const body = xml.slice(i + 4, end);
      if (body.includes("--") || body.endsWith("-")) throw new Error("'--' inside a comment");
      i = end + 3;
    } else if (xml.startsWith("<![CDATA[", i)) {
      throw new Error("CDATA section");
    } else if (xml.startsWith("<?", i)) {
      throw new Error("processing instruction");
    } else if (xml.startsWith("<!", i)) {
      throw new Error("markup declaration");
    } else if (xml.startsWith("</", i)) {
      close.lastIndex = i;
      const m = close.exec(xml);
      if (!m) throw new Error(`malformed end tag near: ${xml.slice(i, i + 60)}`);
      if (stack.length < 2 || top.name !== m[1]) throw new Error(`unbalanced </${m[1]}>`);
      stack.pop();
      i += m[0].length;
    } else if (xml[i] === "<") {
      open.lastIndex = i;
      const m = open.exec(xml);
      if (!m) throw new Error(`not well-formed near: ${xml.slice(i, i + 80)}`);
      if (!prefixOk(m[1])) throw new Error(`undeclared prefix on <${m[1]}>`);
      const el: XmlElement = { name: m[1], attrs: {}, children: [], text: "" };
      for (const a of m[2].matchAll(attr)) {
        if (Object.hasOwn(el.attrs, a[1])) throw new Error(`duplicate attribute ${a[1]}`);
        if (!prefixOk(a[1])) throw new Error(`undeclared prefix on attribute ${a[1]}`);
        el.attrs[a[1]] = decodeEntities(a[2], `attribute ${a[1]}`);
      }
      if (stack.length === 1 && document.children.length > 0) throw new Error("more than one root element");
      top.children.push(el);
      if (!m[3]) stack.push(el);
      i += m[0].length;
    } else {
      const next = xml.indexOf("<", i);
      const end = next < 0 ? xml.length : next;
      const raw = xml.slice(i, end);
      if (raw.includes("]]>")) throw new Error("']]>' in character data");
      if (stack.length === 1 && raw.trim() !== "") throw new Error("text outside the root element");
      top.text += decodeEntities(raw, `text of <${top.name}>`);
      i = end;
    }
  }
  if (stack.length !== 1) throw new Error(`unclosed <${stack[stack.length - 1].name}>`);
  if (document.children.length !== 1) throw new Error("no root element");
  return document.children[0];
}

function descendants(el: XmlElement, name?: string): XmlElement[] {
  const out: XmlElement[] = [];
  const walk = (e: XmlElement) => {
    for (const c of e.children) {
      if (!name || c.name === name) out.push(c);
      walk(c);
    }
  };
  walk(el);
  return out;
}

const child = (el: XmlElement, name: string): XmlElement => {
  const hit = el.children.find((c) => c.name === name);
  if (!hit) throw new Error(`<${el.name}> has no <${name}>`);
  return hit;
};
const texts = (el: XmlElement, name: string): string[] => el.children.filter((c) => c.name === name).map((c) => c.text.trim());

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Everything the assertions need from one document. Building it already proves the document parses. */
function model(xml: string) {
  const root = parseXml(xml);
  const process = child(root, "bpmn:process");
  const lanes = descendants(process, "bpmn:lane");
  const tasks = process.children.filter((c) => c.name === "bpmn:serviceTask" || c.name === "bpmn:userTask");
  const gateways = process.children.filter((c) => c.name === "bpmn:exclusiveGateway");
  const events = process.children.filter((c) => c.name === "bpmn:startEvent" || c.name === "bpmn:endEvent");
  const flowNodes = [...tasks, ...gateways, ...events];
  const flows = process.children.filter((c) => c.name === "bpmn:sequenceFlow");
  const annotations = process.children.filter((c) => c.name === "bpmn:textAnnotation");
  const associations = process.children.filter((c) => c.name === "bpmn:association");
  const plane = child(child(root, "bpmndi:BPMNDiagram"), "bpmndi:BPMNPlane");
  const shapes = plane.children.filter((c) => c.name === "bpmndi:BPMNShape");
  const edges = plane.children.filter((c) => c.name === "bpmndi:BPMNEdge");
  const everything = [root, ...descendants(root)];
  const ids = everything.map((e) => e.attrs.id).filter((id): id is string => id !== undefined);
  const boxOf = new Map<string, Box>();
  for (const s of shapes) {
    const b = child(s, "dc:Bounds").attrs;
    boxOf.set(s.attrs.bpmnElement, { x: Number(b.x), y: Number(b.y), width: Number(b.width), height: Number(b.height) });
  }
  const waypointsOf = new Map<string, { x: number; y: number }[]>();
  for (const e of edges) waypointsOf.set(e.attrs.bpmnElement, e.children.filter((c) => c.name === "di:waypoint").map((w) => ({ x: Number(w.attrs.x), y: Number(w.attrs.y) })));
  return { root, process, lanes, tasks, gateways, events, flowNodes, flows, annotations, associations, plane, shapes, edges, ids, boxOf, waypointsOf };
}

const within = (inner: Box, outer: Box) => inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
const overlap = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** The assertions that must hold for ANY charter, hostile or not. */
function expectStructurallySound(xml: string) {
  const m = model(xml);
  // Ids: unique, and each an NCName made of plain characters.
  expect(new Set(m.ids).size).toBe(m.ids.length);
  for (const id of m.ids) expect(id).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
  const declared = new Set(m.ids);
  const flowNodeIds = new Set(m.flowNodes.map((n) => n.attrs.id));
  const flowIds = new Set(m.flows.map((f) => f.attrs.id));

  // sourceRef / targetRef of every sequence flow is a flow node; of every association, a task and an annotation.
  for (const f of m.flows) {
    expect(flowNodeIds.has(f.attrs.sourceRef), `${f.attrs.id} sourceRef`).toBe(true);
    expect(flowNodeIds.has(f.attrs.targetRef), `${f.attrs.id} targetRef`).toBe(true);
  }
  const annotationIds = new Set(m.annotations.map((a) => a.attrs.id));
  for (const a of m.associations) {
    expect(m.tasks.some((t) => t.attrs.id === a.attrs.sourceRef), `${a.attrs.id} sourceRef`).toBe(true);
    expect(annotationIds.has(a.attrs.targetRef), `${a.attrs.id} targetRef`).toBe(true);
  }
  // incoming / outgoing mirror the flows exactly.
  for (const n of m.flowNodes) {
    expect(texts(n, "bpmn:incoming").sort()).toEqual(m.flows.filter((f) => f.attrs.targetRef === n.attrs.id).map((f) => f.attrs.id).sort());
    expect(texts(n, "bpmn:outgoing").sort()).toEqual(m.flows.filter((f) => f.attrs.sourceRef === n.attrs.id).map((f) => f.attrs.id).sort());
    for (const ref of [...texts(n, "bpmn:incoming"), ...texts(n, "bpmn:outgoing")]) expect(flowIds.has(ref)).toBe(true);
  }
  // Every flowNodeRef resolves, and no flow node sits in two lanes.
  const laneRefs = m.lanes.flatMap((l) => texts(l, "bpmn:flowNodeRef"));
  for (const ref of laneRefs) expect(flowNodeIds.has(ref), `flowNodeRef ${ref}`).toBe(true);
  expect(new Set(laneRefs).size).toBe(laneRefs.length);
  // Every bpmnElement resolves, and nothing is drawn twice.
  const drawn = [...m.shapes, ...m.edges].map((d) => d.attrs.bpmnElement);
  for (const ref of [m.plane.attrs.bpmnElement, ...drawn]) expect(declared.has(ref), `bpmnElement ${ref}`).toBe(true);
  expect(new Set(drawn).size).toBe(drawn.length);
  // A shape for every flow node, lane and annotation; an edge for every flow and association.
  for (const el of [...m.flowNodes, ...m.lanes, ...m.annotations]) expect(m.boxOf.has(el.attrs.id), `shape for ${el.attrs.id}`).toBe(true);
  for (const el of [...m.flows, ...m.associations]) expect(m.waypointsOf.has(el.attrs.id), `edge for ${el.attrs.id}`).toBe(true);
  expect(m.shapes).toHaveLength(m.flowNodes.length + m.lanes.length + m.annotations.length);
  expect(m.edges).toHaveLength(m.flows.length + m.associations.length);
  // Geometry is finite, positive and whole.
  for (const box of m.boxOf.values()) {
    for (const v of [box.x, box.y, box.width, box.height]) expect(Number.isInteger(v) && v >= 0).toBe(true);
    expect(box.width).toBeGreaterThan(0);
    expect(box.height).toBeGreaterThan(0);
  }
  for (const points of m.waypointsOf.values()) {
    expect(points.length).toBeGreaterThanOrEqual(2);
    for (const p of points) expect(Number.isInteger(p.x) && Number.isInteger(p.y) && p.x >= 0 && p.y >= 0).toBe(true);
  }
  return m;
}

/* ───────────────────────────── The shipped charter ───────────────────────────── */

describe("BPMN for the shipped charter", () => {
  const charter = base();
  const xml = bpmnOf(charter);
  const m = expectStructurallySound(xml);
  const taskFor = (step: StepId) => m.tasks.find((t) => t.attrs.id === `Task_${step}`) as XmlElement;

  it("is one non-executable process in a definitions element with the four BPMN namespaces", () => {
    expect(m.root.name).toBe("bpmn:definitions");
    expect(m.root.attrs).toMatchObject({
      "xmlns:bpmn": "http://www.omg.org/spec/BPMN/20100524/MODEL",
      "xmlns:bpmndi": "http://www.omg.org/spec/BPMN/20100524/DI",
      "xmlns:dc": "http://www.omg.org/spec/DD/20100524/DC",
      "xmlns:di": "http://www.omg.org/spec/DD/20100524/DI",
      targetNamespace: "urn:meridian:process-charter",
    });
    expect(m.root.children.map((c) => c.name)).toEqual(["bpmn:process", "bpmndi:BPMNDiagram"]);
    expect(m.process.attrs).toMatchObject({ name: charter.name, isExecutable: "false" });
    expect(m.process.children.filter((c) => c.name === "bpmn:laneSet")).toHaveLength(1);
    expect(m.plane.attrs.bpmnElement).toBe(m.process.attrs.id);
  });

  it("has unique ids and every reference resolves", () => {
    // expectStructurallySound ran at collection time; restated here so the acceptance criterion has a named test.
    expect(new Set(m.ids).size).toBe(m.ids.length);
    expect(m.ids.length).toBeGreaterThan(100);
    expect(() => expectStructurallySound(xml)).not.toThrow();
  });

  it("matches the charter: 10 tasks (9 service, 1 user), 1 exclusive gateway, 6 lanes, 15 control annotations", () => {
    expect(m.tasks).toHaveLength(10);
    expect(m.tasks.filter((t) => t.name === "bpmn:serviceTask")).toHaveLength(9);
    expect(m.tasks.filter((t) => t.name === "bpmn:userTask")).toHaveLength(1);
    expect(m.gateways).toHaveLength(1);
    expect(m.lanes).toHaveLength(6);
    expect(m.events.map((e) => e.name).sort()).toEqual(["bpmn:endEvent", "bpmn:startEvent"]);
    // One flow per charter edge, plus start → first step, last step → end, and the step → gateway hop.
    expect(m.flows).toHaveLength(charter.edges.length + 3);
    expect(m.annotations).toHaveLength(15);
    expect(m.associations).toHaveLength(15);
    // No element kind the generator is not meant to write.
    const kinds = new Set(m.process.children.map((c) => c.name));
    expect([...kinds].sort()).toEqual(
      ["bpmn:association", "bpmn:documentation", "bpmn:endEvent", "bpmn:exclusiveGateway", "bpmn:laneSet", "bpmn:sequenceFlow", "bpmn:serviceTask", "bpmn:startEvent", "bpmn:textAnnotation", "bpmn:userTask"].sort(),
    );
  });

  it("writes a task per step in charter order: the human gate is the only user task", () => {
    expect(m.tasks.map((t) => t.attrs.id)).toEqual(charter.nodes.map((n) => `Task_${n.id}`));
    for (const node of charter.nodes) {
      const task = taskFor(node.id);
      expect(task.attrs.name).toBe(node.label);
      expect(task.name).toBe(node.agent === "human" ? "bpmn:userTask" : "bpmn:serviceTask");
      expect(child(task, "bpmn:documentation").text).toContain(node.description);
    }
    expect(taskFor("human_review").name).toBe("bpmn:userTask");
    expect(child(taskFor("human_review"), "bpmn:documentation").text).toContain("Performed by: a person. Warrant: Human.");
    expect(child(taskFor("payment"), "bpmn:documentation").text).toContain("Performed by: payment-agent. Warrant: Rule-automated.");
  });

  it("puts every flow node in exactly one lane, the lane the charter gives its step", () => {
    const laneOf = new Map<string, string>();
    for (const lane of m.lanes) for (const ref of texts(lane, "bpmn:flowNodeRef")) laneOf.set(ref, lane.attrs.name);
    for (const n of m.flowNodes) expect(laneOf.has(n.attrs.id), n.attrs.id).toBe(true);
    for (const node of charter.nodes) expect(laneOf.get(`Task_${node.id}`)).toBe(node.lane);
    expect(new Set(m.lanes.map((l) => l.attrs.name))).toEqual(new Set(["Intake", "Adjudication", "Governance", "Settlement", "Communications", "Systems of Record"]));
    // The gateway sits with the step it follows; the events with the first and last steps.
    expect(laneOf.get("Gateway_decision_notice")).toBe("Communications");
    expect(laneOf.get("StartEvent_1")).toBe("Intake");
    expect(laneOf.get("EndEvent_1")).toBe("Governance");
  });

  it("has one exclusive gateway, after the decision notice, with the edge conditions as flow names", () => {
    const gateway = m.gateways[0];
    expect(gateway.attrs).toMatchObject({ id: "Gateway_decision_notice", name: "After Written decision notice" });
    const into = m.flows.filter((f) => f.attrs.targetRef === gateway.attrs.id);
    expect(into.map((f) => f.attrs.sourceRef)).toEqual(["Task_decision_notice"]);
    const out = m.flows.filter((f) => f.attrs.sourceRef === gateway.attrs.id);
    expect(out.map((f) => [f.attrs.name, f.attrs.targetRef])).toEqual([
      ["decision = approved", "Task_payment"],
      ["decision = denied", "Task_crm_settle"],
    ]);
    // A condition on the only way out of a step stays on that flow; it does not become a gateway.
    const lone = m.flows.find((f) => f.attrs.sourceRef === "Task_grade");
    expect(lone?.attrs).toMatchObject({ targetRef: "Task_human_review", name: "routing = straight_through (auto-decide) | human_review (wait)" });
    // Every charter edge is a path of one flow, or two through the gateway.
    for (const e of charter.edges) {
      const direct = m.flows.some((f) => f.attrs.sourceRef === `Task_${e.from}` && f.attrs.targetRef === `Task_${e.to}`);
      const viaGateway = into.some((f) => f.attrs.sourceRef === `Task_${e.from}`) && out.some((f) => f.attrs.targetRef === `Task_${e.to}`);
      expect(direct || viaGateway, `${e.from} → ${e.to}`).toBe(true);
    }
    expect(m.flows.find((f) => f.attrs.sourceRef === "StartEvent_1")?.attrs.targetRef).toBe("Task_intake");
    expect(m.flows.find((f) => f.attrs.targetRef === "EndEvent_1")?.attrs.sourceRef).toBe("Task_compliance_close");
  });

  it("writes each control as a text annotation on its step, labelled replayed or declared-only", () => {
    const controls = charter.nodes.flatMap((n) => n.controls.map((c) => ({ node: n, control: c })));
    expect(m.annotations).toHaveLength(controls.length);
    controls.forEach(({ node, control }, i) => {
      const annotation = m.annotations[i];
      const text = child(annotation, "bpmn:text").text;
      const label = ENFORCEMENT_LABEL[controlEnforcement(control.id)];
      expect(text.startsWith(`${control.id} [${control.kind}; ${label}] `), text).toBe(true);
      expect(text).toContain(xmlText(control.description).replace(/&amp;/g, "&").replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
      if (control.regulatoryRef) expect(text.endsWith(` (${control.regulatoryRef})`)).toBe(true);
      const association = m.associations.find((a) => a.attrs.targetRef === annotation.attrs.id);
      expect(association?.attrs.sourceRef).toBe(`Task_${node.id}`);
    });
    const labels = m.annotations.map((a) => (/\[[a-z_]+; (replayed|declared-only)/.exec(child(a, "bpmn:text").text) ?? [])[1]);
    expect(labels.filter((l) => l === "replayed")).toHaveLength(9);
    expect(labels.filter((l) => l === "declared-only")).toHaveLength(6);
  });

  it("draws a shape for every flow node, inside its lane, with no two shapes overlapping", () => {
    for (const n of m.flowNodes) expect(m.boxOf.has(n.attrs.id), n.attrs.id).toBe(true);
    for (const lane of m.lanes) {
      const laneBox = m.boxOf.get(lane.attrs.id) as Box;
      for (const ref of texts(lane, "bpmn:flowNodeRef")) expect(within(m.boxOf.get(ref) as Box, laneBox), `${ref} in ${lane.attrs.name}`).toBe(true);
    }
    // Lanes are stacked without gaps or overlap.
    const laneBoxes = m.lanes.map((l) => m.boxOf.get(l.attrs.id) as Box).sort((a, b) => a.y - b.y);
    for (let i = 1; i < laneBoxes.length; i++) expect(laneBoxes[i].y).toBe(laneBoxes[i - 1].y + laneBoxes[i - 1].height);
    expect(new Set(laneBoxes.map((b) => `${b.x}:${b.width}`)).size).toBe(1);
    // Flow nodes and annotations never overlap one another; annotations sit below the lanes.
    const solid = [...m.flowNodes, ...m.annotations].map((e) => ({ id: e.attrs.id, box: m.boxOf.get(e.attrs.id) as Box }));
    for (let i = 0; i < solid.length; i++) for (let j = i + 1; j < solid.length; j++) expect(overlap(solid[i].box, solid[j].box), `${solid[i].id} / ${solid[j].id}`).toBe(false);
    const lanesBottom = Math.max(...laneBoxes.map((b) => b.y + b.height));
    for (const a of m.annotations) expect((m.boxOf.get(a.attrs.id) as Box).y).toBeGreaterThan(lanesBottom);
    // Steps read left to right in charter order.
    const xs = charter.nodes.map((n) => (m.boxOf.get(`Task_${n.id}`) as Box).x);
    expect([...xs].sort((a, b) => a - b)).toEqual(xs);
    expect(m.shapes.find((s) => s.attrs.bpmnElement === "Gateway_decision_notice")?.attrs.isMarkerVisible).toBe("true");
    for (const lane of m.lanes) expect(m.shapes.find((s) => s.attrs.bpmnElement === lane.attrs.id)?.attrs.isHorizontal).toBe("true");
  });

  it("draws every flow from its source shape's right edge to its target shape's left edge", () => {
    for (const f of m.flows) {
      const points = m.waypointsOf.get(f.attrs.id) as { x: number; y: number }[];
      const from = m.boxOf.get(f.attrs.sourceRef) as Box;
      const to = m.boxOf.get(f.attrs.targetRef) as Box;
      const first = points[0];
      const last = points[points.length - 1];
      expect(first.x, f.attrs.id).toBe(from.x + from.width);
      expect(first.y >= from.y && first.y <= from.y + from.height, f.attrs.id).toBe(true);
      expect(last.x, f.attrs.id).toBe(to.x);
      expect(last.y >= to.y && last.y <= to.y + to.height, f.attrs.id).toBe(true);
      // Orthogonal segments only.
      for (let i = 1; i < points.length; i++) expect(points[i].x === points[i - 1].x || points[i].y === points[i - 1].y, f.attrs.id).toBe(true);
    }
    for (const a of m.associations) {
      const points = m.waypointsOf.get(a.attrs.id) as { x: number; y: number }[];
      const task = m.boxOf.get(a.attrs.sourceRef) as Box;
      const note = m.boxOf.get(a.attrs.targetRef) as Box;
      expect(points).toHaveLength(2);
      expect(points[0]).toEqual({ x: task.x + task.width / 2, y: task.y + task.height });
      expect(points[1]).toEqual({ x: note.x + note.width / 2, y: note.y });
    }
  });

  it("opens with the version, the canonical hash and the generated-from note, and says what it is not", () => {
    const lines = xml.split("\n");
    expect(lines[0]).toBe(DECLARATION);
    expect(lines[1]).toBe(`<!-- Charter version 1.0.0. Canonical SHA-256 ${canonicalCharterHash(charter)}. ${GENERATED_NOTE} Stamp FINAL. -->`);
    const doc = child(m.process, "bpmn:documentation").text;
    expect(doc).toContain(`Charter version 1.0.0. Canonical SHA-256 ${canonicalCharterHash(charter)}.`);
    expect(doc).toContain("Descriptive, not executable.");
    expect(doc).toContain("The review gate is one user task: a straight-through approval recorded by policy and a decision made by a person are not separate elements here.");
    expect(doc).toContain("Structurally checked, not validated against the BPMN schema.");
    expect(xml).not.toContain("<![CDATA[");
    expect(xml.match(/<\?/g)).toHaveLength(1);
    expect(xml.endsWith("</bpmn:definitions>\n")).toBe(true);
  });

  it("is the same document whatever order the charter's keys were written in", () => {
    const reverse = (value: unknown): unknown =>
      Array.isArray(value) ? value.map(reverse) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reverse(v)])) : value;
    const shuffled = reverse(base()) as ProcessCharter;
    expect(renderBpmn(shuffled, contextFor(base()))).toBe(xml);
    expect(bpmnOf(base())).toBe(xml);
  });
});

/* ───────────────────────────── Amended and mutated charters ───────────────────────────── */

describe("BPMN follows the charter it is given", () => {
  it("an amended charter gains an annotation for each added control, with the routing note on a threshold control", () => {
    const v2 = applyCharterChange(base(), { kind: "add_control", node: "verify", control: { id: "CTRL-PHOTOS", kind: "evidence", description: "Photographs of the damage are on file." } }, { at: AT });
    const v3 = applyCharterChange(v2, { kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 500_000, to: 250_000 }, { at: AT });
    const m = expectStructurallySound(bpmnOf(v3));
    expect(m.annotations).toHaveLength(17);
    expect(m.tasks).toHaveLength(10);
    const noteTexts = m.annotations.map((a) => child(a, "bpmn:text").text);
    expect(noteTexts.some((t) => t.startsWith("CTRL-PHOTOS [evidence; declared-only] Photographs of the damage are on file."))).toBe(true);
    expect(noteTexts.some((t) => t.startsWith("CTRL-THRESHOLD-AUTO-APPROVE-LIMIT [four_eyes; declared-only: the threshold it states is applied by routing; no conformance evaluator replays it] "))).toBe(true);
    expect(bpmnOf(v3).split("\n")[1]).toContain("Charter version 1.2.0.");
    // Annotations stack under their step without overlapping.
    const verify = m.associations.filter((a) => a.attrs.sourceRef === "Task_verify").map((a) => m.boxOf.get(a.attrs.targetRef) as Box);
    expect(verify).toHaveLength(3);
    expect(new Set(verify.map((b) => b.y)).size).toBe(3);
  });

  it("a second branching step gets its own gateway, and a back-flow is still drawn edge to edge", () => {
    const charter = base();
    charter.edges.push({ from: "grade", to: "payment", condition: "fast track" }, { from: "crm_settle", to: "verify", condition: "reopened" });
    const m = expectStructurallySound(bpmnOf(charter));
    expect(m.gateways.map((g) => g.attrs.id).sort()).toEqual(["Gateway_crm_settle", "Gateway_decision_notice", "Gateway_grade"]);
    const fromGrade = m.flows.filter((f) => f.attrs.sourceRef === "Gateway_grade").map((f) => [f.attrs.name, f.attrs.targetRef]);
    expect(fromGrade).toEqual([
      ["routing = straight_through (auto-decide) | human_review (wait)", "Task_human_review"],
      ["fast track", "Task_payment"],
    ]);
    const back = m.flows.find((f) => f.attrs.sourceRef === "Gateway_crm_settle" && f.attrs.targetRef === "Task_verify");
    expect(back?.attrs.name).toBe("reopened");
    const points = m.waypointsOf.get(back?.attrs.id as string) as { x: number; y: number }[];
    const to = m.boxOf.get("Task_verify") as Box;
    expect(points[points.length - 1]).toEqual({ x: to.x, y: to.y + to.height / 2 });
  });

  it("several first steps and last steps all join the single start and end events", () => {
    const charter = base();
    charter.edges = charter.edges.filter((e) => !(e.from === "crm_settle" && e.to === "compliance_close"));
    const m = expectStructurallySound(bpmnOf(charter));
    expect(m.events).toHaveLength(2);
    expect(m.flows.filter((f) => f.attrs.sourceRef === "StartEvent_1").map((f) => f.attrs.targetRef)).toEqual(["Task_intake", "Task_compliance_close"]);
    expect(m.flows.filter((f) => f.attrs.targetRef === "EndEvent_1").map((f) => f.attrs.sourceRef)).toEqual(["Task_crm_settle", "Task_compliance_close"]);
  });

  it("a step in a lane the layout does not know still gets a lane, a task and a shape", () => {
    const charter = base();
    const extra: CharterNode = { ...structuredClone(charter.nodes[1]), id: "appeal" as StepId, label: "Appeal desk", lane: "Appeals" as CharterNode["lane"], agent: "human", controls: [] };
    charter.nodes.push(extra);
    charter.edges.push({ from: "compliance_close", to: "appeal" as StepId });
    const m = expectStructurallySound(bpmnOf(charter));
    expect(m.lanes).toHaveLength(7);
    expect(m.tasks.filter((t) => t.name === "bpmn:userTask").map((t) => t.attrs.name)).toEqual(["Human review gate", "Appeal desk"]);
    expect(texts(m.lanes.find((l) => l.attrs.name === "Appeals") as XmlElement, "bpmn:flowNodeRef")).toEqual(["Task_appeal", "EndEvent_1"]);
  });

  it("drops flows to undeclared steps and self-loops instead of writing a dangling reference", () => {
    const charter = base();
    charter.edges.push({ from: "grade", to: "nowhere" as StepId }, { from: "verify", to: "verify" });
    const m = expectStructurallySound(bpmnOf(charter));
    expect(m.flows).toHaveLength(base().edges.length + 3);
    expect(m.gateways).toHaveLength(1);
  });

  it("element ids come from sanitised step ids, never raw text: colliding and hostile ids stay unique NCNames", () => {
    const charter = base();
    const clone = (id: string, label: string): CharterNode => ({ ...structuredClone(charter.nodes[1]), id: id as StepId, label, controls: [{ id: `x" id="Task_intake`, kind: "evidence", description: "A control whose id tries to add an attribute." }] });
    charter.nodes.push(clone(`a b"<x>`, "First"), clone("a_b__x_", "Second"), clone("", "Third"), clone("Task_intake", "Fourth"));
    charter.edges.push({ from: "compliance_close", to: `a b"<x>` as StepId }, { from: `a b"<x>` as StepId, to: "a_b__x_" as StepId }, { from: "a_b__x_" as StepId, to: "" as StepId }, { from: "" as StepId, to: "Task_intake" as StepId });
    const xml = bpmnOf(charter);
    const m = expectStructurallySound(xml);
    expect(m.tasks).toHaveLength(14);
    expect(m.tasks.slice(10).map((t) => t.attrs.id)).toEqual(["Task_a_b__x_", "Task_a_b__x__2", "Task_x", "Task_Task_intake"]);
    expect(m.tasks.slice(10).map((t) => t.attrs.name)).toEqual(["First", "Second", "Third", "Fourth"]);
    // The hostile control id is text inside its annotation, and no attribute was added anywhere.
    expect(m.tasks.filter((t) => t.attrs.id === "Task_intake")).toHaveLength(1);
    expect(m.annotations.filter((a) => child(a, "bpmn:text").text.startsWith(`x" id="Task_intake [evidence; declared-only]`))).toHaveLength(4);
  });

  it("a charter with nothing in it still yields a well-formed document with no tasks", () => {
    const xml = renderBpmn({} as ProcessCharter, contextFor(base()));
    const m = expectStructurallySound(xml);
    expect(m.tasks).toHaveLength(0);
    expect(m.lanes).toHaveLength(0);
    expect(m.flows).toHaveLength(0);
    expect(m.events).toHaveLength(2);
  });
});

/* ───────────────────────────── The scanner itself ───────────────────────────── */

describe("the test's XML scanner rejects what a parser would", () => {
  const wrap = (inner: string) => `${DECLARATION}\n<bpmn:definitions xmlns:bpmn="urn:x">${inner}</bpmn:definitions>\n`;

  it("accepts a minimal document and decodes entities", () => {
    const root = parseXml(wrap('<bpmn:text id="a" name="&lt;b&gt; &amp; &quot;q&quot;">x &amp; y &#169;</bpmn:text>'));
    expect(root.children[0].attrs.name).toBe('<b> & "q"');
    expect(root.children[0].text).toBe("x & y ©");
  });

  it("rejects malformed input", () => {
    const bad: [string, RegExp][] = [
      ["<a>", /missing XML declaration/],
      [wrap("<bpmn:text>a & b</bpmn:text>"), /bare ampersand/],
      [wrap('<bpmn:text name="a<b"/>'), /not well-formed/],
      [wrap("<bpmn:text>"), /unbalanced/],
      [wrap("<bpmn:text></bpmn:other>"), /unbalanced/],
      [wrap("<![CDATA[x]]>"), /CDATA/],
      [wrap("<bpmn:text>]]></bpmn:text>"), /\]\]>/],
      [wrap("<?pi x?>"), /processing instruction/],
      [wrap("<!DOCTYPE x>"), /markup declaration/],
      [wrap("<!-- a -- b -->"), /inside a comment/],
      [wrap('<bpmn:text id="a" id="b"/>'), /duplicate attribute/],
      [wrap("<evil:text/>"), /undeclared prefix/],
      [wrap(`<bpmn:text>${String.fromCharCode(1)}</bpmn:text>`), /forbidden control character/],
      [`${wrap("")}<bpmn:more/>`, /more than one root/],
      [`${wrap("")}trailing`, /text outside the root/],
    ];
    for (const [xml, message] of bad) expect(() => parseXml(xml), xml.slice(0, 80)).toThrow(message);
  });
});
