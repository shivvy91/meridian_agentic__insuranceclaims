/**
 * Worked Paths — execution variants and the directly-follows overlay (WP2).
 *
 * A variant is the ordered list of a case's completed activities, repeats kept, written as tokens:
 *   - a StepId for a completed step;
 *   - "human_review:auto" or "human_review:human" for the review gate, from who completed it (the straight-through
 *     policy or a person): straight-through is a property of the gate token, not a separate edge;
 *   - the suffix "+info" on the gate token when one or more information requests preceded the decision (any number
 *     of requests collapses to one marker, so loop counts do not split variants); "human_review+info" when the
 *     request is still unanswered;
 *   - the suffix "~" for a skipped step (e.g. "payment~" on a denial);
 *   - a final "(open)" for a case that has not closed, so work in progress never shares a variant with finished runs.
 *
 * The directly-follows count is taken over consecutive completed events of a case, skipped steps excluded (the same
 * rule as the per-claim charter overlay), and each pair is then set-compared with the charter's edges. That
 * comparison ignores edge guards: a pair is "declared" when the charter has an edge between the two steps.
 *
 * What this cannot show: in a code-orchestrated run the order of steps is fixed by the orchestrator, so paths can
 * differ only by retries, skips, reopenings and gate loops. The graph is a conformance result, not a discovery.
 *
 * Pure: no clock, no I/O. Events are ordered by `seq` only.
 */
import type { EventLog, FlowEdge, PathVariant, PathsReport, ProcessCharter, Share, StepId, TraceCase, TraceEvent } from "@/core/types";

/** Final token of a case that has not closed. */
export const OPEN_TOKEN = "(open)";
/** Suffix of a skipped step's token. */
export const SKIP_SUFFIX = "~";
/** Suffix of the gate token when information was requested before the decision. */
export const INFO_SUFFIX = "+info";
/** Separator between tokens in a variant key. */
export const TOKEN_SEPARATOR = ">";

const GATE: StepId = "human_review";

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const pairKey = (from: string, to: string) => `${from}${TOKEN_SEPARATOR}${to}`;

/** Nearest-rank median (the lower middle value for an even count); null for an empty list. */
function medianNearestRank(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length / 2) - 1];
}

interface CaseWalk {
  tokens: string[];
  /** Completed activities in order (skips excluded): the sequence directly-follows pairs are read from. */
  completed: StepId[];
  rework: boolean;
  /** First-to-last event time; null when the case has no events or a timestamp cannot be read. */
  spanMs: number | null;
}

function walkCase(c: TraceCase, events: readonly TraceEvent[]): CaseWalk {
  const tokens: string[] = [];
  const completed: StepId[] = [];
  const seen = new Set<StepId>();
  let rework = false;
  let pendingInfo = false;
  for (const ev of events) {
    if (ev.lifecycle === "info_request") {
      pendingInfo = true;
    } else if (ev.lifecycle === "skip") {
      tokens.push(`${ev.activity}${SKIP_SUFFIX}`);
    } else if (ev.lifecycle === "complete") {
      if (seen.has(ev.activity)) rework = true;
      seen.add(ev.activity);
      completed.push(ev.activity);
      if (ev.activity === GATE) {
        tokens.push(`${GATE}:${ev.resourceType === "human" ? "human" : "auto"}${pendingInfo ? INFO_SUFFIX : ""}`);
        pendingInfo = false;
      } else {
        tokens.push(ev.activity);
      }
    }
  }
  if (pendingInfo) tokens.push(`${GATE}${INFO_SUFFIX}`);
  if (!c.closed) tokens.push(OPEN_TOKEN);

  let spanMs: number | null = null;
  if (events.length > 0) {
    const first = Date.parse(events[0].at);
    const last = Date.parse(events[events.length - 1].at);
    if (!Number.isNaN(first) && !Number.isNaN(last)) spanMs = Math.max(0, last - first);
  }
  return { tokens, completed, rework, spanMs };
}

