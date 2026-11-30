/**
 * Trace Register → XES, the event-log exchange format used by process-mining tools (WP2).
 *
 * A string builder with no XML library: one <trace> per case, one <event> per TraceEvent in sequence order, with the
 * standard attribute keys concept:name, lifecycle:transition, time:timestamp and org:resource. Every value that
 * reaches the document goes through `xmlAttr`, so a hostile claim id or reviewer handle cannot open a tag, close an
 * attribute or smuggle a control character.
 *
 * Lifecycle: the register's own values are always written under `meridian:lifecycle`. `lifecycle:transition` carries
 * the same value when it is a standard transition (start, complete, suspend) and the nearest standard one otherwise
 * (see XES_TRANSITION). `meridian:*` keys are plain attributes; no extension is declared for them, so a reader that
 * resolves extensions has nothing to fetch.
 *
 * Honest limit: the output is well-formed and structurally checked by tests. It has NOT been validated against the
 * official XES schema (no XML parser is among the dependencies). Open it in a mining tool before calling it
 * interoperable.
 *
 * Pure: no clock, no I/O.
 */
import type { EventLog, TraceCase, TraceEvent, TraceLifecycle } from "@/core/types";

/** The register's lifecycle value → the nearest transition of the standard XES lifecycle model. */
export const XES_TRANSITION: Readonly<Record<TraceLifecycle, string>> = {
  start: "start",
  complete: "complete",
  suspend: "suspend",
  /** The step was skipped by the orchestration, not by a person. */
  skip: "autoskip",
  /** The activity instance was aborted (a failed attempt). */
  fail: "ate_abort",
  /** A finished step was put back to run again. */
  reopen: "schedule",
  /** The gate keeps waiting while the claimant is asked for information. */
  info_request: "suspend",
};

