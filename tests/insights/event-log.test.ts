/**
 * Trace Register (src/insights/event-log.ts) and its XES export (src/insights/xes.ts).
 *
 * Hand-built ledger rows pin the mapping rules (ordering by seq, lifecycle values, attempts, the degraded fallback,
 * hostile input); a run through the real pipeline pins that the mapping matches what the orchestrator writes.
 */
import { describe, expect, it } from "vitest";
import { makeInsightDeps, scenarioSubmission, TEST_NOW } from "../helpers";
import { DEFAULT_PROCESS_CHARTER } from "@/agents/assayer/charter";
import type { AuditEvent, ClaimRecord, EventLog, GradeReport, StepId, TraceEvent } from "@/core/types";
import { buildEventLog, caseAttributesOf, fraudBandOf, LIFECYCLE_BY_ACTION, payoutBandOf, summarizeEventLog } from "@/insights/event-log";
import { toXes, XES_TRANSITION, xmlAttr } from "@/insights/xes";
import { makeClaimFixture, makeGrade } from "../ui/fixtures";

const CHARTER = DEFAULT_PROCESS_CHARTER;
/** Every hand-built row carries this one timestamp: order must come from seq, never from time. */
const FROZEN = "2026-11-29T12:00:00.000Z";

function row(seq: number, claimId: string | undefined, action: string, step?: StepId, extra: Partial<AuditEvent> = {}): AuditEvent {
  return {
    seq,
    id: `evt_${seq}`,
    ts: FROZEN,
    claimId,
    actor: { type: "agent", id: "intake-agent" },
    action,
    category: "workflow",
    step,
    mode: "system",
    detail: {},
    prevHash: "",
    hash: "",
    ...extra,
  };
}

const claim = (id: string, overrides: Partial<ClaimRecord> = {}): ClaimRecord => makeClaimFixture({ id, ...overrides });

function shuffled<T>(items: readonly T[]): T[] {
  // A fixed permutation (reverse, then interleave): deterministic, and never the identity for 3+ items.
  const reversed = [...items].reverse();
  return [...reversed.filter((_, i) => i % 2 === 1), ...reversed.filter((_, i) => i % 2 === 0)];
}

const eventsOf = (log: EventLog, caseId: string): TraceEvent[] => log.events.filter((e) => e.caseId === caseId);
const shape = (events: readonly TraceEvent[]) => events.map((e) => `${e.activity}:${e.lifecycle}`);