/** Variants (one per case) and directly-follows counts, set-compared with the charter's declared edges. */
export function computePaths(log: EventLog, charter: ProcessCharter): PathsReport {
  // One entry per case id; events of unknown cases are ignored.
  const cases = new Map<string, TraceCase>();
  for (const c of log.cases) if (!cases.has(c.caseId)) cases.set(c.caseId, c);
  const eventsByCase = new Map<string, { ev: TraceEvent; index: number }[]>();
  for (const id of cases.keys()) eventsByCase.set(id, []);
  log.events.forEach((ev, index) => eventsByCase.get(ev.caseId)?.push({ ev, index }));

  const declaredPairs = new Set(charter.edges.map((e) => pairKey(e.from, e.to)));
  const nodeIndex = new Map(charter.nodes.map((n, i) => [n.id as string, i]));
  const position = (step: string) => nodeIndex.get(step) ?? Number.MAX_SAFE_INTEGER;

  interface Bucket {
    tokens: string[];
    caseIds: string[];
    closedCases: number;
    cycles: number[];
    outcomes: PathVariant["outcomes"];
    reworkCases: number;
    declared: boolean;
  }
  const buckets = new Map<string, Bucket>();
  const edgeCounts = new Map<string, { from: StepId; to: StepId; count: number }>();

  for (const [caseId, c] of cases) {
    const ordered = (eventsByCase.get(caseId) ?? []).sort((a, b) => a.ev.seq - b.ev.seq || a.index - b.index).map(({ ev }) => ev);
    const walk = walkCase(c, ordered);

    let declared = true;
    for (let i = 1; i < walk.completed.length; i++) {
      const from = walk.completed[i - 1];
      const to = walk.completed[i];
      const key = pairKey(from, to);
      const edge = edgeCounts.get(key);
      if (edge) edge.count += 1;
      else edgeCounts.set(key, { from, to, count: 1 });
      if (!declaredPairs.has(key)) declared = false;
    }

    const key = walk.tokens.join(TOKEN_SEPARATOR);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { tokens: walk.tokens, caseIds: [], closedCases: 0, cycles: [], outcomes: { approved: 0, denied: 0, open: 0 }, reworkCases: 0, declared };
      buckets.set(key, bucket);
    }
    bucket.caseIds.push(caseId);
    if (c.closed) {
      bucket.closedCases += 1;
      if (walk.spanMs !== null) bucket.cycles.push(walk.spanMs);
    }
    const outcome = c.attributes.outcome;
    bucket.outcomes[outcome === "approved" || outcome === "denied" ? outcome : "open"] += 1;
    if (walk.rework) bucket.reworkCases += 1;
  }

  const variants: PathVariant[] = [...buckets.entries()]
    .map(([key, b]) => ({
      key,
      tokens: b.tokens,
      cases: b.caseIds.length,
      caseIds: [...b.caseIds].sort(byText),
      closedCases: b.closedCases,
      medianCycleMs: medianNearestRank(b.cycles),
      outcomes: b.outcomes,
      reworkCases: b.reworkCases,
      declared: b.declared,
    }))
    .sort((a, b) => b.cases - a.cases || b.closedCases - a.closedCases || byText(a.key, b.key));

  const edges: FlowEdge[] = [...edgeCounts.values()]
    .map((e) => ({ from: e.from, to: e.to, count: e.count, declared: declaredPairs.has(pairKey(e.from, e.to)) }))
    .sort((a, b) => position(a.from) - position(b.from) || position(a.to) - position(b.to) || byText(a.from, b.from) || byText(a.to, b.to));

  const untraversed = charter.edges.filter((e) => !edgeCounts.has(pairKey(e.from, e.to))).map((e) => ({ from: e.from, to: e.to }));

  return {
    caseCount: cases.size,
    closedCaseCount: [...cases.values()].filter((c) => c.closed).length,
    variants,
    edges,
    untraversed,
  };
}

/* ───────────────────────────── Reading a variant ───────────────────────────── */

/** One token of a variant, taken apart for display. */
export interface PathToken {
  token: string;
  /** The step the token is about; undefined for the "(open)" marker. */
  step?: StepId;
  /** Who completed the review gate, when the token is a completed gate. */
  gate?: "auto" | "human";
  info: boolean;
  skipped: boolean;
  open: boolean;
}

