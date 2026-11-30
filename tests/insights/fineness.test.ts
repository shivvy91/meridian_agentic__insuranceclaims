/**
 * Fineness Check (WP6): the shipped charter's result is pinned check by check, one mutated charter per check
 * proves the check fires, and the integrity check is exercised against a real store edited at rest.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeInsightDeps } from "../helpers";
import { CONTROL_IDS, DEFAULT_PROCESS_CHARTER, applyCharterChange } from "@/agents/assayer/charter";
import { MDL_902 } from "@/core/regulatory";
import type { AuditEvent, CharterAmendment, CharterNode, FinenessCheck, ProcessCharter, StepId } from "@/core/types";
import { GATE_RULES } from "@/insights/control-coverage";
import { loadDossierInputs } from "@/insights/dossier";
import { FINENESS_CHECK_IDS, FINENESS_QUESTIONS, assessCharter, type FinenessCheckId, type FinenessContext } from "@/insights/fineness";

const AT = "2026-11-02T12:00:00.000Z";

const base = (): ProcessCharter => structuredClone(DEFAULT_PROCESS_CHARTER);

/** A context in which `charter` is the active document and its own version's snapshot is an identical copy. */
function activeCtx(charter: ProcessCharter, overrides: Partial<FinenessContext> = {}): FinenessContext {
  return { snapshots: new Map([[charter.version, structuredClone(charter)]]), amendments: [], events: [], isActive: true, ...overrides };
}

const find = (checks: readonly FinenessCheck[], id: FinenessCheckId): FinenessCheck => {
  const hit = checks.find((c) => c.id === id);
  if (!hit) throw new Error(`check ${id} missing`);
  return hit;
};

const run = (charter: ProcessCharter, overrides: Partial<FinenessContext> = {}) => assessCharter(charter, activeCtx(charter, overrides));
const statusOf = (charter: ProcessCharter, id: FinenessCheckId, overrides: Partial<FinenessContext> = {}) => find(run(charter, overrides).checks, id).status;
const nodeOf = (charter: ProcessCharter, id: StepId): CharterNode => charter.nodes.find((n) => n.id === id) as CharterNode;

const amendment = (id: string, overrides: Partial<CharterAmendment> = {}): CharterAmendment => ({
  id,
  createdAt: AT,
  source: "human_correction",
  title: "t",
  description: "d",
  change: {},
  evidenceClaimIds: [],
  status: "accepted",
  resolvedAt: AT,
  resolvedBy: "governance.lead",
  ...overrides,
});

const bumpEvent = (proposalId: string, to: string): AuditEvent => ({
  seq: 1,
  id: "evt_1",
  ts: AT,
  actor: { type: "human", id: "governance.lead" },
  action: "charter.version.bumped",
  category: "workflow",
  detail: { proposalId, to },
  prevHash: "",
  hash: "",
});

/** v1.1.0 with one control added by `AMD-X-001` (null: the changelog names no amendment), plus the snapshots of both versions. */
function amended(proposalId: string | null = "AMD-X-001") {
  const v1 = base();
  const v2 = applyCharterChange(
    v1,
    { kind: "add_control", node: "verify", control: { id: "CTRL-X", kind: "evidence", description: "Photographs of the damage are attached before verification." } },
    { at: AT, ...(proposalId ? { proposalId } : {}) },
  );
  const snapshots = new Map<string, ProcessCharter>([
    [v1.version, structuredClone(v1)],
    [v2.version, structuredClone(v2)],
  ]);
  return { v1, v2, snapshots };
}

