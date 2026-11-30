/**
 * Fineness Check — a well-formedness checklist for a charter (WP6). Passing means well-formed, not correct.
 *
 * `assessCharter` runs a fixed list of checks in four groups and returns each with its status and the subjects it
 * found. There is no score: a reader sees which checks fail, which warn and what they point at. The Dossier is
 * stamped "final" only when no check fails (warnings do not block it).
 *
 *  structure   every edge joins declared steps; every step is reachable; one start and one end; each conditional
 *              flow leaves a step that has another way out (warn); control ids are unique.
 *  controls    each SLA control cites an entry of the MDL-902 registry; no control cites a reference outside it;
 *              each governed threshold has its control; declared-only controls are listed (warn); rules the review
 *              gate enforces that no control declares are listed (warn).
 *  provenance  no placeholder text; every version after the baseline names an accepted amendment with a resolver.
 *  integrity   the active document equals its version snapshot; changelog versions are unique and continuous; each
 *              amendment in the changelog has its `charter.version.bumped` event on the ledger, and (for the active
 *              document) the ledger records no version bump that the changelog lacks.
 *
 * What it cannot tell you: whether a control is the right control, whether a cited section says what the control
 * says, or whether the process is a good one. The integrity checks catch an at-rest edit of the active document and
 * an at-rest rollback of it to an earlier published version (the ledger still holds the later version's bump). They
 * do not catch someone who rewrites the active document and its snapshot together, or who also removes the bump
 * events (that breaks the ledger's hash chain, which the ledger verification reports, not this check), and they do
 * not make the pipeline fail closed (the pipeline never calls them).
 *
 * Pure: no clock, no I/O.
 */
import { bumpMinor, charterThresholds } from "@/agents/assayer/charter";
import type { AuditEvent, CharterAmendment, CharterControl, CharterEdge, CharterNode, FinenessCheck, FinenessReport, ProcessCharter, RoutingThresholdKey } from "@/core/types";
import { GATE_RULES, THRESHOLD_CONTROL_IDS, controlEnforcement, isThresholdControl } from "./control-coverage";
import { canonicalize } from "./dossier/canonical";
import { citesOutsideRegistry, isCataloguedReference } from "./hallmarks";

export interface FinenessContext {
  /** Published snapshots by version (`version:<v>` documents). */
  snapshots: ReadonlyMap<string, ProcessCharter>;
  amendments: readonly CharterAmendment[];
  events: readonly AuditEvent[];
  /** Whether `charter` is the active document (integrity checks apply only to it). */
  isActive: boolean;
}

/** Check ids in report order. A test pins this list, so adding a check is a visible change. */
export const FINENESS_CHECK_IDS = [
  "structure.steps_and_flows",
  "structure.reachable",
  "structure.single_start_end",
  "structure.conditional_branches",
  "structure.unique_control_ids",
  "controls.sla_cites_registry",
  "controls.references_in_registry",
  "controls.threshold_controls",
  "controls.declared_only",
  "controls.undeclared_gate_rules",
  "provenance.placeholder_text",
  "provenance.amendment_resolver",
  "integrity.active_matches_snapshot",
  "integrity.changelog_continuous",
  "integrity.bumps_on_ledger",
] as const;
export type FinenessCheckId = (typeof FINENESS_CHECK_IDS)[number];