export function parsePathToken(token: string): PathToken {
  if (token === OPEN_TOKEN) return { token, info: false, skipped: false, open: true };
  let rest = token;
  const skipped = rest.endsWith(SKIP_SUFFIX);
  if (skipped) rest = rest.slice(0, -SKIP_SUFFIX.length);
  const info = rest.endsWith(INFO_SUFFIX);
  if (info) rest = rest.slice(0, -INFO_SUFFIX.length);
  const [step, who] = rest.split(":");
  const gate = who === "auto" || who === "human" ? who : undefined;
  return { token, step: step as StepId, ...(gate ? { gate } : {}), info, skipped, open: false };
}

/**
 * A one-line reading of a variant: how the gate was passed, what was skipped, whether steps repeated, whether the
 * case is still open. Derived from the tokens only (no judgment about whether the path is good or bad).
 */
export function describeVariant(tokens: readonly string[]): string {
  const parsed = tokens.map(parsePathToken);
  const parts: string[] = [];
  const gates = parsed.filter((t) => t.step === GATE && !t.skipped);
  const decided = gates.filter((t) => t.gate !== undefined);
  if (decided.length > 0) {
    const last = decided[decided.length - 1];
    const info = decided.some((t) => t.info);
    parts.push(last.gate === "auto" ? "Straight-through at the gate" : info ? "Human decision after an information request" : "Human decision at the gate");
  } else if (gates.some((t) => t.info)) {
    parts.push("Information requested, no decision yet");
  } else if (parsed.some((t) => t.open)) {
    parts.push("No gate decision yet");
  }
  const skipped = parsed.filter((t) => t.skipped && t.step).map((t) => t.step as string);
  if (skipped.length > 0) parts.push(`${[...new Set(skipped)].join(", ")} skipped`);
  const counts = new Map<string, number>();
  for (const t of parsed) if (t.step && !t.skipped && !(t.step === GATE && t.gate === undefined)) counts.set(t.step, (counts.get(t.step) ?? 0) + 1);
  const repeated = [...counts.entries()].filter(([, n]) => n > 1).map(([step, n]) => `${step} ×${n}`);
  if (repeated.length > 0) parts.push(`rework: ${repeated.join(", ")}`);
  if (parsed.some((t) => t.open)) parts.push("still open");
  return parts.length > 0 ? parts.join(" · ") : "No completed steps";
}

/** The most common path among closed runs: the variant, its share of closed runs, and how many other closed variants tie with it. */
export interface MostCommonPath {
  variant: PathVariant;
  share: Share;
  /** Other closed-run variants with the same number of cases (0 = a single most common path). */
  tiedWith: number;
}

/** Undefined when nothing has closed. Ties keep the report's order (by key), and are reported, not hidden. */
export function mostCommonPath(report: PathsReport): MostCommonPath | undefined {
  const closed = report.variants.filter((v) => v.closedCases > 0);
  if (closed.length === 0) return undefined;
  const top = closed.reduce((best, v) => (v.closedCases > best.closedCases ? v : best), closed[0]);
  return {
    variant: top,
    share: { hits: top.closedCases, n: report.closedCaseCount },
    tiedWith: closed.filter((v) => v !== top && v.closedCases === top.closedCases).length,
  };
}

/** Per step: how many times it completed and how many times it was skipped, summed over every case. */
export function stepTallies(report: PathsReport): Map<string, { completed: number; skipped: number }> {
  const tallies = new Map<string, { completed: number; skipped: number }>();
  for (const v of report.variants) {
    for (const t of v.tokens.map(parsePathToken)) {
      // The unanswered-request marker ("human_review+info") is not a completion.
      if (!t.step || (t.step === GATE && t.gate === undefined && !t.skipped)) continue;
      const tally = tallies.get(t.step) ?? { completed: 0, skipped: 0 };
      if (t.skipped) tally.skipped += v.cases;
      else tally.completed += v.cases;
      tallies.set(t.step, tally);
    }
  }
  return tallies;
}
