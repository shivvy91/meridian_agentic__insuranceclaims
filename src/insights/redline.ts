/**
 * Charter Redline — what changed between two versions of the Process Charter, and which accepted amendment stands
 * behind each change (WP5).
 *
 * `diffCharters(a, b, amendments)` compares two charter documents structurally:
 *   - steps (nodes) are matched by id; a field that differs is one `node_changed` row, as is a step that exists on
 *     one side only, a change in the relative order of the steps both sides share, and a changed charter name,
 *     description or id (those rows carry no `node`);
 *   - controls are matched by id across the whole charter: `control_added`, `control_removed`, or `control_changed`
 *     when the description, kind, regulatory reference or host step differs. The order of controls inside a step
 *     carries no meaning and is not compared;
 *   - governed thresholds are read with `charterThresholds` (malformed values are ignored there): `threshold_changed`;
 *   - flows (edges) are matched by from -> to and guard: `edge_added` / `edge_removed`. A changed guard is the old
 *     flow removed and the new one added.
 * Version, `updatedAt` and the changelog itself are not compared: the changelog is the evidence the attribution
 * reads, not a subject of the redline.
 *
 * Attribution is a replay, not a guess. The changelog entries of `b` whose version lies in (a.version, b.version]
 * are taken in order; for each entry that names an ACCEPTED amendment, that amendment's stored change is applied to
 * a copy of `a` with the same pure function acceptance uses (`applyCharterChange`). A difference between `a` and `b`
 * that the replayed charter reproduces exactly is attributed to the last entry that touched it (version, amendment
 * id, resolver). Everything else goes to `unattributed`:
 *   - a difference between `a` and `b` that the replay does not reproduce (a hand-edited snapshot, an entry with no
 *     amendment, an amendment that is not accepted or whose change cannot be applied), and
 *   - a change the replay makes that `b` does not hold (an accepted amendment whose effect is missing from the
 *     snapshot), written as the difference between the replayed charter and `b`.
 * `deltas` and `unattributed` are disjoint. On a store that was only ever changed through amendments, `unattributed`
 * is empty; it is the list that should stay empty.
 *
 * Why an accepted "Added control …" can appear as `control_changed`: acceptance upserts a control by id, so
 * re-adding an existing id (a second move of the same governed threshold, for example) replaces its text. The
 * changelog entry still says "Added" or "Adjusted"; the redline reports what happened to the document.
 *
 * Attribution reads forward. With `a` at or after `b` there is no changelog range to replay and every difference is
 * unattributed; callers put the older version first.
 *
 * Pure: no clock, no I/O; the inputs are not modified. Charters are data at rest, so every field is read defensively.
 */
import { applyCharterChange, charterThresholds, formatThreshold, parseCharterChange, THRESHOLD_KEYS } from "@/agents/assayer/charter";
import type { CharterAmendment, CharterDelta, CharterRedline, ProcessCharter, RoutingThresholdKey, StepId } from "@/core/types";
import { compareVersions, parseSemver } from "./versions";

/* ───────────────────────────── Reading a charter defensively ───────────────────────────── */

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A stored value as display text. Strings pass through; other scalars are printed; anything else is named, not dumped. */
function text(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v === undefined || v === null) return "";
  return "[not text]";
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** A key that stays unique when an id is repeated: "x", then "x#2", "x#3"… */
function uniqueKey(seen: Map<string, number>, base: string): string {
  const n = (seen.get(base) ?? 0) + 1;
  seen.set(base, n);
  return n === 1 ? base : `${base}#${n}`;
}

const NODE_FIELDS = ["label", "agent", "lane", "description", "expectedDurationMins"] as const;
const CHARTER_FIELDS = ["id", "name", "description"] as const;

interface FlatControl {
  id: string;
  node: string;
  /** What is compared: host step, description, kind, regulatory reference. */
  compared: string;
  /** What is shown: "<description> [<kind>; <regulatory reference>]". */
  shown: string;
}

interface FlatNode {
  id: string;
  index: number;
  fields: Map<string, string>;
  summary: string;
}