/** What each check asks, in a sentence (shown with the check whatever its status). */
export const FINENESS_QUESTIONS: Readonly<Record<FinenessCheckId, string>> = {
  "structure.steps_and_flows": "Step ids are unique and every flow joins two declared steps.",
  "structure.reachable": "Every step can be reached from the first step.",
  "structure.single_start_end": "The charter has one start step and one end step.",
  "structure.conditional_branches": "A flow with a condition leaves a step that has at least one other way out.",
  "structure.unique_control_ids": "No two controls share an id.",
  "controls.sla_cites_registry": "Every deadline (SLA) control cites an entry of the regulatory registry.",
  "controls.references_in_registry": "No control cites a regulatory reference the registry does not hold.",
  "controls.threshold_controls": "Every governed routing threshold has its control on the charter.",
  "controls.declared_only": "Controls that no evaluator replays are listed.",
  "controls.undeclared_gate_rules": "Rules the review gate enforces that no control declares are listed.",
  "provenance.placeholder_text": "No step, control or flow carries placeholder text.",
  "provenance.amendment_resolver": "Every version after the baseline names an accepted amendment with a resolver.",
  "integrity.active_matches_snapshot": "The active charter document equals the snapshot of its version.",
  "integrity.changelog_continuous": "Changelog versions are unique, in sequence, and end at the charter's version.",
  // Also fails, for the active document, when the ledger holds a version bump the changelog lacks (an at-rest rollback);
  // the sentence is unchanged because it is printed in every generated procedure and so is part of its hash.
  "integrity.bumps_on_ledger": "Every amendment in the changelog has its version-bump event on the audit ledger.",
};

const GROUP_OF = (id: FinenessCheckId): FinenessCheck["group"] => id.slice(0, id.indexOf(".")) as FinenessCheck["group"];

/** Subjects are capped so one broken document cannot produce an unbounded report; the detail states the full count. */
const MAX_SUBJECTS = 50;

function check(id: FinenessCheckId, status: FinenessCheck["status"], subjects: readonly string[], detail: string): FinenessCheck {
  return { id, group: GROUP_OF(id), status, subjects: subjects.slice(0, MAX_SUBJECTS), detail };
}

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/* ───────────────────────────── Defensive readers ───────────────────────────── */

const nodesOf = (c: ProcessCharter): CharterNode[] => (Array.isArray(c.nodes) ? c.nodes : []);
const edgesOf = (c: ProcessCharter): CharterEdge[] => (Array.isArray(c.edges) ? c.edges : []);
const controlsOf = (n: CharterNode): CharterControl[] => (Array.isArray(n.controls) ? n.controls : []);
const changelogOf = (c: ProcessCharter) => (Array.isArray(c.changelog) ? c.changelog : []);
const flowName = (e: CharterEdge) => `${e.from} → ${e.to}`;

function duplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const v of values) (seen.has(v) ? dup : seen).add(v);
  return [...dup];
}

/* ───────────────────────────── Structure ───────────────────────────── */

