/**
 * Charter Dossier — the Markdown procedure generated from a charter version (WP6).
 *
 * Deterministic, no model call, no clock: the same charter and context give the same bytes. The document opens with
 * the charter version, the canonical hash and the generated-from note, then a "generated; not legally reviewed"
 * banner. Every control is printed with its enforcement (replayed or declared-only) and its hallmark line, and a
 * regulatory reference is printed only when it is an entry of the MDL-902 registry.
 *
 * Escaping: every value that comes from the charter, an amendment or a snapshot goes through `mdText` (`mdBlock`
 * where it starts a paragraph or list item, `mdCode` for identifiers). `mdText` first reduces the value to one line of
 * printable text (`printableLine`: controls, lone surrogates, non-characters and bidirectional overrides become
 * spaces and whitespace collapses), so a value can never start a new line; it then writes `&`, `<` and `>` as
 * entities and backslash-escapes the inline punctuation that opens emphasis, code, links, headings, strike-through
 * and table cells. Bare URLs in charter text are left as text; a Markdown renderer that auto-links them is doing so
 * on text a reviewer accepted.
 */
import { charterThresholds, formatThreshold, thresholdValue, THRESHOLD_KEYS } from "@/agents/assayer/charter";
import { MDL_902, NAIC_MODEL_PROFILE, REGULATORY_PROFILES, describeDayCounting, formatRegulatoryDays, clockCounting } from "@/core/regulatory";
import type { CharterControl, CharterEdge, CharterNode, Hallmark, ProcessCharter, RoutingThresholdKey } from "@/core/types";
import { ENFORCEMENT_LABEL, GATE_RULES, controlEnforcement, enforcementNote } from "../control-coverage";
import { FINENESS_QUESTIONS, type FinenessCheckId } from "../fineness";
import { UNKNOWN_VERSION, citesOutsideRegistry, isCataloguedReference, verifierLabel } from "../hallmarks";
import { WARRANT_LABEL, stepWarrants } from "../warrants";
import { GENERATED_NOTE, canonicalCharterHash, printableLine } from "./canonical";
import { EXCEPTION_PATHS } from "./exceptions";
import type { DossierContext } from "./index";

/** Printed where a control cites a reference the registry does not hold (the reference itself is never printed). */
export const WITHHELD_REFERENCE = "reference withheld (not in the regulatory registry)";

/** The banner under the header of every generated procedure. */
export const NOT_LEGALLY_REVIEWED =
  "Generated; not legally reviewed. This procedure is rendered from the Process Charter by code. It describes the declared process; it is not an executable definition and not legal advice.";

/* ───────────────────────────── Escaping ───────────────────────────── */

const MD_PUNCTUATION = /[\\`*[\]#|~]/g;
/** An underscore inside a word cannot open or close emphasis, so identifiers such as human_review stay readable. */
const MD_LOOSE_UNDERSCORE = /(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g;

/**
 * Inline Markdown text for an untrusted value: one line, entities for & < >, inline punctuation escaped. Safe after
 * a code-written prefix on the same line and inside a table cell; use `mdBlock` where the value starts a block.
 */
export function mdText(value: unknown): string {
  return printableLine(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(MD_PUNCTUATION, (c) => `\\${c}`)
    .replace(MD_LOOSE_UNDERSCORE, "\\_");
}

/** `mdText` for a value that starts a paragraph or a list item: a leading list or rule marker is escaped as well. */
export function mdBlock(value: unknown): string {
  return mdText(value)
    .replace(/^([-+=])/, "\\$1")
    .replace(/^(\d+)([.)])/, "$1\\$2");
}

/** An identifier as a code span when it is made of plain identifier characters; escaped text otherwise. */
export function mdCode(value: unknown): string {
  const s = String(value ?? "");
  return /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(s) ? `\`${s}\`` : mdBlock(s);
}

const row = (cells: readonly string[]): string => `| ${cells.join(" | ")} |`;

function table(headers: readonly string[], rows: readonly (readonly string[])[]): string[] {
  return [row(headers), row(headers.map(() => "---")), ...rows.map(row)];
}

/* ───────────────────────────── Helpers ───────────────────────────── */