interface FlatCharter {
  fields: Map<string, string>;
  nodes: Map<string, FlatNode>;
  order: string[];
  controls: Map<string, FlatControl>;
  thresholds: Map<RoutingThresholdKey, number>;
  edges: Map<string, { from: string; to: string; shown: string }>;
}

/** "<description> [<kind>; <regulatory reference>]": the one-line form of a control that the word diff runs over. */
export function controlText(control: { description?: unknown; kind?: unknown; regulatoryRef?: unknown }): string {
  const tags = [text(control.kind), text(control.regulatoryRef)].filter((t) => t !== "");
  const description = text(control.description);
  return tags.length > 0 ? `${description} [${tags.join("; ")}]`.trim() : description;
}

function flatten(charter: ProcessCharter): FlatCharter {
  const raw: Record<string, unknown> = isRecord(charter) ? (charter as unknown as Record<string, unknown>) : {};
  const fields = new Map<string, string>(CHARTER_FIELDS.map((f) => [f, text(raw[f])]));

  const nodes = new Map<string, FlatNode>();
  const controls = new Map<string, FlatControl>();
  const nodeKeys = new Map<string, number>();
  const controlKeys = new Map<string, number>();
  const order: string[] = [];
  list(raw.nodes).forEach((n, index) => {
    if (!isRecord(n)) return;
    const id = uniqueKey(nodeKeys, text(n.id));
    order.push(id);
    nodes.set(id, {
      id,
      index,
      fields: new Map(NODE_FIELDS.map((f) => [f, text(n[f])])),
      summary: `${text(n.label)} (${[text(n.agent), text(n.lane)].filter(Boolean).join(", ")})`.trim(),
    });
    for (const c of list(n.controls)) {
      if (!isRecord(c)) continue;
      const controlId = text(c.id);
      controls.set(uniqueKey(controlKeys, controlId), {
        id: controlId,
        node: id,
        compared: JSON.stringify([id, text(c.description), text(c.kind), text(c.regulatoryRef)]),
        shown: controlText(c),
      });
    }
  });

  const thresholds = new Map<RoutingThresholdKey, number>();
  const governed = isRecord(charter) ? charterThresholds(charter) : {};
  for (const key of THRESHOLD_KEYS) {
    const v = governed[key];
    if (typeof v === "number") thresholds.set(key, v);
  }

  const edges = new Map<string, { from: string; to: string; shown: string }>();
  const edgeKeys = new Map<string, number>();
  for (const e of list(raw.edges)) {
    if (!isRecord(e)) continue;
    const from = text(e.from);
    const to = text(e.to);
    const condition = text(e.condition);
    edges.set(uniqueKey(edgeKeys, JSON.stringify([from, to, condition])), { from, to, shown: `${from} → ${to}${condition ? ` [${condition}]` : ""}` });
  }

  return { fields, nodes, order, controls, thresholds, edges };
}

/* ───────────────────────────── Structural difference ───────────────────────────── */

/** One difference with a stable identity (what it is about), so two diffs can be compared key by key. */
interface Raw {
  key: string;
  delta: CharterDelta;
  /** Position for display: charter-level rows, then steps in order, then flows, then step order. */
  rank: [number, number, string];
}

const CHARTER_RANK = -1;
const EDGE_RANK = 1_000_000;
const ORDER_RANK = 1_000_001;

const asStep = (id: string) => id as StepId;