function structureChecks(charter: ProcessCharter): FinenessCheck[] {
  const nodes = nodesOf(charter);
  const edges = edgesOf(charter);
  const ids = nodes.map((n) => n.id as string);
  const declared = new Set(ids);

  const dupSteps = duplicates(ids).map((id) => `duplicate step ${id}`);
  const dangling = edges.filter((e) => !declared.has(e.from) || !declared.has(e.to)).map((e) => `${flowName(e)} (undeclared step)`);
  const dupFlows = duplicates(edges.map(flowName)).map((f) => `duplicate flow ${f}`);
  const emptyCharter = nodes.length === 0 ? ["no steps declared"] : [];
  const wiring = [...emptyCharter, ...dupSteps, ...dangling, ...dupFlows];

  const incoming = new Map<string, number>(ids.map((id) => [id, 0]));
  const outgoing = new Map<string, number>(ids.map((id) => [id, 0]));
  for (const e of edges) {
    if (!declared.has(e.from) || !declared.has(e.to)) continue;
    incoming.set(e.to, (incoming.get(e.to) ?? 0) + 1);
    outgoing.set(e.from, (outgoing.get(e.from) ?? 0) + 1);
  }
  const starts = ids.filter((id) => (incoming.get(id) ?? 0) === 0);
  const ends = ids.filter((id) => (outgoing.get(id) ?? 0) === 0);

  // Reachability from the first start step (or the first declared step when a cycle leaves no start).
  const origin = starts[0] ?? ids[0];
  const reached = new Set<string>(origin ? [origin] : []);
  const queue = origin ? [origin] : [];
  while (queue.length > 0) {
    const at = queue.shift() as string;
    for (const e of edges) {
      if (e.from !== at || !declared.has(e.to) || reached.has(e.to)) continue;
      reached.add(e.to);
      queue.push(e.to);
    }
  }
  const unreachable = ids.filter((id) => !reached.has(id));

  const startEnd = [
    ...(starts.length === 0 ? ["no start step (every step has an incoming flow)"] : starts.length > 1 ? starts.map((s) => `start: ${s}`) : []),
    ...(ends.length === 0 ? ["no end step (every step has an outgoing flow)"] : ends.length > 1 ? ends.map((s) => `end: ${s}`) : []),
  ];

  const lonelyConditions = edges.filter((e) => typeof e.condition === "string" && e.condition.trim() !== "" && (outgoing.get(e.from) ?? 0) < 2).map(flowName);

  const dupControls = duplicates(nodes.flatMap((n) => controlsOf(n).map((c) => c.id)));

  return [
    check(
      "structure.steps_and_flows",
      wiring.length > 0 ? "fail" : "pass",
      wiring,
      wiring.length > 0 ? `${plural(wiring.length, "problem")} in the step and flow declarations.` : `${plural(nodes.length, "step")} and ${plural(edges.length, "flow")}; every flow joins declared steps.`,
    ),
    check(
      "structure.reachable",
      unreachable.length > 0 ? "fail" : "pass",
      unreachable,
      unreachable.length > 0 ? `${plural(unreachable.length, "step")} cannot be reached from ${origin}.` : origin ? `Every step is reachable from ${origin}.` : "No steps to reach.",
    ),
    check(
      "structure.single_start_end",
      starts.length === 1 && ends.length === 1 ? "pass" : "fail",
      startEnd,
      starts.length === 1 && ends.length === 1 ? `Starts at ${starts[0]}, ends at ${ends[0]}.` : `Found ${plural(starts.length, "start step")} and ${plural(ends.length, "end step")}; a charter needs exactly one of each.`,
    ),
    check(
      "structure.conditional_branches",
      lonelyConditions.length > 0 ? "warn" : "pass",
      lonelyConditions,
      lonelyConditions.length > 0
        ? `${plural(lonelyConditions.length, "flow")} ${lonelyConditions.length === 1 ? "carries" : "carry"} a condition although the step has no other way out, so the condition describes what happens inside the step rather than a branch.`
        : "Every conditional flow leaves a step with another way out.",
    ),
    check(
      "structure.unique_control_ids",
      dupControls.length > 0 ? "fail" : "pass",
      dupControls,
      dupControls.length > 0 ? `${plural(dupControls.length, "control id")} used more than once.` : "Control ids are unique.",
    ),
  ];
}

/* ───────────────────────────── Controls ───────────────────────────── */