const nodesOf = (c: ProcessCharter): CharterNode[] => (Array.isArray(c.nodes) ? c.nodes : []);
const edgesOf = (c: ProcessCharter): CharterEdge[] => (Array.isArray(c.edges) ? c.edges : []);
const controlsOf = (n: CharterNode): CharterControl[] => (Array.isArray(n.controls) ? n.controls : []);

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** An ISO-8601 calendar date or instant, as the charter module writes them. */
const ISO_DATE_OR_INSTANT = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

/**
 * "2026-09-01" for an ISO date or instant; the escaped text for anything else. The shape is checked before parsing:
 * `Date.parse` alone reads free text such as "x 1" as a day in 2001, and the procedure must not print a date that
 * nobody wrote.
 */
export function day(value: unknown): string {
  const ms = typeof value === "string" && ISO_DATE_OR_INSTANT.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? mdText(value) : new Date(ms).toISOString().slice(0, 10);
}

function minutes(mins: number): string {
  if (!Number.isFinite(mins) || mins < 0) return "not stated";
  if (mins >= 1440 && mins % 1440 === 0) return plural(mins / 1440, "day");
  if (mins >= 60 && mins % 60 === 0) return plural(mins / 60, "hour");
  return `${mins} min`;
}

/** The reference a control cites, as printed: the registry entry, the withheld marker, or a dash. */
export function referenceText(ref: unknown): string {
  if (isCataloguedReference(ref)) return mdText(ref);
  return citesOutsideRegistry(ref) ? WITHHELD_REFERENCE : "—";
}

/** A flow's condition as text; "" when it has none. A stored value that is not text is printed as text, not trusted to be it. */
const conditionOf = (e: CharterEdge): string => {
  const condition: unknown = e.condition;
  return typeof condition === "string" ? condition : condition === undefined || condition === null ? "" : String(condition);
};

function enforcementText(controlId: string): string {
  const note = enforcementNote(controlId);
  return `${ENFORCEMENT_LABEL[controlEnforcement(controlId)]}${note ? ` (${note})` : ""}`;
}

/** "baseline, since v1.0.0, unattested (seeded baseline)" — the hallmark line printed under a control. */
export function hallmarkLine(h: Hallmark | undefined): string {
  if (!h) return "no hallmark computed";
  const origin = h.origin === "baseline" ? "baseline" : h.amendmentId ? `amendment ${mdCode(h.amendmentId)}` : "changed after the baseline";
  const since = h.sinceVersion === UNKNOWN_VERSION ? "since an unknown version" : `since v${mdText(h.sinceVersion)}`;
  const evidence = h.origin === "amendment" && h.amendmentId ? `, ${plural(h.evidenceClaims, "evidence claim")}` : "";
  const source = h.sourceId ? `, drafted from ${mdCode(h.sourceId)}` : "";
  return `${origin}, ${since}, verifier: ${mdText(verifierLabel(h))}${evidence}${source}`;
}

/* ───────────────────────────── The document ───────────────────────────── */