describe("the shipped charter", () => {
  const report = run(base());

  it("runs the pinned list of checks, in order, each with a question and a group", () => {
    expect(report.checks.map((c) => c.id)).toEqual([...FINENESS_CHECK_IDS]);
    expect(FINENESS_CHECK_IDS).toHaveLength(15);
    for (const c of report.checks) {
      expect(FINENESS_QUESTIONS[c.id as FinenessCheckId]).toMatch(/\.$/);
      expect(c.group).toBe(c.id.split(".")[0]);
      expect(c.detail.length).toBeGreaterThan(10);
    }
    expect(new Set(report.checks.map((c) => c.group))).toEqual(new Set(["structure", "controls", "provenance", "integrity"]));
  });

  it("has exactly three warnings and no failure, so it is stamped final", () => {
    expect(Object.fromEntries(report.checks.map((c) => [c.id, c.status]))).toEqual({
      "structure.steps_and_flows": "pass",
      "structure.reachable": "pass",
      "structure.single_start_end": "pass",
      "structure.conditional_branches": "warn",
      "structure.unique_control_ids": "pass",
      "controls.sla_cites_registry": "pass",
      "controls.references_in_registry": "pass",
      "controls.threshold_controls": "pass",
      "controls.declared_only": "warn",
      "controls.undeclared_gate_rules": "warn",
      "provenance.placeholder_text": "pass",
      "provenance.amendment_resolver": "pass",
      "integrity.active_matches_snapshot": "pass",
      "integrity.changelog_continuous": "pass",
      "integrity.bumps_on_ledger": "pass",
    });
    expect(report).toMatchObject({ charterVersion: "1.0.0", failed: 0, warned: 3, stamp: "final" });
  });

  it("names what each warning points at", () => {
    expect(find(report.checks, "structure.conditional_branches").subjects).toEqual(["grade → human_review", "human_review → decision_notice"]);
    expect(find(report.checks, "controls.declared_only").subjects).toEqual([
      CONTROL_IDS.fnolDated,
      CONTROL_IDS.sorLinked,
      CONTROL_IDS.payoutMath,
      CONTROL_IDS.riskRouting,
      CONTROL_IDS.payoutIdempotent,
      CONTROL_IDS.sorSettled,
    ]);
    expect(find(report.checks, "controls.undeclared_gate_rules").subjects).toEqual([
      "Claimant is a third party, not the named insured",
      "The named-insured document check failed",
      "No policyholder email on file to verify the claimant's email against",
      "Claimant email differs from the policyholder email on file",
    ]);
  });

  it("returns checks and counts, never a score", () => {
    expect(Object.keys(report).sort()).toEqual(["charterVersion", "checks", "failed", "stamp", "warned"]);
    for (const c of report.checks) expect(Object.keys(c).sort()).toEqual(["detail", "group", "id", "status", "subjects"]);
    expect(JSON.stringify(report)).not.toMatch(/score|percent|%/i);
  });

  it("is pure: the charter and the context are unchanged, and the result is repeatable", () => {
    const charter = base();
    const ctx = activeCtx(charter);
    const before = JSON.stringify([charter, [...ctx.snapshots]]);
    const first = assessCharter(charter, ctx);
    expect(JSON.stringify([charter, [...ctx.snapshots]])).toBe(before);
    expect(assessCharter(charter, ctx)).toEqual(first);
  });
});