function controlChecks(charter: ProcessCharter): FinenessCheck[] {
  const controls = nodesOf(charter).flatMap((n) => controlsOf(n));
  const ids = new Set(controls.map((c) => c.id));

  const sla = controls.filter((c) => c.kind === "sla");
  const slaUncited = sla.filter((c) => !isCataloguedReference(c.regulatoryRef)).map((c) => c.id);

  // The reference text itself is not echoed: a generated document never prints a reference the registry lacks.
  const outside = controls.filter((c) => citesOutsideRegistry(c.regulatoryRef)).map((c) => c.id);

  const governed = Object.keys(charterThresholds(charter)) as RoutingThresholdKey[];
  const missingThresholdControls = governed.filter((key) => !ids.has(THRESHOLD_CONTROL_IDS[key])).map((key) => `${key} (expects ${THRESHOLD_CONTROL_IDS[key]})`);

  const declaredOnly = controls.filter((c) => controlEnforcement(c.id) === "declared_only").map((c) => c.id);

  const undeclaredRules = GATE_RULES.filter((r) => !r.declaredBy.some((id) => ids.has(id))).map((r) => r.rule);

  return [
    check(
      "controls.sla_cites_registry",
      slaUncited.length > 0 ? "fail" : "pass",
      slaUncited,
      slaUncited.length > 0
        ? `${plural(slaUncited.length, "deadline control")} ${slaUncited.length === 1 ? "cites" : "cite"} no entry of the regulatory registry.`
        : `${plural(sla.length, "deadline control")}, each citing a registry entry. A match means the reference exists in the registry, not that the control was legally reviewed.`,
    ),
    check(
      "controls.references_in_registry",
      outside.length > 0 ? "fail" : "pass",
      outside,
      outside.length > 0
        ? `${plural(outside.length, "control")} ${outside.length === 1 ? "cites" : "cite"} a regulatory reference that is not in the registry (src/core/regulatory.ts); the reference is withheld from generated documents.`
        : "Every regulatory reference on the charter is a registry entry.",
    ),
    check(
      "controls.threshold_controls",
      missingThresholdControls.length > 0 ? "fail" : "pass",
      missingThresholdControls,
      missingThresholdControls.length > 0
        ? `${plural(missingThresholdControls.length, "governed threshold")} without its control on the charter.`
        : governed.length === 0
          ? "No routing threshold is governed by this charter version."
          : `${plural(governed.length, "governed threshold")}, each with its control.`,
    ),
    check(
      "controls.declared_only",
      declaredOnly.length > 0 ? "warn" : "pass",
      declaredOnly,
      declaredOnly.length > 0
        ? `${plural(declaredOnly.length, "control")} of ${controls.length} ${declaredOnly.length === 1 ? "is" : "are"} declared-only: the charter states ${declaredOnly.length === 1 ? "it" : "them"} and no evaluator checks a claim against ${declaredOnly.length === 1 ? "it" : "them"}.${declaredOnly.some(isThresholdControl) ? " A governed-threshold control among them is applied by routing to every claim; what it lacks is a conformance evaluator." : ""}`
        : "Every control is replayed by the conformance check.",
    ),
    check(
      "controls.undeclared_gate_rules",
      undeclaredRules.length > 0 ? "warn" : "pass",
      undeclaredRules,
      undeclaredRules.length > 0
        ? `The review gate enforces ${plural(undeclaredRules.length, "rule")} that no control on this charter declares.`
        : "Every rule the review gate enforces is declared by a control.",
    ),
  ];
}

/* ───────────────────────────── Provenance ───────────────────────────── */

const PLACEHOLDER = /\b(?:TODO|TBD|TBC|FIXME|XXX+|lorem ipsum|placeholder|to be (?:determined|confirmed|decided|defined)|fill (?:this |me )?in|insert [^.]{0,40} here)\b|\?\?\?/i;
/** Shorter than this, a description is a stub rather than a statement. */
const MIN_STATEMENT_CHARS = 12;

function placeholderSubjects(charter: ProcessCharter): string[] {
  const out: string[] = [];
  const scan = (where: string, value: unknown, minChars = 0) => {
    const s = typeof value === "string" ? value.trim() : "";
    if (s === "") out.push(`${where}: empty`);
    else if (PLACEHOLDER.test(s)) out.push(`${where}: placeholder text`);
    else if (s.length < minChars) out.push(`${where}: shorter than ${minChars} characters`);
  };
  scan("charter name", charter.name);
  scan("charter description", charter.description, MIN_STATEMENT_CHARS);
  for (const node of nodesOf(charter)) {
    scan(`step ${node.id} label`, node.label);
    scan(`step ${node.id} description`, node.description, MIN_STATEMENT_CHARS);
    for (const c of controlsOf(node)) scan(`control ${c.id}`, c.description, MIN_STATEMENT_CHARS);
  }
  for (const e of edgesOf(charter)) if (e.condition !== undefined && PLACEHOLDER.test(String(e.condition))) out.push(`flow ${flowName(e)}: placeholder text`);
  return out;
}

/** A version is published when its snapshot exists, or when it is the version of the active document. */
const isPublished = (version: string, charter: ProcessCharter, ctx: FinenessContext) => ctx.snapshots.has(version) || (ctx.isActive && version === charter.version);