/** Characters XML 1.0 forbids outright (C0 controls other than tab, LF and CR; U+FFFE and U+FFFF). */
const FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;
/** A surrogate that is not half of a pair cannot be encoded as UTF-8. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const REPLACEMENT = "�";

const ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
  // Whitespace other than a space is written as a character reference so attribute-value normalisation keeps it.
  "\t": "&#9;",
  "\n": "&#10;",
  "\r": "&#13;",
};

/** Escapes a value for use inside a double-quoted XML attribute. Forbidden characters become U+FFFD. */
export function xmlAttr(value: unknown): string {
  return String(value)
    .replace(FORBIDDEN, REPLACEMENT)
    .replace(LONE_SURROGATE, REPLACEMENT)
    .replace(/[&<>"'\t\n\r]/g, (c) => ENTITIES[c] ?? c);
}

type XesType = "string" | "date" | "int" | "boolean";

const attr = (type: XesType, key: string, value: string | number | boolean): string => `<${type} key="${xmlAttr(key)}" value="${xmlAttr(value)}"/>`;

/** The shape the ledger writes (`Date.prototype.toISOString`), with an offset allowed in place of the Z. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * An ISO-8601 instant, or undefined when the text is not one (the timestamp attribute is then left out and the text
 * is written under `meridian:at`). The shape is checked first: `Date.parse` alone reads free text such as "x 1" as a
 * date in 2001, and a made-up timestamp in an event log is worse than a missing one.
 */
function isoInstant(at: string): string | undefined {
  if (typeof at !== "string" || !ISO_INSTANT.test(at)) return undefined;
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

/** A number that can be written as an XES `int` (a value beyond the safe integers would print in exponent form). */
const isNumber = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n) && Number.isSafeInteger(Math.round(n));

/** The standard transition for a lifecycle value; "unknown" for anything that is not one of the register's values. */
const transitionOf = (lifecycle: string): string => (Object.hasOwn(XES_TRANSITION, lifecycle) ? XES_TRANSITION[lifecycle as TraceLifecycle] : "unknown");

function eventXml(ev: TraceEvent): string {
  const instant = isoInstant(ev.at);
  const lines = [
    attr("string", "concept:name", ev.activity),
    // Pairs the events of one execution of a step (start, suspend, complete share the attempt number).
    ...(isNumber(ev.attempt) ? [attr("string", "concept:instance", `${ev.activity}#${Math.trunc(ev.attempt)}`)] : []),
    attr("string", "lifecycle:transition", transitionOf(ev.lifecycle)),
    ...(instant ? [attr("date", "time:timestamp", instant)] : [attr("string", "meridian:at", ev.at)]),
    attr("string", "org:resource", ev.resource),
    attr("string", "meridian:resourceType", ev.resourceType),
    attr("string", "meridian:lifecycle", ev.lifecycle),
    // The ledger position, when it is one: a register read from a damaged store must not print "NaN" or "1e+21" as an int.
    ...(isNumber(ev.seq) ? [attr("int", "meridian:seq", Math.trunc(ev.seq))] : []),
    ...(ev.mode ? [attr("string", "meridian:mode", ev.mode)] : []),
    ...(isNumber(ev.attempt) ? [attr("int", "meridian:attempt", Math.trunc(ev.attempt))] : []),
    ...(isNumber(ev.durationMs) ? [attr("int", "meridian:durationMs", Math.round(ev.durationMs))] : []),
  ];
  return `    <event>\n${lines.map((l) => `      ${l}`).join("\n")}\n    </event>`;
}

function traceXml(c: TraceCase, events: readonly TraceEvent[]): string {
  const a = c.attributes;
  const lines = [
    attr("string", "concept:name", c.caseId),
    attr("string", "meridian:charterVersion", c.charterVersion),
    attr("boolean", "meridian:closed", c.closed),
    attr("boolean", "meridian:ledgerBacked", c.ledgerBacked),
    attr("boolean", "meridian:synthetic", a.synthetic),
    attr("string", "meridian:channel", a.channel),
    attr("string", "meridian:lossType", a.lossType),
    attr("string", "meridian:lineOfBusiness", a.lineOfBusiness),
    attr("string", "meridian:jurisdiction", a.jurisdiction),
    attr("string", "meridian:routing", a.routing),
    attr("string", "meridian:outcome", a.outcome),
    attr("string", "meridian:fraudBand", a.fraudBand),
    attr("string", "meridian:payoutBand", a.payoutBand),
  ];
  const body = [...lines.map((l) => `    ${l}`), ...events.map(eventXml)].join("\n");
  return `  <trace>\n${body}\n  </trace>`;
}

/**
 * Serialises an EventLog as an XES document. Traces follow `log.cases`; the events of a trace are in ascending
 * sequence order. Events whose case is not in `log.cases` are left out.
 */
export function toXes(log: EventLog): string {
  const byCase = new Map<string, TraceEvent[]>();
  for (const c of log.cases) if (!byCase.has(c.caseId)) byCase.set(c.caseId, []);
  for (const ev of log.events) byCase.get(ev.caseId)?.push(ev);
  const seen = new Set<string>();
  const traces: string[] = [];
  for (const c of log.cases) {
    if (seen.has(c.caseId)) continue;
    seen.add(c.caseId);
    // Ascending sequence; events whose sequence cannot be compared keep the order they were given in.
    const events = (byCase.get(c.caseId) ?? []).map((ev, index) => ({ ev, index })).sort((x, y) => (isNumber(x.ev.seq) && isNumber(y.ev.seq) ? x.ev.seq - y.ev.seq : 0) || x.index - y.index);
    traces.push(traceXml(c, events.map(({ ev }) => ev)));
  }

  const head = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<log xes.version="1.0" xes.features="" xmlns="http://www.xes-standard.org/">`,
    `  <extension name="Concept" prefix="concept" uri="http://www.xes-standard.org/concept.xesext"/>`,
    `  <extension name="Lifecycle" prefix="lifecycle" uri="http://www.xes-standard.org/lifecycle.xesext"/>`,
    `  <extension name="Time" prefix="time" uri="http://www.xes-standard.org/time.xesext"/>`,
    `  <extension name="Organizational" prefix="org" uri="http://www.xes-standard.org/org.xesext"/>`,
    `  <global scope="trace">`,
    `    ${attr("string", "concept:name", "UNKNOWN")}`,
    `  </global>`,
    `  <global scope="event">`,
    `    ${attr("string", "concept:name", "UNKNOWN")}`,
    `    ${attr("string", "lifecycle:transition", "unknown")}`,
    `    ${attr("string", "org:resource", "UNKNOWN")}`,
    `  </global>`,
    `  <classifier name="Activity" keys="concept:name"/>`,
    `  <classifier name="Activity and transition" keys="concept:name lifecycle:transition"/>`,
    `  <classifier name="Resource" keys="org:resource"/>`,
    `  ${attr("string", "concept:name", "Meridian Trace Register")}`,
    `  ${attr("string", "lifecycle:model", "standard")}`,
    `  ${attr("string", "meridian:source", "audit ledger (step-level rows), ordered by ledger sequence")}`,
    `  ${attr("int", "meridian:cases", traces.length)}`,
    `  ${attr("int", "meridian:degradedCases", log.degradedCaseIds.length)}`,
  ];
  return `${[...head, ...traces, `</log>`].join("\n")}\n`;
}