function rawDiff(x: ProcessCharter, y: ProcessCharter): Raw[] {
  const a = flatten(x);
  const b = flatten(y);
  const out: Raw[] = [];

  // Where a step sits for display: its position in `y`, or after y's steps (in x's order) when it was removed.
  const position = (node: string): number => b.nodes.get(node)?.index ?? b.order.length + (a.nodes.get(node)?.index ?? 0);

  for (const field of CHARTER_FIELDS) {
    const before = a.fields.get(field) ?? "";
    const after = b.fields.get(field) ?? "";
    if (before !== after) out.push({ key: `charter:${field}`, delta: { kind: "node_changed", before: `charter ${field}: ${before}`, after: `charter ${field}: ${after}` }, rank: [CHARTER_RANK, 0, field] });
  }

  for (const id of new Set([...a.order, ...b.order])) {
    const before = a.nodes.get(id);
    const after = b.nodes.get(id);
    if (before && after) {
      for (const field of NODE_FIELDS) {
        const from = before.fields.get(field) ?? "";
        const to = after.fields.get(field) ?? "";
        if (from !== to) out.push({ key: `node:${id}:${field}`, delta: { kind: "node_changed", node: asStep(id), before: `${field}: ${from}`, after: `${field}: ${to}` }, rank: [position(id), 0, field] });
      }
    } else if (after) {
      out.push({ key: `node:${id}`, delta: { kind: "node_changed", node: asStep(id), after: `step added: ${after.summary}` }, rank: [position(id), 0, ""] });
    } else if (before) {
      out.push({ key: `node:${id}`, delta: { kind: "node_changed", node: asStep(id), before: `step removed: ${before.summary}` }, rank: [position(id), 0, ""] });
    }
  }

  for (const key of THRESHOLD_KEYS) {
    const from = a.thresholds.get(key);
    const to = b.thresholds.get(key);
    if (from === to) continue;
    out.push({
      key: `threshold:${key}`,
      delta: {
        kind: "threshold_changed",
        node: "grade",
        thresholdKey: key,
        ...(from !== undefined ? { before: formatThreshold(key, from) } : {}),
        ...(to !== undefined ? { after: formatThreshold(key, to) } : {}),
      },
      rank: [position("grade"), 1, key],
    });
  }

  for (const key of new Set([...a.controls.keys(), ...b.controls.keys()])) {
    const before = a.controls.get(key);
    const after = b.controls.get(key);
    if (before && after) {
      if (before.compared === after.compared) continue;
      const moved = before.node !== after.node;
      out.push({
        key: `control:${key}`,
        delta: {
          kind: "control_changed",
          node: asStep(after.node),
          controlId: after.id,
          before: moved ? `${before.shown} (on step ${before.node})` : before.shown,
          after: moved ? `${after.shown} (on step ${after.node})` : after.shown,
        },
        rank: [position(after.node), 2, key],
      });
    } else if (after) {
      out.push({ key: `control:${key}`, delta: { kind: "control_added", node: asStep(after.node), controlId: after.id, after: after.shown }, rank: [position(after.node), 2, key] });
    } else if (before) {
      out.push({ key: `control:${key}`, delta: { kind: "control_removed", node: asStep(before.node), controlId: before.id, before: before.shown }, rank: [position(before.node), 2, key] });
    }
  }

  for (const key of new Set([...a.edges.keys(), ...b.edges.keys()])) {
    const before = a.edges.get(key);
    const after = b.edges.get(key);
    if (before && after) continue;
    // Flows read in charter order (from, then to); for one pair of steps the removed flow precedes the added one.
    const edgeRank = (e: { from: string; to: string }, added: boolean): Raw["rank"] => [EDGE_RANK, position(e.from), `${String(position(e.to)).padStart(7, "0")}:${added ? 1 : 0}:${key}`];
    if (after) out.push({ key: `edge:${key}`, delta: { kind: "edge_added", node: asStep(after.from), after: after.shown }, rank: edgeRank(after, true) });
    else if (before) out.push({ key: `edge:${key}`, delta: { kind: "edge_removed", node: asStep(before.from), before: before.shown }, rank: edgeRank(before, false) });
  }

  // Step order is the reference sequence conformance replays against, so a reorder is a change even when no step
  // changed. Only the steps both sides have are compared; additions and removals are reported above.
  const sharedBefore = a.order.filter((id) => b.nodes.has(id));
  const sharedAfter = b.order.filter((id) => a.nodes.has(id));
  if (sharedBefore.join("\u0000") !== sharedAfter.join("\u0000")) {
    out.push({ key: "order", delta: { kind: "node_changed", before: `step order: ${sharedBefore.join(" > ")}`, after: `step order: ${sharedAfter.join(" > ")}` }, rank: [ORDER_RANK, 0, ""] });
  }

  return out.sort((p, q) => p.rank[0] - q.rank[0] || p.rank[1] - q.rank[1] || byText(p.rank[2], q.rank[2]) || byText(p.key, q.key));
}