function provenanceChecks(charter: ProcessCharter, ctx: FinenessContext): FinenessCheck[] {
  const placeholders = placeholderSubjects(charter);
  const amendmentById = new Map(ctx.amendments.map((a) => [a.id, a] as const));

  const failing: string[] = [];
  const pending: string[] = [];
  const later = changelogOf(charter).slice(1);
  for (const entry of later) {
    if (!entry.proposalId) {
      // A version that exists only in memory (a what-if not yet filed) has no amendment to name yet.
      if (isPublished(entry.version, charter, ctx)) failing.push(`v${entry.version}: names no amendment`);
      else pending.push(`v${entry.version}: not filed as an amendment yet`);
      continue;
    }
    const amendment = amendmentById.get(entry.proposalId);
    const resolved = amendment?.status === "accepted" && typeof amendment.resolvedBy === "string" && amendment.resolvedBy.trim() !== "";
    if (resolved) continue;
    if (!isPublished(entry.version, charter, ctx)) pending.push(`v${entry.version}: ${entry.proposalId} is not accepted yet`);
    else if (!amendment) failing.push(`v${entry.version}: ${entry.proposalId} is not on file`);
    else failing.push(`v${entry.version}: ${entry.proposalId} has no accepted resolution with a resolver`);
  }

  return [
    check(
      "provenance.placeholder_text",
      placeholders.length > 0 ? "fail" : "pass",
      placeholders,
      placeholders.length > 0 ? `${plural(placeholders.length, "text")} on the charter ${placeholders.length === 1 ? "is" : "are"} empty, a stub or a placeholder.` : "No placeholder or stub text found.",
    ),
    check(
      "provenance.amendment_resolver",
      failing.length > 0 ? "fail" : pending.length > 0 ? "warn" : "pass",
      [...failing, ...pending],
      failing.length > 0
        ? `${plural(failing.length, "version")} after the baseline cannot be traced to an accepted amendment with a named resolver.`
        : pending.length > 0
          ? `${plural(pending.length, "unpublished version")} ${pending.length === 1 ? "waits" : "wait"} for a person to accept an amendment; until then the change has no verifier.`
          : later.length === 0
            ? "Baseline only: no amendment has changed this charter. Baseline controls have no named verifier and are shown as unattested."
            : `${plural(later.length, "version")} after the baseline, each from an accepted amendment with a named resolver. Baseline controls remain unattested.`,
    ),
  ];
}

/* ───────────────────────────── Integrity ───────────────────────────── */

const SEMVER = /^\d+\.\d+\.\d+$/;