describe("structure checks fire on a mutated charter", () => {
  it("steps_and_flows: a flow to an undeclared step, a duplicate step and a duplicate flow", () => {
    const dangling = base();
    dangling.edges.push({ from: "grade", to: "appeal" as StepId });
    const check = find(run(dangling).checks, "structure.steps_and_flows");
    expect(check.status).toBe("fail");
    expect(check.subjects).toEqual(["grade → appeal (undeclared step)"]);

    const twice = base();
    twice.nodes.push(structuredClone(nodeOf(twice, "verify")));
    expect(find(run(twice).checks, "structure.steps_and_flows").subjects).toContain("duplicate step verify");

    const repeated = base();
    repeated.edges.push({ from: "intake", to: "crm_open" });
    expect(find(run(repeated).checks, "structure.steps_and_flows").subjects).toEqual(["duplicate flow intake → crm_open"]);
  });

  it("reachable: an island of steps nothing leads to", () => {
    const charter = base();
    const island = (id: string): CharterNode => ({ ...structuredClone(nodeOf(charter, "crm_open")), id: id as StepId, controls: [] });
    charter.nodes.push(island("island_a"), island("island_b"));
    charter.edges.push({ from: "island_a" as StepId, to: "island_b" as StepId }, { from: "island_b" as StepId, to: "island_a" as StepId });
    const report = run(charter);
    expect(find(report.checks, "structure.reachable")).toMatchObject({ status: "fail", subjects: ["island_a", "island_b"] });
    // Both island steps have a flow in and a flow out, so only reachability catches them.
    expect(find(report.checks, "structure.single_start_end").status).toBe("pass");
    expect(report.stamp).toBe("draft");
  });

  it("single_start_end: a cut flow leaves two starts and two ends", () => {
    const charter = base();
    charter.edges = charter.edges.filter((e) => !(e.from === "crm_settle" && e.to === "compliance_close"));
    const check = find(run(charter).checks, "structure.single_start_end");
    expect(check.status).toBe("fail");
    expect(check.subjects).toEqual(["start: intake", "start: compliance_close", "end: crm_settle", "end: compliance_close"]);
  });

  it("conditional_branches: clears when the lone conditions are removed, and names a new one", () => {
    const cleared = base();
    for (const e of cleared.edges) if (e.from === "grade" || e.from === "human_review") delete e.condition;
    expect(statusOf(cleared, "structure.conditional_branches")).toBe("pass");

    const added = base();
    (added.edges.find((e) => e.from === "intake") as { condition?: string }).condition = "claim is complete";
    expect(find(run(added).checks, "structure.conditional_branches").subjects).toContain("intake → crm_open");
    // A step with two ways out may carry conditions on both.
    expect(find(run(added).checks, "structure.conditional_branches").subjects).not.toContain("decision_notice → payment");
  });

  it("unique_control_ids: the same id on two steps", () => {
    const charter = base();
    nodeOf(charter, "payment").controls.push({ ...nodeOf(charter, "acknowledge").controls[0] });
    expect(find(run(charter).checks, "structure.unique_control_ids")).toMatchObject({ status: "fail", subjects: [CONTROL_IDS.ack15d] });
  });
});

describe("control checks fire on a mutated charter", () => {
  it("sla_cites_registry: a deadline control with no reference, or with one the registry lacks", () => {
    const none = base();
    delete nodeOf(none, "acknowledge").controls[0].regulatoryRef;
    expect(find(run(none).checks, "controls.sla_cites_registry")).toMatchObject({ status: "fail", subjects: [CONTROL_IDS.ack15d] });

    const invented = base();
    nodeOf(invented, "acknowledge").controls[0].regulatoryRef = "Made-Up Statute §9";
    const report = run(invented);
    expect(find(report.checks, "controls.sla_cites_registry").status).toBe("fail");
    expect(find(report.checks, "controls.references_in_registry").status).toBe("fail");
  });

  it("references_in_registry: names the control and never echoes the reference", () => {
    const charter = base();
    nodeOf(charter, "verify").controls.push({ id: "CTRL-LOCAL", kind: "evidence", description: "A local rule that cites a statute nobody checked.", regulatoryRef: "Made-Up Statute §9" });
    const report = run(charter);
    expect(find(report.checks, "controls.references_in_registry")).toMatchObject({ status: "fail", subjects: ["CTRL-LOCAL"] });
    expect(JSON.stringify(report)).not.toContain("Made-Up Statute");
    expect(report.stamp).toBe("draft");
    // Every registry entry is accepted.
    for (const ref of Object.values(MDL_902)) {
      const ok = base();
      nodeOf(ok, "verify").controls.push({ id: "CTRL-OK", kind: "evidence", description: "A control citing a registry entry.", regulatoryRef: ref });
      expect(statusOf(ok, "controls.references_in_registry")).toBe("pass");
    }
  });

  it("threshold_controls: a governed threshold whose control was removed", () => {
    const governed = applyCharterChange(base(), { kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 500_000, to: 250_000 }, { at: AT, proposalId: "AMD-WIF.LIMIT-001" });
    const ok = find(run(governed, { amendments: [amendment("AMD-WIF.LIMIT-001")], events: [bumpEvent("AMD-WIF.LIMIT-001", "1.1.0")] }).checks, "controls.threshold_controls");
    expect(ok).toMatchObject({ status: "pass", detail: "1 governed threshold, each with its control." });

    const stripped = structuredClone(governed);
    const grade = nodeOf(stripped, "grade");
    grade.controls = grade.controls.filter((c) => !c.id.startsWith("CTRL-THRESHOLD-"));
    expect(find(run(stripped).checks, "controls.threshold_controls")).toMatchObject({
      status: "fail",
      subjects: ["routing.autoApproveLimitCents (expects CTRL-THRESHOLD-AUTO-APPROVE-LIMIT)"],
    });
  });

  it("declared_only: a control added by an amendment joins the list", () => {
    const { v2 } = amended();
    const subjects = find(run(v2, { amendments: [amendment("AMD-X-001")], events: [bumpEvent("AMD-X-001", "1.1.0")] }).checks, "controls.declared_only").subjects;
    expect(subjects).toHaveLength(7);
    expect(subjects).toContain("CTRL-X");
  });

  it("undeclared_gate_rules: removing the routing control leaves more gate rules undeclared", () => {
    const charter = base();
    nodeOf(charter, "grade").controls = [];
    const subjects = find(run(charter).checks, "controls.undeclared_gate_rules").subjects;
    expect(subjects.length).toBeGreaterThan(4);
    expect(subjects).toContain("Fraud score exceeds the straight-through maximum");
  });
});