/* ───────────────────────────── Attribution ───────────────────────────── */

type ChangelogEntry = ProcessCharter["changelog"][number];

/** True when both are semver and `v` is strictly later than `w`. Anything unparseable is never "later". */
function isLater(v: unknown, w: unknown): boolean {
  return typeof v === "string" && typeof w === "string" && parseSemver(v) !== undefined && parseSemver(w) !== undefined && compareVersions(v, w) > 0;
}

/** Changelog entries of `charter` with a version in (from, to], oldest first. */
function entriesBetween(charter: ProcessCharter, from: string, to: string): ChangelogEntry[] {
  return list(charter?.changelog)
    .filter((e): e is ChangelogEntry => isRecord(e) && typeof e.version === "string" && isLater(e.version, from) && !isLater(e.version, to))
    .map((entry, index) => ({ entry, index }))
    .sort((p, q) => compareVersions(p.entry.version, q.entry.version) || p.index - q.index)
    .map(({ entry }) => entry);
}

const acceptedById = (amendments: readonly CharterAmendment[]): Map<string, CharterAmendment> =>
  new Map(list(amendments).filter((p): p is CharterAmendment => isRecord(p) && typeof p.id === "string" && p.status === "accepted").map((p) => [p.id, p]));

/**
 * The accepted amendment the changelog names for `version`, read from `charter`'s own changelog. Undefined when the
 * entry is missing, names no amendment, or names one that is not accepted.
 */
export function amendmentBehindVersion(charter: ProcessCharter, amendments: readonly CharterAmendment[], version: string): CharterAmendment | undefined {
  const entry = list(charter?.changelog).find((e): e is ChangelogEntry => isRecord(e) && e.version === version);
  return typeof entry?.proposalId === "string" ? acceptedById(amendments).get(entry.proposalId) : undefined;
}

/** The redline from `a` to `b`: attributed changes in `deltas`, everything no accepted amendment explains in `unattributed`. */
export function diffCharters(a: ProcessCharter, b: ProcessCharter, amendments: readonly CharterAmendment[]): CharterRedline {
  const from = text(a?.version);
  const to = text(b?.version);
  const actual = rawDiff(a, b);

  // Replay the accepted amendments the changelog names for (from, to] onto `a`, remembering what each one touched.
  const accepted = acceptedById(amendments);
  const lastTouch = new Map<string, NonNullable<CharterDelta["attributedTo"]>>();
  let replayed: ProcessCharter = a;
  for (const entry of entriesBetween(b, from, to)) {
    const amendment = typeof entry.proposalId === "string" ? accepted.get(entry.proposalId) : undefined;
    if (!amendment) continue;
    let next: ProcessCharter;
    try {
      next = applyCharterChange(replayed, parseCharterChange(amendment.change), { at: text(entry.at), proposalId: amendment.id });
    } catch {
      // A change that cannot be applied explains nothing; whatever the snapshot holds for it stays unattributed.
      continue;
    }
    const attribution = { version: entry.version, proposalId: amendment.id, ...(typeof amendment.resolvedBy === "string" && amendment.resolvedBy.trim() !== "" ? { resolvedBy: amendment.resolvedBy } : {}) };
    for (const touched of rawDiff(replayed, next)) lastTouch.set(touched.key, attribution);
    replayed = next;
  }

  // What the snapshot holds beyond (or short of) the replay.
  const residual = rawDiff(replayed, b);
  const residualKeys = new Set(residual.map((r) => r.key));
  const actualKeys = new Set(actual.map((r) => r.key));

  const deltas: CharterDelta[] = [];
  const unattributed: CharterDelta[] = [];
  for (const r of actual) {
    const attribution = residualKeys.has(r.key) ? undefined : lastTouch.get(r.key);
    if (attribution) deltas.push({ ...r.delta, attributedTo: attribution });
    else unattributed.push(r.delta);
  }
  // An accepted change the snapshot does not hold: invisible between `a` and `b`, so it is written against the replay.
  for (const r of residual) if (!actualKeys.has(r.key)) unattributed.push(r.delta);

  return { from, to, deltas, unattributed };
}