function integrityChecks(charter: ProcessCharter, ctx: FinenessContext): FinenessCheck[] {
  const version = String(charter.version);
  const changelog = changelogOf(charter);
  const versions = changelog.map((e) => String(e.version));

  // 1. Active document vs. its snapshot.
  let snapshotCheck: FinenessCheck;
  if (!ctx.isActive) {
    snapshotCheck = check("integrity.active_matches_snapshot", "pass", [], "Not the active document: this check applies to the active charter only.");
  } else {
    const snapshot = ctx.snapshots.get(version);
    if (!snapshot) {
      snapshotCheck = check("integrity.active_matches_snapshot", "fail", [`v${version}: no snapshot`], `The active charter says it is v${version}, and no snapshot of that version is stored to compare it with.`);
    } else if (canonicalize(snapshot) !== canonicalize(charter)) {
      snapshotCheck = check(
        "integrity.active_matches_snapshot",
        "fail",
        [`v${version}: active document differs from its snapshot`],
        `The active charter differs from the stored snapshot of v${version}: it was changed at rest, outside an amendment. This check reads; it does not stop the pipeline from using the edited document.`,
      );
    } else {
      snapshotCheck = check("integrity.active_matches_snapshot", "pass", [], `The active document equals the snapshot of v${version}. An edit that rewrites both documents would not be caught here.`);
    }
  }

  // 2. Changelog shape.
  const problems: string[] = [];
  if (versions.length === 0) problems.push("empty changelog");
  for (const v of versions) if (!SEMVER.test(v)) problems.push(`v${v}: not a major.minor.patch version`);
  for (const v of duplicates(versions)) problems.push(`v${v}: listed more than once`);
  for (let i = 1; i < versions.length; i++) {
    if (SEMVER.test(versions[i - 1]) && SEMVER.test(versions[i]) && bumpMinor(versions[i - 1]) !== versions[i]) problems.push(`v${versions[i - 1]} → v${versions[i]}: not the next minor version`);
  }
  if (versions.length > 0 && versions.at(-1) !== version) problems.push(`charter is v${version} but the changelog ends at v${versions.at(-1)}`);

  // 3. Ledger evidence for each published amendment version.
  const bumped = new Set<string>();
  for (const e of ctx.events) {
    if (e.action !== "charter.version.bumped") continue;
    const d = e.detail as { proposalId?: unknown; to?: unknown };
    if (typeof d?.proposalId === "string" && typeof d.to === "string") bumped.add(`${d.proposalId}|${d.to}`);
  }
  const withAmendment = changelog.filter((e) => typeof e.proposalId === "string" && e.proposalId !== "");
  const published = withAmendment.filter((e) => isPublished(String(e.version), charter, ctx));
  const unpublished = withAmendment.length - published.length;
  const noEvent = published.filter((e) => !bumped.has(`${e.proposalId}|${e.version}`)).map((e) => `v${e.version}: ${e.proposalId}`);

  // The other direction, for the active document only: a version the ledger says was published and the changelog
  // does not list. That is what an at-rest rollback looks like: the active document is replaced by an earlier
  // snapshot (so it equals that snapshot and its changelog is continuous) while the ledger still holds the bump.
  const listed = new Set(versions);
  const notInChangelog: string[] = [];
  if (ctx.isActive) {
    for (const key of bumped) {
      const at = key.lastIndexOf("|");
      const to = key.slice(at + 1);
      if (!listed.has(to)) notInChangelog.push(`v${to}: ${key.slice(0, at)} is on the ledger and not in the changelog`);
    }
  }
  const ledgerProblems = [...noEvent, ...notInChangelog];

  return [
    snapshotCheck,
    check(
      "integrity.changelog_continuous",
      problems.length > 0 ? "fail" : "pass",
      problems,
      problems.length > 0 ? `${plural(problems.length, "problem")} in the changelog.` : `${plural(versions.length, "version")} in sequence, ending at v${version}.`,
    ),
    check(
      "integrity.bumps_on_ledger",
      ledgerProblems.length > 0 ? "fail" : "pass",
      ledgerProblems,
      notInChangelog.length > 0
        ? `The audit ledger records ${plural(notInChangelog.length, "version bump")} that the active charter's changelog does not list: the active document is older than the last version the ledger says was published (rolled back at rest, outside an amendment).${
            noEvent.length > 0 ? ` Also, ${plural(noEvent.length, "amendment version")} in the changelog ${noEvent.length === 1 ? "has" : "have"} no charter.version.bumped event.` : ""
          } This check reads; it does not stop the pipeline from using the document.`
        : noEvent.length > 0
          ? `${plural(noEvent.length, "amendment version")} in the changelog ${noEvent.length === 1 ? "has" : "have"} no charter.version.bumped event on the audit ledger.`
          : published.length === 0
            ? `No published amendment version to look for on the ledger${unpublished > 0 ? ` (${plural(unpublished, "unpublished version")} not checked)` : ""}.`
            : `${plural(published.length, "amendment version")} found on the ledger${unpublished > 0 ? ` (${plural(unpublished, "unpublished version")} not checked)` : ""}.`,
    ),
  ];
}

/* ───────────────────────────── Entry point ───────────────────────────── */

export function assessCharter(charter: ProcessCharter, ctx: FinenessContext): FinenessReport {
  const checks = [...structureChecks(charter), ...controlChecks(charter), ...provenanceChecks(charter, ctx), ...integrityChecks(charter, ctx)];
  const failed = checks.filter((c) => c.status === "fail").length;
  const warned = checks.filter((c) => c.status === "warn").length;
  return { charterVersion: String(charter.version), checks, failed, warned, stamp: failed === 0 ? "final" : "draft" };
}