describe("the gate-rule registry is pinned to straightThroughBlockers", () => {
  const source = readFileSync(join(process.cwd(), "src/core/hitl.ts"), "utf8");
  const start = source.indexOf("export function straightThroughBlockers(");
  const body = source.slice(start, source.indexOf("\nexport function routeClaim(", start));

  it("has one entry per blocker, in source order", () => {
    expect(start).toBeGreaterThan(-1);
    const pushes = body.match(/blockers\.push\(/g)?.length ?? 0;
    const earlyReturns = body.match(/return \[\.\.\.blockers, "/g)?.length ?? 0;
    expect(pushes + earlyReturns).toBe(GATE_RULES.length);
    const positions = GATE_RULES.map((r) => body.indexOf(r.marker));
    expect(positions.every((p) => p > -1)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(new Set(GATE_RULES.map((r) => r.id)).size).toBe(GATE_RULES.length);
  });

  it("marks exactly the four payee checks as undeclared, and every declaring control exists on the shipped charter", () => {
    expect(GATE_RULES.filter((r) => r.declaredBy.length === 0).map((r) => r.id)).toEqual(["gate.payee_third_party", "gate.payee_named_insured", "gate.payee_no_holder_email", "gate.payee_email_mismatch"]);
    const ids = new Set(DEFAULT_PROCESS_CHARTER.nodes.flatMap((n) => n.controls.map((c) => c.id)));
    for (const rule of GATE_RULES) for (const id of rule.declaredBy) expect(ids.has(id)).toBe(true);
  });
});

describe("provenance checks fire on a mutated charter", () => {
  it("placeholder_text: placeholders, stubs and empty text; the shipped <claim> token is not one", () => {
    for (const text of ["TBD", "TODO: write this control", "Lorem ipsum dolor sit amet", "To be determined by legal", "???", "short"]) {
      const charter = base();
      nodeOf(charter, "payment").controls[1].description = text;
      const check = find(run(charter).checks, "provenance.placeholder_text");
      expect(check.status, text).toBe("fail");
      expect(check.subjects.join(" "), text).toContain(`control ${CONTROL_IDS.payoutIdempotent}`);
    }
    const blank = base();
    nodeOf(blank, "verify").label = "  ";
    expect(find(run(blank).checks, "provenance.placeholder_text").subjects).toEqual(["step verify label: empty"]);
    const edge = base();
    (edge.edges.find((e) => e.from === "grade") as { condition?: string }).condition = "TBD";
    expect(find(run(edge).checks, "provenance.placeholder_text").subjects).toEqual(["flow grade → human_review: placeholder text"]);
    expect(nodeOf(base(), "payment").controls[1].description).toContain("<claim>");
  });

  it("amendment_resolver: passes for an accepted amendment with a resolver", () => {
    const { v2, snapshots } = amended();
    const check = find(assessCharter(v2, { snapshots, amendments: [amendment("AMD-X-001")], events: [bumpEvent("AMD-X-001", "1.1.0")], isActive: true }).checks, "provenance.amendment_resolver");
    expect(check).toMatchObject({ status: "pass", subjects: [] });
  });

  it("amendment_resolver: fails when the resolver is blank, the amendment is missing, rejected, or not named at all", () => {
    const { v2, snapshots } = amended();
    const ctx = (amendments: CharterAmendment[]): FinenessContext => ({ snapshots, amendments, events: [bumpEvent("AMD-X-001", "1.1.0")], isActive: true });
    const subjects = (amendments: CharterAmendment[]) => find(assessCharter(v2, ctx(amendments)).checks, "provenance.amendment_resolver");
    expect(subjects([amendment("AMD-X-001", { resolvedBy: "   " })])).toMatchObject({ status: "fail", subjects: ["v1.1.0: AMD-X-001 has no accepted resolution with a resolver"] });
    expect(subjects([amendment("AMD-X-001", { status: "rejected" })]).status).toBe("fail");
    expect(subjects([amendment("AMD-X-001", { status: "proposed", resolvedBy: undefined })]).status).toBe("fail");
    expect(subjects([])).toMatchObject({ status: "fail", subjects: ["v1.1.0: AMD-X-001 is not on file"] });

    const unnamed = amended(null);
    const check = find(assessCharter(unnamed.v2, { snapshots: unnamed.snapshots, amendments: [], events: [], isActive: true }).checks, "provenance.amendment_resolver");
    expect(check).toMatchObject({ status: "fail", subjects: ["v1.1.0: names no amendment"] });
  });

  it("amendment_resolver: a hypothetical (unpublished) version warns instead of failing", () => {
    const { v1, v2 } = amended();
    const hypothetical: FinenessContext = { snapshots: new Map([[v1.version, v1]]), amendments: [amendment("AMD-X-001", { status: "proposed", resolvedBy: undefined, resolvedAt: undefined })], events: [], isActive: false };
    const report = assessCharter(v2, hypothetical);
    expect(find(report.checks, "provenance.amendment_resolver")).toMatchObject({ status: "warn", subjects: ["v1.1.0: AMD-X-001 is not accepted yet"] });
    expect(find(report.checks, "integrity.bumps_on_ledger")).toMatchObject({ status: "pass", detail: "No published amendment version to look for on the ledger (1 unpublished version not checked)." });
    expect(find(report.checks, "integrity.active_matches_snapshot").detail).toContain("Not the active document");
    expect(report.failed).toBe(0);
    expect(report.stamp).toBe("final");
  });

  it("amendment_resolver: a what-if that is not filed yet warns; the same unnamed version fails once it is published", () => {
    const { v1, v2, snapshots } = amended(null);
    // In memory only: no snapshot of v1.1.0 and not the active document.
    const whatIf = assessCharter(v2, { snapshots: new Map([[v1.version, v1]]), amendments: [], events: [], isActive: false });
    expect(find(whatIf.checks, "provenance.amendment_resolver")).toMatchObject({
      status: "warn",
      subjects: ["v1.1.0: not filed as an amendment yet"],
      detail: "1 unpublished version waits for a person to accept an amendment; until then the change has no verifier.",
    });
    expect(whatIf).toMatchObject({ failed: 0, stamp: "final" });
    // Published without naming an amendment: the version exists and nothing says who approved it.
    expect(find(assessCharter(v2, { snapshots, amendments: [], events: [], isActive: false }).checks, "provenance.amendment_resolver").status).toBe("fail");
    expect(find(assessCharter(v2, { snapshots: new Map([[v1.version, v1]]), amendments: [], events: [], isActive: true }).checks, "provenance.amendment_resolver").status).toBe("fail");
  });
});

describe("integrity checks fire on a mutated charter", () => {
  it("active_matches_snapshot: any edit of the active document, or a missing snapshot, fails", () => {
    const charter = base();
    const snapshots = new Map([[charter.version, structuredClone(charter)]]);
    const edited = structuredClone(charter);
    nodeOf(edited, "payment").controls[0].description += " Unless the adjuster says otherwise.";
    const report = assessCharter(edited, { snapshots, amendments: [], events: [], isActive: true });
    expect(find(report.checks, "integrity.active_matches_snapshot")).toMatchObject({ status: "fail", subjects: ["v1.0.0: active document differs from its snapshot"] });
    expect(report.stamp).toBe("draft");

    // An extension property (governed thresholds) counts as an edit too.
    const loosened = { ...structuredClone(charter), thresholds: { "routing.autoApproveLimitCents": 9_000_000 } } as ProcessCharter;
    expect(find(assessCharter(loosened, { snapshots, amendments: [], events: [], isActive: true }).checks, "integrity.active_matches_snapshot").status).toBe("fail");

    expect(find(assessCharter(charter, { snapshots: new Map(), amendments: [], events: [], isActive: true }).checks, "integrity.active_matches_snapshot")).toMatchObject({
      status: "fail",
      subjects: ["v1.0.0: no snapshot"],
    });
    // Key order is not content.
    const reordered = Object.fromEntries(Object.entries(structuredClone(charter)).reverse()) as unknown as ProcessCharter;
    expect(find(assessCharter(reordered, { snapshots, amendments: [], events: [], isActive: true }).checks, "integrity.active_matches_snapshot").status).toBe("pass");
    // The same edited document, when it is not the active one, is not judged by this check.
    expect(find(assessCharter(edited, { snapshots, amendments: [], events: [], isActive: false }).checks, "integrity.active_matches_snapshot").status).toBe("pass");
  });

  it("changelog_continuous: duplicates, gaps, a non-version and a head that is not the charter's version", () => {
    const problems = (mutate: (c: ProcessCharter) => void) => {
      const { v2, snapshots } = amended();
      mutate(v2);
      return find(assessCharter(v2, { snapshots, amendments: [amendment("AMD-X-001")], events: [bumpEvent("AMD-X-001", "1.1.0")], isActive: false }).checks, "integrity.changelog_continuous");
    };
    expect(problems(() => undefined).status).toBe("pass");
    expect(problems((c) => (c.changelog[1].version = "1.0.0"))).toMatchObject({ status: "fail" });
    expect(problems((c) => (c.changelog[1].version = "1.0.0")).subjects).toContain("v1.0.0: listed more than once");
    expect(problems((c) => (c.changelog[1].version = "1.2.0")).subjects).toContain("v1.0.0 → v1.2.0: not the next minor version");
    expect(problems((c) => (c.changelog[1].version = "next")).subjects).toContain("vnext: not a major.minor.patch version");
    expect(problems((c) => (c.version = "1.4.0")).subjects).toEqual(["charter is v1.4.0 but the changelog ends at v1.1.0"]);
    expect(problems((c) => (c.changelog = [])).subjects).toEqual(["empty changelog"]);
  });

  it("bumps_on_ledger: a published amendment version needs its charter.version.bumped event", () => {
    const { v2, snapshots } = amended();
    const ctx = (events: AuditEvent[]): FinenessContext => ({ snapshots, amendments: [amendment("AMD-X-001")], events, isActive: true });
    expect(find(assessCharter(v2, ctx([])).checks, "integrity.bumps_on_ledger")).toMatchObject({ status: "fail", subjects: ["v1.1.0: AMD-X-001"] });
    // An event for another amendment or another version does not count.
    expect(find(assessCharter(v2, ctx([bumpEvent("AMD-Y-001", "1.1.0"), bumpEvent("AMD-X-001", "1.2.0")])).checks, "integrity.bumps_on_ledger").status).toBe("fail");
    expect(find(assessCharter(v2, ctx([bumpEvent("AMD-X-001", "1.1.0")])).checks, "integrity.bumps_on_ledger")).toMatchObject({
      status: "pass",
      detail: "1 amendment version found on the ledger.",
    });
  });
});

describe("hostile and malformed documents", () => {
  it("does not throw on a document with nothing in it, and stamps it draft", () => {
    const report = assessCharter({} as ProcessCharter, { snapshots: new Map(), amendments: [], events: [], isActive: true });
    expect(report.stamp).toBe("draft");
    expect(report.checks).toHaveLength(FINENESS_CHECK_IDS.length);
    expect(find(report.checks, "structure.steps_and_flows").subjects).toContain("no steps declared");
  });

  it("caps the subjects of one check", () => {
    const charter = base();
    for (let i = 0; i < 200; i++) charter.edges.push({ from: "grade", to: `nowhere_${i}` as StepId });
    const check = find(run(charter).checks, "structure.steps_and_flows");
    expect(check.subjects).toHaveLength(50);
    expect(check.detail).toBe("200 problems in the step and flow declarations.");
  });
});

describe("against a real store", () => {
  it("the shipped charter is final; an at-rest edit of the active document fails integrity and stamps the dossier draft", async () => {
    const { meridian, deps } = makeInsightDeps();
    const clean = await loadDossierInputs(meridian);
    expect(clean.isActive).toBe(true);
    expect(clean.context.fineness).toMatchObject({ failed: 0, warned: 3, stamp: "final" });

    // Edit the active document where it rests, leaving its version snapshot alone.
    const charters = deps.db.collection<{ id: string; charter: ProcessCharter }>("charters");
    const active = await charters.get("active");
    if (!active) throw new Error("no active charter document");
    nodeOf(active.charter, "human_review").controls[0].description = "Payouts above the straight-through limit may be approved automatically.";
    await charters.upsert(active);

    const edited = await loadDossierInputs(meridian);
    const check = find(edited.context.fineness.checks, "integrity.active_matches_snapshot");
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("changed at rest");
    expect(edited.context.fineness.stamp).toBe("draft");
    // The snapshot is still the published text, and assessing it as a past version passes.
    const snapshot = await loadDossierInputs(meridian, "1.0.0");
    expect(snapshot.isActive).toBe(true);
    expect(find(assessCharter(edited.snapshots.get("1.0.0") as ProcessCharter, { snapshots: edited.snapshots, amendments: [], events: [], isActive: false }).checks, "integrity.active_matches_snapshot").status).toBe("pass");
  });

  it("an amendment accepted through the service leaves a charter that passes provenance and ledger checks", async () => {
    const { meridian, deps } = makeInsightDeps();
    await meridian.getCharter();
    await deps.db.collection<CharterAmendment>("amendments").upsert(
      amendment("AMD-DOC-001", {
        status: "proposed",
        resolvedBy: undefined,
        resolvedAt: undefined,
        targetNode: "verify",
        change: { kind: "add_control", node: "verify", control: { id: "CTRL-PHOTOS", kind: "evidence", description: "Photographs of the damage are on file before verification completes." } },
      }),
    );
    await meridian.resolveAmendment("AMD-DOC-001", "accepted", "governance.lead");
    const inputs = await loadDossierInputs(meridian);
    expect(inputs.charter.version).toBe("1.1.0");
    expect(inputs.versions).toEqual(["1.0.0", "1.1.0"]);
    const { checks, stamp } = inputs.context.fineness;
    expect(find(checks, "provenance.amendment_resolver").status).toBe("pass");
    expect(find(checks, "integrity.bumps_on_ledger")).toMatchObject({ status: "pass", detail: "1 amendment version found on the ledger." });
    expect(find(checks, "integrity.active_matches_snapshot").status).toBe("pass");
    expect(find(checks, "controls.declared_only").subjects).toContain("CTRL-PHOTOS");
    expect(stamp).toBe("final");
  });
});