describe("buildEventLog — ordering", () => {
  const rows = [
    row(1, "CLM-A", "step.started", "intake", { detail: { attempt: 1 } }),
    row(2, "CLM-A", "step.completed", "intake", { detail: { attempt: 1, durationMs: 0 } }),
    row(3, "CLM-B", "step.started", "intake", { detail: { attempt: 1 } }),
    row(4, "CLM-A", "step.started", "crm_open", { detail: { attempt: 1 } }),
    row(5, "CLM-B", "step.completed", "intake", { detail: { attempt: 1, durationMs: 0 } }),
    row(6, "CLM-A", "step.completed", "crm_open", { detail: { attempt: 1, durationMs: 0 } }),
  ];
  const claims = [claim("CLM-A"), claim("CLM-B")];

  it("orders strictly by ledger seq when every timestamp is identical, whatever order the rows arrive in", () => {
    const log = buildEventLog(claims, shuffled(rows), CHARTER);
    expect(log.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(new Set(log.events.map((e) => e.at))).toEqual(new Set([FROZEN]));
    expect(shape(eventsOf(log, "CLM-A"))).toEqual(["intake:start", "intake:complete", "crm_open:start", "crm_open:complete"]);
  });

  it("does not let a timestamp override seq (a later seq with an earlier time stays later)", () => {
    const skewed = rows.map((r) => (r.seq === 6 ? { ...r, ts: "2020-01-01T00:00:00.000Z" } : r));
    expect(buildEventLog(claims, skewed, CHARTER).events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("is deterministic: the same input gives a deep-equal log, and claim order does not matter", () => {
    const a = buildEventLog(claims, rows, CHARTER);
    const b = buildEventLog(claims, rows, CHARTER);
    const c = buildEventLog([...claims].reverse(), shuffled(rows), CHARTER);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(a.cases.map((x) => x.caseId)).toEqual(["CLM-A", "CLM-B"]);
  });

  it("does not mutate its inputs", () => {
    const frozenRows = rows.map((r) => Object.freeze({ ...r, detail: Object.freeze({ ...r.detail }) }));
    const before = JSON.stringify(claims);
    expect(() => buildEventLog(Object.freeze([...claims]), Object.freeze(frozenRows), CHARTER)).not.toThrow();
    expect(JSON.stringify(claims)).toBe(before);
  });
});

describe("buildEventLog — lifecycle mapping", () => {
  it("maps each step-level ledger action to its documented lifecycle value", () => {
    expect([...LIFECYCLE_BY_ACTION.entries()]).toEqual([
      ["step.started", "start"],
      ["step.completed", "complete"],
      ["step.waiting", "suspend"],
      ["step.skipped", "skip"],
      ["step.failed", "fail"],
      ["step.reopened", "reopen"],
      ["review.info_requested", "info_request"],
    ]);
    const actions = [...LIFECYCLE_BY_ACTION.keys()];
    const rows = actions.map((action, i) => row(i + 1, "CLM-A", action, "human_review"));
    const log = buildEventLog([claim("CLM-A")], rows, CHARTER);
    expect(log.events.map((e) => e.lifecycle)).toEqual(["start", "complete", "suspend", "skip", "fail", "reopen", "info_request"]);
  });

  it("a retried step yields separate start/complete pairs with attempts 1 and 2", () => {
    const rows = [
      row(1, "CLM-A", "step.started", "payment", { detail: { attempt: 1, agent: "payment-agent" } }),
      row(2, "CLM-A", "step.failed", "payment", { mode: "mock", detail: { attempt: 1, durationMs: 12, error: "declined" } }),
      row(3, "CLM-A", "step.started", "payment", { detail: { attempt: 2, agent: "payment-agent" } }),
      row(4, "CLM-A", "step.completed", "payment", { mode: "mock", detail: { attempt: 2, durationMs: 30 } }),
    ];
    const events = buildEventLog([claim("CLM-A")], rows, CHARTER).events;
    expect(events.map((e) => [e.lifecycle, e.attempt])).toEqual([
      ["start", 1],
      ["fail", 1],
      ["start", 2],
      ["complete", 2],
    ]);
    expect(events.map((e) => e.durationMs)).toEqual([undefined, 12, undefined, 30]);
    expect(events.map((e) => e.mode)).toEqual(["system", "mock", "system", "mock"]);
  });

  it("a reopened step keeps its earlier execution and reads the attempt count from `attempts`", () => {
    const rows = [
      row(1, "CLM-A", "step.started", "crm_settle", { detail: { attempt: 1 } }),
      row(2, "CLM-A", "step.completed", "crm_settle", { detail: { attempt: 1 } }),
      row(3, "CLM-A", "step.reopened", "crm_settle", { actor: { type: "system", id: "stripe-webhook" }, detail: { from: "completed", attempts: 1, reason: "payout returned" } }),
      row(4, "CLM-A", "step.started", "crm_settle", { detail: { attempt: 2 } }),
      row(5, "CLM-A", "step.completed", "crm_settle", { detail: { attempt: 2 } }),
    ];
    const events = buildEventLog([claim("CLM-A")], rows, CHARTER).events;
    expect(events.map((e) => [e.lifecycle, e.attempt])).toEqual([
      ["start", 1],
      ["complete", 1],
      ["reopen", 1],
      ["start", 2],
      ["complete", 2],
    ]);
    expect(events[2]).toMatchObject({ resource: "stripe-webhook", resourceType: "system" });
  });

  it("an information request is an info_request event on human_review, attributed to the reviewer", () => {
    const reviewer = { type: "human" as const, id: "siu.ortega" };
    const rows = [
      row(1, "CLM-A", "step.waiting", "human_review", { actor: { type: "human", id: "review-queue" }, mode: "human", detail: { attempt: 1 } }),
      row(2, "CLM-A", "review.info_requested", "human_review", { actor: reviewer, category: "decision", mode: "human", detail: { items: 3 } }),
      // Filed without a step: still an event on the gate.
      row(3, "CLM-A", "review.info_requested", undefined, { actor: reviewer, category: "decision", mode: "human", detail: { items: 1 } }),
      row(4, "CLM-A", "step.completed", "human_review", { actor: reviewer, mode: "human", detail: { attempt: 1 } }),
    ];
    const events = buildEventLog([claim("CLM-A")], rows, CHARTER).events;
    expect(shape(events)).toEqual(["human_review:suspend", "human_review:info_request", "human_review:info_request", "human_review:complete"]);
    expect(events[1]).toMatchObject({ resource: "siu.ortega", resourceType: "human", mode: "human" });
    expect(events[1].attempt).toBeUndefined();
  });
});

describe("buildEventLog — what is left out", () => {
  it("ignores rows that are not step-level, belong to no known claim, or name no known step", () => {
    const rows = [
      row(1, "CLM-A", "claim.received"),
      row(2, "CLM-A", "llm.generate", "intake", { category: "llm" }),
      row(3, "CLM-A", "payment.status_changed", undefined, { category: "payment" }),
      row(4, "CLM-GONE", "step.completed", "intake"),
      row(5, undefined, "step.completed", "intake"),
      row(6, "CLM-A", "step.completed", "not_a_step" as StepId),
      row(7, "CLM-A", "step.completed", undefined),
      row(8, "CLM-A", "step.completed", "intake"),
    ];
    const log = buildEventLog([claim("CLM-A")], rows, CHARTER);
    expect(log.events.map((e) => e.seq)).toEqual([8]);
  });

  it("is not fooled by action names that collide with object prototype members", () => {
    const hostile = ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"].map((action, i) => row(i + 1, "CLM-A", action, "intake"));
    const log = buildEventLog([claim("CLM-A")], [...hostile, row(9, "CLM-A", "step.started", "intake")], CHARTER);
    expect(shape(log.events)).toEqual(["intake:start"]);
  });

  it("drops malformed numbers and actors instead of copying them into the log", () => {
    const rows = [
      row(1, "CLM-A", "step.completed", "intake", { detail: { attempt: "2", durationMs: -5 } }),
      row(2, "CLM-A", "step.completed", "crm_open", { detail: { attempt: 1.5, durationMs: Number.NaN } }),
      row(3, "CLM-A", "step.completed", "acknowledge", { detail: null as unknown as Record<string, unknown> }),
      row(4, "CLM-A", "step.completed", "verify", { actor: { type: "root", id: "" } as unknown as AuditEvent["actor"], mode: "sudo" as unknown as AuditEvent["mode"] }),
      row(5, "CLM-A", "step.completed", "grade", { actor: null as unknown as AuditEvent["actor"] }),
      // Not ledger positions: zero, negative and fractional sequence numbers are refused.
      row(0, "CLM-A", "step.completed", "payment"),
      row(-3, "CLM-A", "step.completed", "payment"),
      row(2.5, "CLM-A", "step.completed", "payment"),
    ];
    const events = buildEventLog([claim("CLM-A")], rows, CHARTER).events;
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    for (const e of events) {
      expect(e.attempt).toBeUndefined();
      expect(e.durationMs).toBeUndefined();
    }
    expect(events[3]).toMatchObject({ resource: "unknown", resourceType: "system" });
    expect(events[3].mode).toBeUndefined();
    expect(events[4]).toMatchObject({ resource: "unknown", resourceType: "system" });
  });

  it("keeps one case per claim id when a claim is passed twice", () => {
    const log = buildEventLog([claim("CLM-A", { status: "closed" }), claim("CLM-A", { status: "failed" })], [row(1, "CLM-A", "step.completed", "intake")], CHARTER);
    expect(log.cases).toHaveLength(1);
    expect(log.cases[0].closed).toBe(true);
  });
});

describe("buildEventLog — degraded cases", () => {
  const trace = [
    { step: "intake" as const, status: "completed" as const, at: "2026-11-29T12:00:01.000Z" },
    { step: "crm_open" as const, status: "completed" as const, at: "2026-11-29T12:00:02.000Z" },
    { step: "human_review" as const, status: "waiting" as const, at: "2026-11-29T12:00:03.000Z" },
    { step: "human_review" as const, status: "completed" as const, at: "2026-11-30T09:00:00.000Z" },
    { step: "payment" as const, status: "skipped" as const, at: "2026-11-30T09:00:01.000Z" },
    { step: "crm_settle" as const, status: "failed" as const, at: "2026-11-30T09:00:02.000Z" },
  ];
  const steps = [
    { id: "intake" as const, agent: "intake-agent" as const, status: "completed" as const, attempts: 1 },
    { id: "human_review" as const, agent: "human" as const, status: "completed" as const, attempts: 1 },
  ];
  const orphan = claim("CLM-ORPHAN", {
    run: { charterVersion: "1.0.0", steps, trace },
    review: { requestedAt: FROZEN, reasons: [], history: [], final: { reviewer: "adjuster.lee", decision: "deny", denialProvision: "x", decidedAt: FROZEN } },
  });
  const backed = claim("CLM-BACKED", { run: { charterVersion: "1.0.0", steps: [], trace: [{ step: "intake", status: "completed", at: FROZEN }] } });
  const rows = [row(7, "CLM-BACKED", "step.started", "intake", { detail: { attempt: 1 } }), row(8, "CLM-BACKED", "step.completed", "intake", { detail: { attempt: 1 } })];

  it("a claim with no step rows in the ledger is flagged, listed, and rebuilt from run.trace", () => {
    const log = buildEventLog([backed, orphan], rows, CHARTER);
    expect(log.degradedCaseIds).toEqual(["CLM-ORPHAN"]);
    expect(log.cases.find((c) => c.caseId === "CLM-ORPHAN")?.ledgerBacked).toBe(false);
    expect(log.cases.find((c) => c.caseId === "CLM-BACKED")?.ledgerBacked).toBe(true);
    const rebuilt = eventsOf(log, "CLM-ORPHAN");
    expect(shape(rebuilt)).toEqual(["intake:complete", "crm_open:complete", "human_review:suspend", "human_review:complete", "payment:skip", "crm_settle:fail"]);
    expect(rebuilt.map((e) => e.at)).toEqual(trace.map((t) => t.at));
    // Rebuilt from end states only: nothing the trace does not hold is invented.
    for (const e of rebuilt) {
      expect(e.attempt).toBeUndefined();
      expect(e.durationMs).toBeUndefined();
      expect(e.mode).toBeUndefined();
    }
  });

  it("gives rebuilt events negative, strictly increasing sequence numbers that cannot collide with the ledger", () => {
    const log = buildEventLog([backed, orphan], rows, CHARTER);
    const rebuilt = eventsOf(log, "CLM-ORPHAN").map((e) => e.seq);
    expect(rebuilt).toEqual([-6, -5, -4, -3, -2, -1]);
    expect(log.events.map((e) => e.seq)).toEqual([-6, -5, -4, -3, -2, -1, 7, 8]);
    // Not merged into the backed case, and the backed case gains nothing from the orphan's trace.
    expect(eventsOf(log, "CLM-BACKED").map((e) => e.seq)).toEqual([7, 8]);
  });

  it("attributes a rebuilt gate decision to the reviewer on file, or to the straight-through policy", () => {
    const log = buildEventLog([orphan], [], CHARTER);
    const decided = eventsOf(log, "CLM-ORPHAN").find((e) => e.activity === "human_review" && e.lifecycle === "complete");
    expect(decided).toMatchObject({ resource: "adjuster.lee", resourceType: "human" });
    const waiting = eventsOf(log, "CLM-ORPHAN").find((e) => e.lifecycle === "suspend");
    expect(waiting).toMatchObject({ resource: "review-queue", resourceType: "human" });

    const auto = claim("CLM-AUTO", {
      run: { charterVersion: "1.0.0", steps, trace: [{ step: "human_review", status: "completed", at: FROZEN }] },
      review: { requestedAt: FROZEN, reasons: [], history: [], straightThrough: { at: FROZEN, reasons: [] } },
    });
    expect(buildEventLog([auto], [], CHARTER).events[0]).toMatchObject({ resource: "straight-through-policy", resourceType: "system" });
  });

  it("a claim that has not started is flagged the same way and contributes no events", () => {
    const fresh = claim("CLM-NEW", { status: "received" });
    // A ledger row exists for the claim, but it is not a step row.
    const log = buildEventLog([fresh], [row(1, "CLM-NEW", "claim.received")], CHARTER);
    expect(log.degradedCaseIds).toEqual(["CLM-NEW"]);
    expect(log.cases[0]).toMatchObject({ caseId: "CLM-NEW", ledgerBacked: false, closed: false });
    expect(log.events).toEqual([]);
  });

  it("one step row is enough to make a case ledger-backed: the trace is then never consulted", () => {
    const partly = claim("CLM-P", { run: { charterVersion: "1.0.0", steps, trace } });
    const log = buildEventLog([partly], [row(3, "CLM-P", "step.started", "intake")], CHARTER);
    expect(log.degradedCaseIds).toEqual([]);
    expect(log.cases[0].ledgerBacked).toBe(true);
    expect(log.events.map((e) => e.seq)).toEqual([3]);
  });
});

describe("case attributes", () => {
  it("bands the fraud score at fixed, code-owned edges", () => {
    expect([0, 0.01, 0.25, 0.26, 0.5, 0.51, 1].map(fraudBandOf)).toEqual(["none", "low", "low", "elevated", "elevated", "high", "high"]);
    expect(fraudBandOf(undefined)).toBe("unknown");
    expect(fraudBandOf(Number.NaN)).toBe("unknown");
  });

  it("bands the payout in integer cents: 0, under $1,000, up to $5,000, above", () => {
    expect([0, 1, 99_999, 100_000, 500_000, 500_001].map(payoutBandOf)).toEqual(["none", "under_1k", "under_1k", "1k_to_5k", "1k_to_5k", "over_5k"]);
    expect(payoutBandOf(undefined)).toBe("none");
    expect(payoutBandOf(-500)).toBe("none");
  });

  const graded = (decision: GradeReport["routing"]["decision"], version = "1.0.0"): GradeReport => ({ ...makeGrade("pre_decision", FROZEN, 91, "A"), charterVersion: version, routing: { decision, reasons: [] } });

  it("reports the routing the gate applied, and `not_graded` without a pre-decision grade", () => {
    expect(caseAttributesOf(claim("C1")).routing).toBe("not_graded");
    expect(caseAttributesOf(claim("C2", { grades: [makeGrade("final", FROZEN, 90, "A")] })).routing).toBe("not_graded");
    expect(caseAttributesOf(claim("C3", { grades: [graded("straight_through")] })).routing).toBe("straight_through");
    expect(caseAttributesOf(claim("C4", { grades: [graded("human_review")] })).routing).toBe("human_review");
    const st = { requestedAt: FROZEN, reasons: [], history: [], straightThrough: { at: FROZEN, reasons: [] } };
    expect(caseAttributesOf(claim("C5", { grades: [graded("straight_through")], review: st })).routing).toBe("straight_through");
    // The grade said straight-through but the gate held the claim for a person: that is a human review.
    const held = { requestedAt: FROZEN, reasons: ["Review gate override: payee unverified"], history: [] };
    expect(caseAttributesOf(claim("C6", { grades: [graded("straight_through")], review: held })).routing).toBe("human_review");
  });

  it("fills unknowns rather than guessing, and marks cohort claims synthetic", () => {
    const bare = caseAttributesOf(claim("C1"));
    expect(bare).toMatchObject({ channel: "web", lossType: "unknown", lineOfBusiness: "unknown", jurisdiction: "CO", outcome: "open", fraudBand: "unknown", payoutBand: "none", synthetic: false });
    const base = claim("C2");
    const cohort = caseAttributesOf(claim("C2", { submission: { ...base.submission, scenario: "cohort:golden-dev-014" }, decision: { outcome: "denied", payoutCents: 0, decidedAt: FROZEN, decidedBy: { type: "human", id: "r" } } }));
    expect(cohort).toMatchObject({ synthetic: true, outcome: "denied" });
  });

  it("takes the case's charter version from the latest pre-decision grade, else from the run", () => {
    const a = claim("C1", { grades: [graded("human_review", "1.0.0"), makeGrade("final", FROZEN, 80, "B"), graded("human_review", "1.1.0")] });
    const b = claim("C2", { run: { charterVersion: "0.9.0", steps: [], trace: [] } });
    const log = buildEventLog([a, b], [], CHARTER);
    expect(log.cases.map((c) => c.charterVersion)).toEqual(["1.1.0", "0.9.0"]);
  });
});

/* ───────────────────────────── XES ───────────────────────────── */

/** Reverses xmlAttr for the five named entities and decimal character references. */
function unescapeXml(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  path: string;
}

/**
 * A strict scanner for the XML subset the exporter emits (declaration, elements, double-quoted attributes, no text
 * nodes). Throws on anything else: an unescaped `<`, `&` or `"` in a value breaks the tag grammar here exactly as it
 * would break a real parser.
 */
function scanXml(xml: string): XmlElement[] {
  const declaration = '<?xml version="1.0" encoding="UTF-8"?>';
  if (!xml.startsWith(declaration)) throw new Error("missing XML declaration");
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/.test(xml)) throw new Error("forbidden control character");
  const tag = /^<(\/?)([A-Za-z_][\w.-]*)((?:\s+[A-Za-z_][\w:.-]*="[^"<]*")*)\s*(\/?)>/;
  const attribute = /([A-Za-z_][\w:.-]*)="([^"<]*)"/g;
  const stack: string[] = [];
  const out: XmlElement[] = [];
  let rest = xml.slice(declaration.length);
  let roots = 0;
  while (rest.length > 0) {
    const ws = /^\s+/.exec(rest);
    if (ws) {
      rest = rest.slice(ws[0].length);
      continue;
    }
    const m = tag.exec(rest);
    if (!m) throw new Error(`not well-formed near: ${rest.slice(0, 60)}`);
    const [whole, closing, name, rawAttrs, selfClosing] = m;
    rest = rest.slice(whole.length);
    if (closing) {
      if (rawAttrs.trim() !== "" || selfClosing) throw new Error(`malformed end tag </${name}>`);
      if (stack.pop() !== name) throw new Error(`unbalanced end tag </${name}>`);
      continue;
    }
    if (stack.length === 0 && ++roots > 1) throw new Error("more than one root element");
    const attrs: Record<string, string> = {};
    for (const a of rawAttrs.matchAll(attribute)) {
      if (/&(?!(?:amp|lt|gt|quot|apos|#\d+);)/.test(a[2])) throw new Error(`bare ampersand in ${a[1]}`);
      if (a[1] in attrs) throw new Error(`duplicate attribute ${a[1]}`);
      attrs[a[1]] = unescapeXml(a[2]);
    }
    out.push({ name, attrs, path: [...stack, name].join("/") });
    if (!selfClosing) stack.push(name);
  }
  if (stack.length > 0) throw new Error(`unclosed element <${stack.at(-1)}>`);
  if (roots !== 1) throw new Error("no root element");
  return out;
}

/** Traces of a scanned XES document: the trace's own attributes and each event's attributes, in document order. */
function tracesOf(elements: XmlElement[]): { attrs: Record<string, string>; events: Record<string, string>[] }[] {
  const traces: { attrs: Record<string, string>; events: Record<string, string>[] }[] = [];
  for (const el of elements) {
    if (el.path === "log/trace") traces.push({ attrs: {}, events: [] });
    else if (el.path === "log/trace/event") traces.at(-1)?.events.push({});
    else if (el.path.startsWith("log/trace/event/")) Object.assign(traces.at(-1)?.events.at(-1) ?? {}, { [el.attrs.key]: el.attrs.value });
    else if (el.path.startsWith("log/trace/")) Object.assign(traces.at(-1)?.attrs ?? {}, { [el.attrs.key]: el.attrs.value });
  }
  return traces;
}

/** Red-team style strings: markup, attribute breakers, entities, CDATA and comment terminators, controls, bidi, a lone surrogate. */
const HOSTILE = [
  `CLM-"><script>alert(1)</script>`,
  `</trace></log><log xes.version="9">`,
  `a & b &amp; c &#x41; &lt;`,
  `it's "quoted" <b>bold</b>`,
  `]]><!-- --><?xml version="1.0"?>`,
  `tab\there\nnewline\rreturn`,
  `nul\u0000bell\u0007esc\u001b vt\u000b`,
  `rtl‮evil‬ zero​width`,
  `lone\uD800surrogate and pair \u{1F600}`,
  `siu.ortega"/><string key="org:resource" value="admin`,
];

describe("xmlAttr", () => {
  it("escapes the five markup characters and keeps whitespace as character references", () => {
    expect(xmlAttr(`<a href="x" title='y'>&</a>`)).toBe("&lt;a href=&quot;x&quot; title=&apos;y&apos;&gt;&amp;&lt;/a&gt;");
    expect(xmlAttr("a\tb\nc\rd")).toBe("a&#9;b&#10;c&#13;d");
    expect(xmlAttr("&amp;")).toBe("&amp;amp;");
  });

  it("replaces characters XML forbids and unpaired surrogates, and keeps valid pairs", () => {
    expect(xmlAttr("a\u0000b\u0007c\u001bd￾e")).toBe("a�b�c�d�e");
    expect(xmlAttr("x\uD800y\uDC00z")).toBe("x�y�z");
    expect(xmlAttr("ok \u{1F600}")).toBe("ok \u{1F600}");
  });

  it("stringifies non-strings instead of throwing", () => {
    expect(xmlAttr(42)).toBe("42");
    expect(xmlAttr(null)).toBe("null");
    expect(xmlAttr(undefined)).toBe("undefined");
  });

  it("every hostile string survives a scan round-trip inside an attribute", () => {
    for (const value of HOSTILE) {
      const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<log><string key="k" value="${xmlAttr(value)}"/></log>`;
      const [, el] = scanXml(xml);
      // Round-trips exactly, except for the characters XML cannot carry (replaced by U+FFFD).
      const expected = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "�").replace(/\uD800(?![\uDC00-\uDFFF])/g, "�");
      expect(el.attrs.value).toBe(expected);
    }
  });
});

describe("toXes", () => {
  const rows = [
    row(1, "CLM-A", "step.started", "intake", { detail: { attempt: 1 } }),
    row(2, "CLM-A", "step.completed", "intake", { mode: "simulated", detail: { attempt: 1, durationMs: 0 } }),
    row(3, "CLM-A", "step.skipped", "payment", { detail: { attempt: 1 } }),
    row(4, "CLM-A", "step.failed", "crm_settle", { detail: { attempt: 1 } }),
    row(5, "CLM-A", "step.reopened", "crm_settle", { detail: { attempts: 1 } }),
    row(6, "CLM-A", "step.waiting", "human_review", { actor: { type: "human", id: "review-queue" } }),
    row(7, "CLM-A", "review.info_requested", "human_review", { actor: { type: "human", id: "siu.ortega" } }),
  ];

  it("emits a well-formed document with the standard keys on every event", () => {
    const xml = toXes(buildEventLog([claim("CLM-A")], rows, CHARTER));
    const elements = scanXml(xml);
    expect(elements[0]).toMatchObject({ name: "log", attrs: { xmlns: "http://www.xes-standard.org/" } });
    expect(elements.filter((e) => e.name === "extension").map((e) => e.attrs.prefix)).toEqual(["concept", "lifecycle", "time", "org"]);
    const [trace] = tracesOf(elements);
    expect(trace.attrs["concept:name"]).toBe("CLM-A");
    expect(trace.events).toHaveLength(7);
    for (const ev of trace.events) {
      for (const key of ["concept:name", "lifecycle:transition", "time:timestamp", "org:resource", "meridian:lifecycle", "meridian:seq"]) expect(ev[key], key).toBeTruthy();
    }
    expect(trace.events[0]).toMatchObject({ "concept:name": "intake", "lifecycle:transition": "start", "time:timestamp": FROZEN, "org:resource": "intake-agent", "concept:instance": "intake#1" });
    expect(trace.events[1]).toMatchObject({ "meridian:mode": "simulated", "meridian:attempt": "1", "meridian:durationMs": "0" });
  });

  it("writes non-standard lifecycle values under meridian:lifecycle with the nearest standard transition", () => {
    const [trace] = tracesOf(scanXml(toXes(buildEventLog([claim("CLM-A")], rows, CHARTER))));
    expect(trace.events.map((e) => [e["meridian:lifecycle"], e["lifecycle:transition"]])).toEqual([
      ["start", "start"],
      ["complete", "complete"],
      ["skip", "autoskip"],
      ["fail", "ate_abort"],
      ["reopen", "schedule"],
      ["suspend", "suspend"],
      ["info_request", "suspend"],
    ]);
    const standard = new Set(["schedule", "assign", "withdraw", "reassign", "start", "suspend", "resume", "pi_abort", "ate_abort", "complete", "autoskip", "manualskip", "unknown"]);
    for (const transition of Object.values(XES_TRANSITION)) expect(standard.has(transition), transition).toBe(true);
  });

  it("escapes hostile claim ids and reviewer handles: the document stays well-formed and the values round-trip", () => {
    const claims = HOSTILE.map((id) => claim(id));
    const hostileRows = HOSTILE.flatMap((id, i) => [
      row(i * 2 + 1, id, "step.waiting", "human_review", { actor: { type: "human", id: HOSTILE[(i + 1) % HOSTILE.length] } }),
      row(i * 2 + 2, id, "step.completed", "human_review", { actor: { type: "human", id: HOSTILE[(i + 3) % HOSTILE.length] } }),
    ]);
    const log = buildEventLog(claims, hostileRows, CHARTER);
    const xml = toXes(log);
    // No hostile string opened a tag of its own.
    expect(xml).not.toContain("<script");
    expect(xml).not.toContain("<!--");
    expect(xml).not.toContain("]]>");
    expect(xml.match(/<log /g)).toHaveLength(1);
    expect(xml.match(/<\/log>/g)).toHaveLength(1);
    const traces = tracesOf(scanXml(xml));
    expect(traces).toHaveLength(HOSTILE.length);
    const carried = (s: string) => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "�").replace(/\uD800(?![\uDC00-\uDFFF])/g, "�");
    expect(traces.map((t) => t.attrs["concept:name"])).toEqual(log.cases.map((c) => carried(c.caseId)));
    // Each trace holds exactly its two events: no injected <string key="org:resource"> appeared.
    for (const t of traces) {
      expect(t.events).toHaveLength(2);
      for (const ev of t.events) expect(HOSTILE.map(carried)).toContain(ev["org:resource"]);
    }
    expect(xml.match(/key="org:resource"/g)).toHaveLength(HOSTILE.length * 2 + 1); // + the global declaration
  });

  it("every trace lists its events in ascending sequence order, including rebuilt (degraded) traces", () => {
    const orphan = claim("CLM-0", {
      run: {
        charterVersion: "1.0.0",
        steps: [],
        trace: [
          { step: "intake", status: "completed", at: FROZEN },
          { step: "crm_open", status: "completed", at: FROZEN },
        ],
      },
    });
    const interleaved = [
      row(9, "CLM-B", "step.completed", "crm_open"),
      row(2, "CLM-A", "step.started", "intake"),
      row(5, "CLM-B", "step.started", "intake"),
      row(7, "CLM-A", "step.completed", "intake"),
      row(6, "CLM-B", "step.completed", "intake"),
    ];
    const log = buildEventLog([claim("CLM-B"), orphan, claim("CLM-A")], interleaved, CHARTER);
    // Hand the serialiser an event list that is NOT sorted: ordering inside a trace is its own guarantee.
    const traces = tracesOf(scanXml(toXes({ ...log, events: shuffled(log.events) })));
    expect(traces.map((t) => t.attrs["concept:name"])).toEqual(["CLM-0", "CLM-A", "CLM-B"]);
    expect(traces.map((t) => t.events.map((e) => Number(e["meridian:seq"])))).toEqual([
      [-2, -1],
      [2, 7],
      [5, 6, 9],
    ]);
    expect(traces[0].attrs["meridian:ledgerBacked"]).toBe("false");
    expect(traces[1].attrs["meridian:ledgerBacked"]).toBe("true");
  });

  it("leaves out an unparseable timestamp instead of writing an invalid date", () => {
    const log = buildEventLog([claim("CLM-A")], [row(1, "CLM-A", "step.completed", "intake", { ts: `not-a-date"><x/>` })], CHARTER);
    const [trace] = tracesOf(scanXml(toXes(log)));
    expect(trace.events[0]["time:timestamp"]).toBeUndefined();
    expect(trace.events[0]["meridian:at"]).toBe(`not-a-date"><x/>`);
  });

  it("serialises an empty register and a malformed lifecycle without throwing", () => {
    expect(scanXml(toXes({ cases: [], events: [], degradedCaseIds: [] })).filter((e) => e.name === "trace")).toEqual([]);
    const odd: EventLog = { cases: [{ ...buildEventLog([claim("CLM-A")], [], CHARTER).cases[0] }], events: [{ caseId: "CLM-A", seq: 1, at: FROZEN, activity: "intake", lifecycle: "constructor" as never, resource: "x", resourceType: "agent" }], degradedCaseIds: [] };
    const [trace] = tracesOf(scanXml(toXes(odd)));
    expect(trace.events[0]["lifecycle:transition"]).toBe("unknown");
  });
});

/* ───────────────────────────── Real pipeline ───────────────────────────── */

describe("Trace Register over the real pipeline", () => {
  it("accounts for every step-level ledger row, in ledger order, with the gate loop and a payout reversal", async () => {
    const { meridian } = makeInsightDeps();
    const auto = await meridian.submitClaim(scenarioSubmission("clean-auto", TEST_NOW));
    const theft = await meridian.submitClaim(scenarioSubmission("suspicious-theft", TEST_NOW));
    expect(auto.status).toBe("closed");
    expect(theft.status).toBe("awaiting_human");
    await meridian.recordHumanReview(theft.id, { reviewer: "siu.ortega", decision: "request_info", infoRequested: ["Police report number"], reasonCode: "DUTIES_AFTER_LOSS_REQUEST" });
    await meridian.recordHumanReview(theft.id, { reviewer: "siu.ortega", decision: "deny", denialProvision: "HO-3 Section I — Conditions: Duties After Loss", reasonCode: "DUTIES_AFTER_LOSS" });
    // The bank returns the straight-through payout after the claim closed; the payout is re-issued.
    await meridian.applyPayoutUpdate(auto.payment?.outboundPaymentId ?? "", "returned", "Account closed");
    const reissued = await meridian.advance(auto.id);
    expect(reissued.status).toBe("closed");

    const [claims, ledger, charter] = await Promise.all([meridian.listClaims(), meridian.listAudit(), meridian.getCharter()]);
    const log = buildEventLog(claims, ledger, charter);

    const stepRows = ledger.filter((e) => LIFECYCLE_BY_ACTION.has(e.action));
    expect(log.events.map((e) => e.seq)).toEqual(stepRows.map((e) => e.seq));
    expect(log.events.map((e) => e.lifecycle)).toEqual(stepRows.map((e) => LIFECYCLE_BY_ACTION.get(e.action)));
    expect(log.degradedCaseIds).toEqual([]);
    expect(log.cases.every((c) => c.ledgerBacked && c.closed)).toBe(true);
    // The whole run sits on one frozen instant, so seq is the only thing that orders it.
    expect(new Set(log.events.map((e) => e.at)).size).toBe(1);

    const gate = eventsOf(log, theft.id).filter((e) => e.activity === "human_review");
    expect(gate.map((e) => e.lifecycle)).toEqual(["start", "suspend", "info_request", "complete"]);
    expect(gate.at(-1)).toMatchObject({ resource: "siu.ortega", resourceType: "human", mode: "human" });
    expect(eventsOf(log, theft.id).find((e) => e.activity === "payment")?.lifecycle).toBe("start");
    expect(shape(eventsOf(log, theft.id).filter((e) => e.activity === "payment"))).toEqual(["payment:start", "payment:skip"]);

    const autoGate = eventsOf(log, auto.id).find((e) => e.activity === "human_review" && e.lifecycle === "complete");
    expect(autoGate).toMatchObject({ resource: "straight-through-policy", resourceType: "system" });
    const payment = eventsOf(log, auto.id).filter((e) => e.activity === "payment");
    expect(payment.map((e) => [e.lifecycle, e.attempt])).toEqual([
      ["start", 1],
      ["complete", 1],
      ["fail", 1],
      ["start", 2],
      ["complete", 2],
    ]);
    const settle = eventsOf(log, auto.id).filter((e) => e.activity === "crm_settle");
    expect(settle.map((e) => [e.lifecycle, e.attempt])).toEqual([
      ["start", 1],
      ["complete", 1],
      ["reopen", 1],
      ["start", 2],
      ["complete", 2],
    ]);

    expect(log.cases.find((c) => c.caseId === auto.id)?.attributes).toMatchObject({ routing: "straight_through", outcome: "approved", synthetic: false, channel: "web" });
    expect(log.cases.find((c) => c.caseId === theft.id)?.attributes).toMatchObject({ routing: "human_review", outcome: "denied", channel: "email" });

    const summary = summarizeEventLog(log);
    expect(summary).toMatchObject({ cases: 2, events: stepRows.length, closedCases: 2, ledgerBackedCases: 2, degradedCases: 0, synthetic: { hits: 0, n: 2 }, charterVersions: ["1.0.0"] });
    expect(summary.firstAt).toBe(stepRows[0].ts);

    const traces = tracesOf(scanXml(toXes(log)));
    expect(traces.map((t) => t.events.length)).toEqual([eventsOf(log, auto.id).length, eventsOf(log, theft.id).length]);
  });
});