export function renderProcedureMarkdown(charter: ProcessCharter, ctx: DossierContext): string {
  const nodes = nodesOf(charter);
  const edges = edgesOf(charter);
  const labelOf = new Map(nodes.map((n) => [n.id as string, n.label]));
  const hallmarkOf = new Map(ctx.hallmarks.map((h) => [`${h.node}|${h.controlId}`, h] as const));
  const warrants = stepWarrants(charter);
  const warrantOf = new Map(warrants.map((w) => [w.step as string, w]));
  const controls = nodes.flatMap((n) => controlsOf(n).map((c) => ({ node: n, control: c })));
  const replayed = controls.filter((c) => controlEnforcement(c.control.id) === "replayed").length;
  const failing = ctx.fineness.checks.filter((c) => c.status === "fail");
  const stamp = ctx.fineness.stamp;
  const out: string[] = [];
  const push = (...lines: string[]) => out.push(...lines);

  /* Header: version, canonical hash, generated-from note. */
  push(
    `# ${mdText(charter.name)}: procedure`,
    "",
    `- Charter version: ${mdText(charter.version)}`,
    `- Canonical SHA-256: ${canonicalCharterHash(charter)}`,
    `- ${GENERATED_NOTE}`,
    `- Stamp: ${stamp === "final" ? "FINAL" : "DRAFT"} (${
      stamp === "final"
        ? `no Fineness check fails; ${plural(ctx.fineness.warned, "warning")}`
        : `${plural(failing.length, "Fineness check")} ${failing.length === 1 ? "fails" : "fail"}: ${failing.map((c) => mdCode(c.id)).join(", ")}`
    })`,
    `- Charter last changed: ${day(charter.updatedAt)}${ctx.isActive ? " (active version)" : " (not the active version)"}`,
    "",
    `> ${NOT_LEGALLY_REVIEWED}`,
    "",
  );

  /* 1. Scope */
  push("## 1. Scope", "", mdBlock(charter.description) || "No description on the charter.", "");

  /* 2. Roles and lanes */
  const lanes: string[] = [];
  for (const n of nodes) if (!lanes.includes(n.lane)) lanes.push(n.lane);
  push("## 2. Roles and lanes", "");
  push(
    ...table(
      ["Lane", "Performed by", "Steps"],
      lanes.map((lane) => {
        const inLane = nodes.filter((n) => n.lane === lane);
        const agents = [...new Set(inLane.map((n) => n.agent as string))];
        return [mdText(lane), agents.map((a) => (a === "human" ? "a person (licensed adjuster)" : mdCode(a))).join(", "), inLane.map((n) => `${mdText(n.label)} (${mdCode(n.id)})`).join("; ")];
      }),
    ),
    "",
  );

  /* 3. Procedure */
  push("## 3. Procedure", "");
  nodes.forEach((node, i) => {
    const w = warrantOf.get(node.id);
    const next = edges.filter((e) => e.from === node.id);
    push(`### 3.${i + 1} ${mdText(node.label)} (${mdCode(node.id)})`, "");
    push(
      `- Lane: ${mdText(node.lane)}. Performed by: ${node.agent === "human" ? "a person (licensed adjuster)" : mdCode(node.agent)}. Target time: ${minutes(node.expectedDurationMins)}.`,
      `- Warrant: ${w ? WARRANT_LABEL[w.warrant] : "not derived"}.${w ? ` ${w.basis}` : ""}`,
      `- Model tasks: ${w && w.tasks.length > 0 ? w.tasks.map(mdCode).join(", ") : "none"}${w && w.sideTasks.length > 0 ? `; also triggers ${w.sideTasks.map(mdCode).join(", ")} for a letter` : ""}.`,
      "",
      mdBlock(node.description) || "No description on the charter.",
      "",
    );
    const own = controlsOf(node);
    if (own.length === 0) push("Controls: none declared on this step.", "");
    else {
      push("Controls:", "");
      for (const c of own) {
        push(
          `- ${mdCode(c.id)} (${mdText(c.kind)}, ${enforcementText(c.id)}): ${mdText(c.description)}`,
          `  - Authority: ${referenceText(c.regulatoryRef)}. Hallmark: ${hallmarkLine(hallmarkOf.get(`${node.id}|${c.id}`))}.`,
        );
      }
      push("");
    }
    if (next.length === 0) push("Next: the run ends here.", "");
    else {
      push("Next:", "");
      for (const e of next) push(`- to ${mdText(labelOf.get(e.to) ?? e.to)} (${mdCode(e.to)})${conditionOf(e) ? `, when ${mdText(conditionOf(e))}` : ""}`);
      push("");
    }
  });

  /* 4. Controls register */
  push("## 4. Controls register", "");
  push(
    `${plural(controls.length, "control")}: ${replayed} replayed by the conformance check, ${controls.length - replayed} declared-only. A declared-only control is stated by the charter and no evaluator checks a claim against it; every control added by an amendment is declared-only until someone writes an evaluator.`,
    "",
  );
  push(
    ...table(
      ["Control", "Step", "Kind", "Enforcement", "Authority", "Origin", "Since", "Verifier", "Evidence claims"],
      controls.map(({ node, control }) => {
        const h = hallmarkOf.get(`${node.id}|${control.id}`);
        return [
          mdCode(control.id),
          mdCode(node.id),
          mdText(control.kind),
          enforcementText(control.id),
          referenceText(control.regulatoryRef),
          !h ? "—" : h.origin === "baseline" ? "baseline" : h.amendmentId ? `amendment ${mdCode(h.amendmentId)}` : "changed after the baseline",
          !h ? "—" : h.sinceVersion === UNKNOWN_VERSION ? "unknown" : `v${mdText(h.sinceVersion)}`,
          h ? mdText(verifierLabel(h)) : "—",
          h && h.origin === "amendment" ? String(h.evidenceClaims) : "—",
        ];
      }),
    ),
    "",
    "A printed authority means the reference is an entry of the regulatory registry. It is not a legal verification of the control.",
    "",
  );

  /* 5. Decision points */
  const outgoing = new Map<string, CharterEdge[]>();
  for (const e of edges) outgoing.set(e.from, [...(outgoing.get(e.from) ?? []), e]);
  const decisionEdges = edges.filter((e) => conditionOf(e).trim() !== "" || (outgoing.get(e.from)?.length ?? 0) > 1);
  push("## 5. Decision points", "");
  if (decisionEdges.length === 0) push("The charter declares no conditional flow.", "");
  else {
    push(
      ...table(
        ["After step", "Condition", "Goes to", "Branch"],
        decisionEdges.map((e) => [
          `${mdText(labelOf.get(e.from) ?? e.from)} (${mdCode(e.from)})`,
          conditionOf(e) ? mdText(conditionOf(e)) : "—",
          `${mdText(labelOf.get(e.to) ?? e.to)} (${mdCode(e.to)})`,
          (outgoing.get(e.from)?.length ?? 0) > 1 ? "one of several ways out" : "the only way out: the condition describes what happens inside the step",
        ]),
      ),
      "",
    );
  }

  /* 6. Routing */
  const governed = charterThresholds(charter);
  push("## 6. Routing to the review gate", "");
  push(
    `Routing mode: ${ctx.routing.effective.mode === "always_human" ? "always human (every claim waits for a person)" : "risk-based (a claim is decided without a person only when every condition below holds)"}. The value in force is the stricter of the operator setting and the charter's governed value, so charter governance can tighten routing and never loosen it.`,
    "",
  );
  push(
    ...table(
      ["Threshold", "Operator setting", "Governed by this charter version", "In force"],
      THRESHOLD_KEYS.map((key: RoutingThresholdKey) => [
        mdCode(key),
        formatThreshold(key, thresholdValue(ctx.routing.operator, key)),
        governed[key] === undefined ? "not governed" : formatThreshold(key, governed[key] as number),
        formatThreshold(key, thresholdValue(ctx.routing.effective, key)),
      ]),
    ),
    "",
    "The operator setting is the value configured now; the setting in force when an older claim was graded is not recorded.",
    "",
    "The review gate sends a claim to a person when any of these holds:",
    "",
  );
  const declaredIds = new Set(controls.map((c) => c.control.id));
  for (const rule of GATE_RULES) {
    const by = rule.declaredBy.filter((id) => declaredIds.has(id));
    push(`- ${mdBlock(rule.rule)}. ${by.length > 0 ? `Declared by ${by.map(mdCode).join(", ")}.` : "Enforced by the gate; no control on this charter declares it."}`);
  }
  push("");

  /* 7. Clocks */
  const p = NAIC_MODEL_PROFILE;
  push("## 7. Clocks", "");
  push(
    ...table(
      ["Clock", "Deadline", "Reference"],
      [
        ["Acknowledge notification of claim", formatRegulatoryDays(p.ackDays, clockCounting(p, "ack_15d")), MDL_902.ack],
        ["Provide claim forms, instructions and assistance", `with the acknowledgment (within ${formatRegulatoryDays(p.ackDays, clockCounting(p, "ack_15d"))} of notification)`, MDL_902.forms],
        ["Reply to other pertinent communications", formatRegulatoryDays(p.pertinentReplyDays, p.dayCounting), MDL_902.pertinentReply],
        ["Accept or deny after proofs of loss", formatRegulatoryDays(p.decisionDays, clockCounting(p, "decision_21d")), MDL_902.decision],
        ["Status letter while the investigation is incomplete", `every ${formatRegulatoryDays(p.statusIntervalDays, clockCounting(p, "status_45d"))} from notification`, MDL_902.moreTime],
        ["How days are counted", describeDayCounting(p), MDL_902.days],
        ["Claim file must allow events and dates to be reconstructed", "always", MDL_902.fileDocumentation],
      ].map(([clock, deadline, ref]) => [clock, mdText(deadline), mdText(ref)]),
    ),
    "",
    `Source: ${mdText(p.label)}, ${mdText(p.source)}. Verification flag: ${mdCode(p.verification)}. Days are UTC calendar days; a deadline runs to the end of its last day.`,
    "",
    "State profiles in the registry:",
    "",
  );
  push(
    ...table(
      ["Profile", "States", "Day counting", "Verification", "Source"],
      REGULATORY_PROFILES.map((profile) => [
        `${mdText(profile.label)} (${mdCode(profile.id)})`,
        profile.states === "*" ? "default" : profile.states.map(mdText).join(", "),
        mdText(describeDayCounting(profile)),
        profile.verification === "needs_legal_review" ? `${mdCode(profile.verification)}: illustrative, confirm against the adopting state's regulation before use` : mdCode(profile.verification),
        mdText(profile.source),
      ]),
    ),
    "",
  );

  /* 8. Exception paths */
  push("## 8. Exception paths", "");
  push("What the code does when a step leaves the declared flow. This list is a code-owned catalogue, not a count of how often each path was taken.", "");
  push(
    ...table(
      ["Path", "Trigger", "Step", "Destination", "Ledger action"],
      EXCEPTION_PATHS.map((x) => [mdText(x.name), mdText(x.trigger), x.host === "any" ? "any step" : mdCode(x.host), mdText(x.destination), x.ledgerActions.map(mdCode).join(", ")]),
    ),
    "",
  );

  /* 9. Step warrants */
  push("## 9. Step warrants", "");
  push("Who is entitled to decide each step, derived from today's wiring. Nothing here is stored on the charter and nothing proposes widening an agent's authority.", "");
  push(
    ...table(
      ["Step", "Performed by", "Warrant", "Model tasks"],
      warrants.map((w) => [
        `${mdText(w.label)} (${mdCode(w.step)})`,
        w.agent === "human" ? "a person" : mdCode(w.agent),
        WARRANT_LABEL[w.warrant],
        [...w.tasks.map(mdCode), ...w.sideTasks.map((t) => `${mdCode(t)} (letter)`)].join(", ") || "none",
      ]),
    ),
    "",
  );

  /* 10. Change history */
  const amendmentById = new Map(ctx.amendments.map((a) => [a.id, a] as const));
  const changelog = Array.isArray(charter.changelog) ? charter.changelog : [];
  push("## 10. Change history", "");
  push(
    ...table(
      ["Version", "Date", "Change", "Amendment", "Resolved by"],
      changelog.map((entry) => {
        const amendment = entry.proposalId ? amendmentById.get(entry.proposalId) : undefined;
        const resolver = amendment?.status === "accepted" && amendment.resolvedBy ? mdText(amendment.resolvedBy) : entry.proposalId ? "no accepted resolution on file" : "—";
        return [`v${mdText(entry.version)}`, day(entry.at), mdText(entry.change), entry.proposalId ? mdCode(entry.proposalId) : "—", resolver];
      }),
    ),
    "",
  );

  /* 11. Fineness Check */
  push("## 11. Fineness Check", "");
  push("Each check is listed with its result. There is no score: passing means the charter is well-formed, not that it is correct.", "");
  for (const c of ctx.fineness.checks) {
    const question = Object.hasOwn(FINENESS_QUESTIONS, c.id) ? FINENESS_QUESTIONS[c.id as FinenessCheckId] : "";
    push(`- ${c.status === "pass" ? "PASS" : c.status === "warn" ? "WARN" : "FAIL"} ${mdCode(c.id)}: ${mdText(question)} ${mdText(c.detail)}`.trimEnd());
    for (const s of c.subjects) push(`  - ${mdBlock(s)}`);
  }
  push("");

  /* 12. Limits */
  push(
    "## 12. Limits of this document",
    "",
    "- It is descriptive. Nothing executes from it; the pipeline runs from code and reads the charter in the store.",
    "- It was generated and has not been legally reviewed. State profiles other than the model text keep their needs_legal_review flag.",
    "- Declared-only controls are statements. Accepting an amendment that adds a control changes this document and enforces nothing new.",
    "- A final stamp means no Fineness check failed. It does not mean the process is right.",
    "- The canonical hash identifies the charter content. It is not a signature and proves nothing about who produced the file.",
    "",
  );

  return `${out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}