/* ───────────────────────────── Reading a redline ───────────────────────────── */

export const DELTA_LABELS: Record<CharterDelta["kind"], string> = {
  control_added: "Control added",
  control_changed: "Control changed",
  control_removed: "Control removed",
  threshold_changed: "Threshold moved",
  edge_added: "Flow added",
  edge_removed: "Flow removed",
  node_changed: "Step changed",
};

/** The label of a row: `node_changed` without a step is a change to the charter itself (name, description, step order). */
export function deltaLabel(delta: Pick<CharterDelta, "kind" | "node" | "before" | "after">): string {
  if (delta.kind !== "node_changed") return DELTA_LABELS[delta.kind];
  if (!delta.node) return "Charter changed";
  if (delta.before === undefined) return "Step added";
  if (delta.after === undefined) return "Step removed";
  return DELTA_LABELS.node_changed;
}

/** What a row is about: the control id, the threshold key, or nothing for step- and flow-level rows. */
export function deltaSubject(delta: Pick<CharterDelta, "controlId" | "thresholdKey">): string | undefined {
  return delta.controlId ?? delta.thresholdKey;
}

/** One line per delta for terminals and logs: "Control added CTRL-X on verify: <after>". */
export function describeDelta(delta: CharterDelta): string {
  const subject = deltaSubject(delta);
  const where = delta.node ? ` on ${delta.node}` : "";
  const change = delta.before !== undefined && delta.after !== undefined ? `${delta.before} → ${delta.after}` : (delta.after ?? delta.before ?? "");
  return `${deltaLabel(delta)}${subject ? ` ${subject}` : ""}${where}${change ? `: ${change}` : ""}`;
}

/* ───────────────────────────── Word-level text difference ───────────────────────────── */

export interface WordDiffSegment {
  op: "same" | "removed" | "added";
  text: string;
}

/** Above this many table cells the word diff is not attempted and the two texts are shown whole. */
export const MAX_DIFF_CELLS = 1_000_000;

const words = (s: unknown): string[] => (typeof s === "string" ? s.split(/\s+/).filter((w) => w !== "") : []);

/**
 * Word-level difference by longest common subsequence over whitespace-separated tokens. Segments come back in
 * reading order; within a replaced stretch the removed words precede the added ones. Whitespace is normalised to
 * single spaces. Texts too long to compare within MAX_DIFF_CELLS are returned whole (all removed, all added).
 */
export function diffWords(before: string, after: string): WordDiffSegment[] {
  const x = words(before);
  const y = words(after);
  const n = x.length;
  const m = y.length;
  const whole = (): WordDiffSegment[] => [...(n > 0 ? [{ op: "removed" as const, text: x.join(" ") }] : []), ...(m > 0 ? [{ op: "added" as const, text: y.join(" ") }] : [])];
  if (n === 0 || m === 0 || n * m > MAX_DIFF_CELLS) return whole();

  // lcs[i * (m + 1) + j] = length of the longest common subsequence of x[i..] and y[j..].
  const width = m + 1;
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] = x[i] === y[j] ? lcs[(i + 1) * width + j + 1] + 1 : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }

  const out: WordDiffSegment[] = [];
  let removed: string[] = [];
  let added: string[] = [];
  let same: string[] = [];
  const flushChange = () => {
    if (removed.length > 0) out.push({ op: "removed", text: removed.join(" ") });
    if (added.length > 0) out.push({ op: "added", text: added.join(" ") });
    removed = [];
    added = [];
  };
  const flushSame = () => {
    if (same.length > 0) out.push({ op: "same", text: same.join(" ") });
    same = [];
  };

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      flushChange();
      same.push(x[i]);
      i += 1;
      j += 1;
    } else {
      flushSame();
      if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) removed.push(x[i++]);
      else added.push(y[j++]);
    }
  }
  flushSame();
  while (i < n) removed.push(x[i++]);
  while (j < m) added.push(y[j++]);
  flushChange();
  return out;
}
