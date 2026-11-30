/**
 * Charter Redline (WP5): the pure structural diff with replayed attribution (`diffCharters`), the word-level text
 * diff, and the version list read from a real store (`listCharterVersions`).
 *
 * The diff fixtures are built with the same pure function acceptance uses (`applyCharterChange`), so "what an
 * accepted amendment produces" is never restated here. Removals and reorders cannot come from an amendment (only
 * two change kinds exist), so those are hand-built fixtures and must surface as unattributed.
 */
import { describe, expect, it } from "vitest";
import { makeInsightDeps } from "../helpers";
import { DEFAULT_PROCESS_CHARTER, applyCharterChange, type CharterChange } from "@/agents/assayer/charter";
import type { CharterAmendment, CharterDelta, ProcessCharter } from "@/core/types";
import { MAX_DIFF_CELLS, amendmentBehindVersion, controlText, deltaLabel, describeDelta, diffCharters, diffWords } from "@/insights/redline";
import { compareVersions, listCharterVersions, parseSemver, selectVersionPair } from "@/insights/versions";

const AT = "2026-11-02T12:00:00.000Z";
const LATER = "2026-11-09T12:00:00.000Z";

const base = (): ProcessCharter => structuredClone(DEFAULT_PROCESS_CHARTER);

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

function amendment(id: string, change: Record<string, unknown>, overrides: Partial<CharterAmendment> = {}): CharterAmendment {
  return { id, createdAt: AT, source: "human_correction", title: "t", description: "d", change, evidenceClaimIds: [], status: "accepted", resolvedAt: AT, resolvedBy: "governance.lead", ...overrides };
}

const LIMIT_CHANGE = { kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 500_000, to: 250_000 } as const satisfies CharterChange;
const LIMIT_AGAIN = { kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 250_000, to: 100_000 } as const satisfies CharterChange;
const PHOTOS_CHANGE = {
  kind: "add_control",
  node: "verify",
  control: { id: "CTRL-PHOTOS", kind: "evidence", description: "Photographs of the damage are on file before verification completes." },
} as const satisfies CharterChange;

const LIMIT_ID = "AMD-WIF.LIMIT-001";
const PHOTOS_ID = "AMD-PHOTOS_MISSING-001";
const LIMIT_CONTROL = "CTRL-THRESHOLD-AUTO-APPROVE-LIMIT";

const accept = (charter: ProcessCharter, change: CharterChange, proposalId: string | undefined, at = AT) => applyCharterChange(charter, change, { at, ...(proposalId ? { proposalId } : {}) });

const kinds = (deltas: CharterDelta[]) => deltas.map((d) => `${d.kind}:${d.controlId ?? d.thresholdKey ?? d.node ?? ""}`);

/* ───────────────────────────── diffCharters ───────────────────────────── */

describe("diffCharters: identity", () => {
  it("is empty for a charter against itself, against a clone, and under key reordering", () => {
    const a = base();
    expect(diffCharters(a, a, [])).toEqual({ from: "1.0.0", to: "1.0.0", deltas: [], unattributed: [] });
    expect(diffCharters(a, structuredClone(a), [])).toEqual({ from: "1.0.0", to: "1.0.0", deltas: [], unattributed: [] });

    // The same document with every object's keys written in reverse order.
    const reverseKeys = (v: unknown): unknown =>
      Array.isArray(v)
        ? v.map(reverseKeys)
        : v && typeof v === "object"
          ? Object.fromEntries(
              Object.entries(v)
                .reverse()
                .map(([k, x]) => [k, reverseKeys(x)]),
            )
          : v;
    const reordered = reverseKeys(a) as ProcessCharter;
    expect(Object.keys(reordered)[0]).toBe("changelog");
    expect(diffCharters(a, reordered, [])).toEqual({ from: "1.0.0", to: "1.0.0", deltas: [], unattributed: [] });
  });

  it("ignores version, updatedAt and the changelog themselves", () => {
    const a = base();
    const b = { ...base(), version: "1.1.0", updatedAt: LATER, changelog: [...a.changelog, { version: "1.1.0", at: LATER, change: "Nothing structural changed" }] };
    expect(diffCharters(a, b, [])).toEqual({ from: "1.0.0", to: "1.1.0", deltas: [], unattributed: [] });
  });
});

describe("diffCharters: accepted amendments", () => {
  it("adjust_threshold yields the threshold row and its CTRL-THRESHOLD-* control row, both attributed to the amendment and its resolver", () => {
    const a = base();
    const b = accept(a, LIMIT_CHANGE, LIMIT_ID);
    const redline = diffCharters(a, b, [amendment(LIMIT_ID, LIMIT_CHANGE, { source: "impact_study", resolvedBy: "cohort-owner" })]);

    expect(redline.from).toBe("1.0.0");
    expect(redline.to).toBe("1.1.0");
    expect(redline.unattributed).toEqual([]);
    expect(redline.deltas).toEqual([
      { kind: "threshold_changed", node: "grade", thresholdKey: "routing.autoApproveLimitCents", after: "$2,500.00", attributedTo: { version: "1.1.0", proposalId: LIMIT_ID, resolvedBy: "cohort-owner" } },
      {
        kind: "control_added",
        node: "grade",
        controlId: LIMIT_CONTROL,
        after: "Governed threshold: payouts above $2,500.00 route to human review (previously $5,000.00). [four_eyes]",
        attributedTo: { version: "1.1.0", proposalId: LIMIT_ID, resolvedBy: "cohort-owner" },
      },
    ]);
    // "Not governed before" is the absence of `before`, never a made-up number.
    expect(redline.deltas[0]).not.toHaveProperty("before");
  });

  it("add_control yields exactly one attributed row", () => {
    const a = base();
    const b = accept(a, PHOTOS_CHANGE, PHOTOS_ID);
    const redline = diffCharters(a, b, [amendment(PHOTOS_ID, PHOTOS_CHANGE)]);
    expect(redline.unattributed).toEqual([]);
    expect(redline.deltas).toEqual([
      {
        kind: "control_added",
        node: "verify",
        controlId: "CTRL-PHOTOS",
        after: "Photographs of the damage are on file before verification completes. [evidence]",
        attributedTo: { version: "1.1.0", proposalId: PHOTOS_ID, resolvedBy: "governance.lead" },
      },
    ]);
  });

  it("attributes each change across several versions to the amendment and resolver that made it", () => {
    const v0 = base();
    const v1 = accept(v0, PHOTOS_CHANGE, PHOTOS_ID, AT);
    const v2 = accept(v1, LIMIT_CHANGE, LIMIT_ID, LATER);
    const amendments = [amendment(PHOTOS_ID, PHOTOS_CHANGE, { resolvedBy: "alice" }), amendment(LIMIT_ID, LIMIT_CHANGE, { resolvedBy: "bob" })];

    const whole = diffCharters(v0, v2, amendments);
    expect(whole.unattributed).toEqual([]);
    expect(whole.deltas.map((d) => [d.kind, d.controlId ?? d.thresholdKey, d.attributedTo])).toEqual([
      ["control_added", "CTRL-PHOTOS", { version: "1.1.0", proposalId: PHOTOS_ID, resolvedBy: "alice" }],
      ["threshold_changed", "routing.autoApproveLimitCents", { version: "1.2.0", proposalId: LIMIT_ID, resolvedBy: "bob" }],
      ["control_added", LIMIT_CONTROL, { version: "1.2.0", proposalId: LIMIT_ID, resolvedBy: "bob" }],
    ]);

    // The second step alone: the range (1.1.0, 1.2.0] does not include the first amendment.
    const step = diffCharters(v1, v2, amendments);
    expect(kinds(step.deltas)).toEqual([`threshold_changed:routing.autoApproveLimitCents`, `control_added:${LIMIT_CONTROL}`]);
    expect(step.deltas.every((d) => d.attributedTo?.proposalId === LIMIT_ID)).toBe(true);
    expect(step.unattributed).toEqual([]);
  });

  it("shows a re-added control id as changed (acceptance upserts by id), attributed to the later amendment", () => {
    const v0 = base();
    const v1 = accept(v0, LIMIT_CHANGE, LIMIT_ID, AT);
    const v2 = accept(v1, LIMIT_AGAIN, "AMD-WIF.LIMIT-002", LATER);
    const amendments = [amendment(LIMIT_ID, LIMIT_CHANGE, { resolvedBy: "alice" }), amendment("AMD-WIF.LIMIT-002", LIMIT_AGAIN, { resolvedBy: "bob" })];

    const step = diffCharters(v1, v2, amendments);
    expect(step.unattributed).toEqual([]);
    expect(step.deltas).toEqual([
      { kind: "threshold_changed", node: "grade", thresholdKey: "routing.autoApproveLimitCents", before: "$2,500.00", after: "$1,000.00", attributedTo: { version: "1.2.0", proposalId: "AMD-WIF.LIMIT-002", resolvedBy: "bob" } },
      {
        kind: "control_changed",
        node: "grade",
        controlId: LIMIT_CONTROL,
        before: "Governed threshold: payouts above $2,500.00 route to human review (previously $5,000.00). [four_eyes]",
        after: "Governed threshold: payouts above $1,000.00 route to human review (previously $2,500.00). [four_eyes]",
        attributedTo: { version: "1.2.0", proposalId: "AMD-WIF.LIMIT-002", resolvedBy: "bob" },
      },
    ]);
    // The changelog entry for this version does not say "changed"; the redline reports what happened to the document.
    expect(v2.changelog.at(-1)?.change).toMatch(/^Adjusted /);

    // Across both versions the final state is credited to the last amendment that touched it.
    const whole = diffCharters(v0, v2, amendments);
    expect(whole.unattributed).toEqual([]);
    expect(whole.deltas.map((d) => [d.kind, d.after, d.attributedTo?.proposalId])).toEqual([
      ["threshold_changed", "$1,000.00", "AMD-WIF.LIMIT-002"],
      ["control_added", "Governed threshold: payouts above $1,000.00 route to human review (previously $2,500.00). [four_eyes]", "AMD-WIF.LIMIT-002"],
    ]);
  });

  it("omits resolvedBy when the amendment records none, and never invents one", () => {
    const a = base();
    const b = accept(a, PHOTOS_CHANGE, PHOTOS_ID);
    const stripped = amendment(PHOTOS_ID, PHOTOS_CHANGE);
    delete stripped.resolvedBy;
    expect(diffCharters(a, b, [stripped]).deltas[0].attributedTo).toEqual({ version: "1.1.0", proposalId: PHOTOS_ID });
    expect(diffCharters(a, b, [amendment(PHOTOS_ID, PHOTOS_CHANGE, { resolvedBy: "   " })]).deltas[0].attributedTo).toEqual({ version: "1.1.0", proposalId: PHOTOS_ID });
  });
});

describe("diffCharters: what no accepted amendment explains", () => {
  it("a hand-edited snapshot yields an unattributed delta and leaves the genuine change attributed", () => {
    const a = base();
    const b = accept(a, LIMIT_CHANGE, LIMIT_ID);
    const edited = structuredClone(b);
    const ack = edited.nodes.find((n) => n.id === "acknowledge")?.controls.find((c) => c.id === "CTRL-ACK-15D");
    if (!ack) throw new Error("fixture: CTRL-ACK-15D missing");
    ack.description = ack.description.replace("15 days", "30 days");

    const redline = diffCharters(a, edited, [amendment(LIMIT_ID, LIMIT_CHANGE)]);
    expect(kinds(redline.deltas)).toEqual([`threshold_changed:routing.autoApproveLimitCents`, `control_added:${LIMIT_CONTROL}`]);
    expect(redline.unattributed).toHaveLength(1);
    expect(redline.unattributed[0]).toMatchObject({ kind: "control_changed", node: "acknowledge", controlId: "CTRL-ACK-15D" });
    expect(redline.unattributed[0].before).toContain("within 15 days");
    expect(redline.unattributed[0].after).toContain("within 30 days");
    expect(redline.unattributed[0]).not.toHaveProperty("attributedTo");
  });

  it("an edit to the very control an amendment added is unattributed: the amendment explains its own text only", () => {
    const a = base();
    const b = structuredClone(accept(a, PHOTOS_CHANGE, PHOTOS_ID));
    const photos = b.nodes.find((n) => n.id === "verify")?.controls.find((c) => c.id === "CTRL-PHOTOS");
    if (!photos) throw new Error("fixture: CTRL-PHOTOS missing");
    photos.description = "Photographs are optional.";

    const redline = diffCharters(a, b, [amendment(PHOTOS_ID, PHOTOS_CHANGE)]);
    expect(redline.deltas).toEqual([]);
    expect(redline.unattributed).toEqual([{ kind: "control_added", node: "verify", controlId: "CTRL-PHOTOS", after: "Photographs are optional. [evidence]" }]);
  });

  it("a hand-edited governed threshold is unattributed even though an amendment moved the same key", () => {
    const a = base();
    const b = structuredClone(accept(a, LIMIT_CHANGE, LIMIT_ID)) as ProcessCharter & { thresholds: Record<string, number> };
    b.thresholds["routing.autoApproveLimitCents"] = 900_000;
    const redline = diffCharters(a, b, [amendment(LIMIT_ID, LIMIT_CHANGE)]);
    expect(kinds(redline.deltas)).toEqual([`control_added:${LIMIT_CONTROL}`]);
    expect(redline.unattributed).toEqual([{ kind: "threshold_changed", node: "grade", thresholdKey: "routing.autoApproveLimitCents", after: "$9,000.00" }]);
  });

  it("an accepted change that the snapshot does not hold is listed against the replay", () => {
    const a = base();
    // The changelog names the amendment, but the control it adds is not in the snapshot.
    const b: ProcessCharter = { ...base(), version: "1.1.0", updatedAt: AT, changelog: [...a.changelog, { version: "1.1.0", at: AT, change: "Added control CTRL-PHOTOS to verify", proposalId: PHOTOS_ID }] };
    const redline = diffCharters(a, b, [amendment(PHOTOS_ID, PHOTOS_CHANGE)]);
    expect(redline.deltas).toEqual([]);
    expect(redline.unattributed).toEqual([{ kind: "control_removed", node: "verify", controlId: "CTRL-PHOTOS", before: "Photographs of the damage are on file before verification completes. [evidence]" }]);
  });

  it.each([
    ["is still proposed", { status: "proposed" as const }],
    ["was rejected", { status: "rejected" as const }],
  ])("a change whose amendment %s is unattributed", (_label, overrides) => {
    const a = base();
    const b = accept(a, PHOTOS_CHANGE, PHOTOS_ID);
    const redline = diffCharters(a, b, [amendment(PHOTOS_ID, PHOTOS_CHANGE, overrides)]);
    expect(redline.deltas).toEqual([]);
    expect(kinds(redline.unattributed)).toEqual(["control_added:CTRL-PHOTOS"]);
  });

  it("a change with no amendment on file, or a changelog entry that names none, is unattributed", () => {
    const a = base();
    expect(diffCharters(a, accept(a, PHOTOS_CHANGE, PHOTOS_ID), []).unattributed).toHaveLength(1);
    const unnamed = accept(a, PHOTOS_CHANGE, undefined);
    const redline = diffCharters(a, unnamed, [amendment(PHOTOS_ID, PHOTOS_CHANGE)]);
    expect(redline.deltas).toEqual([]);
    expect(kinds(redline.unattributed)).toEqual(["control_added:CTRL-PHOTOS"]);
  });

  it("an amendment whose stored change cannot be applied explains nothing", () => {
    const a = base();
    const b = accept(a, PHOTOS_CHANGE, PHOTOS_ID);
    for (const change of [{ kind: "delete_everything" }, { kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 1, to: -5 }, {}, { kind: "add_control", node: "nowhere", control: PHOTOS_CHANGE.control }]) {
      const redline = diffCharters(a, b, [amendment(PHOTOS_ID, change)]);
      expect(redline.deltas).toEqual([]);
      expect(kinds(redline.unattributed)).toEqual(["control_added:CTRL-PHOTOS"]);
    }
  });

  it("an amendment that says something else than the snapshot holds explains nothing of it", () => {
    const a = base();
    const b = accept(a, PHOTOS_CHANGE, PHOTOS_ID);
    // The amendment on file under that id would have moved the limit; the snapshot gained a control instead.
    const redline = diffCharters(a, b, [amendment(PHOTOS_ID, LIMIT_CHANGE)]);
    expect(redline.deltas).toEqual([]);
    expect(kinds(redline.unattributed)).toEqual(["control_added:CTRL-PHOTOS", "threshold_changed:routing.autoApproveLimitCents", `control_removed:${LIMIT_CONTROL}`]);
  });

  it("read backwards (newer first) nothing is attributed: there is no changelog range to replay", () => {
    const a = base();
    const b = accept(a, LIMIT_CHANGE, LIMIT_ID);
    const redline = diffCharters(b, a, [amendment(LIMIT_ID, LIMIT_CHANGE)]);
    expect(redline).toMatchObject({ from: "1.1.0", to: "1.0.0", deltas: [] });
    expect(kinds(redline.unattributed)).toEqual([`threshold_changed:routing.autoApproveLimitCents`, `control_removed:${LIMIT_CONTROL}`]);
    expect(redline.unattributed[0]).toEqual({ kind: "threshold_changed", node: "grade", thresholdKey: "routing.autoApproveLimitCents", before: "$2,500.00" });
  });
});

describe("diffCharters: removal and reorder fixtures (no amendment kind can produce them)", () => {
  it("reports a removed control, a removed flow and a removed step, all unattributed", () => {
    const a = base();
    const b = base();
    b.nodes = b.nodes.filter((n) => n.id !== "crm_settle");
    b.edges = b.edges.filter((e) => e.from !== "crm_settle" && e.to !== "crm_settle");
    const verify = b.nodes.find((n) => n.id === "verify");
    if (!verify) throw new Error("fixture: verify missing");
    verify.controls = verify.controls.filter((c) => c.id !== "CTRL-PAYOUT-MATH");

    const redline = diffCharters(a, b, []);
    expect(redline.deltas).toEqual([]);
    expect(kinds(redline.unattributed)).toEqual([
      "control_removed:CTRL-PAYOUT-MATH",
      "node_changed:crm_settle",
      "control_removed:CTRL-SOR-SETTLED",
      "edge_removed:decision_notice",
      "edge_removed:payment",
      "edge_removed:crm_settle",
    ]);
    const step = redline.unattributed.find((d) => d.kind === "node_changed");
    expect(step).toEqual({ kind: "node_changed", node: "crm_settle", before: "step removed: Settle system of record (crm-agent, Systems of Record)" });
    expect(deltaLabel(step as CharterDelta)).toBe("Step removed");
    expect(redline.unattributed.find((d) => d.kind === "edge_removed" && d.node === "decision_notice")?.before).toBe("decision_notice → crm_settle [decision = denied]");
  });

  it("reports a reorder of steps as one row and ignores the order of controls inside a step", () => {
    const a = base();
    const swapped = base();
    [swapped.nodes[1], swapped.nodes[2]] = [swapped.nodes[2], swapped.nodes[1]];
    const redline = diffCharters(a, swapped, []);
    expect(redline.deltas).toEqual([]);
    expect(redline.unattributed).toHaveLength(1);
    expect(redline.unattributed[0].kind).toBe("node_changed");
    expect(redline.unattributed[0].node).toBeUndefined();
    expect(redline.unattributed[0].before).toMatch(/^step order: intake > crm_open > acknowledge > verify/);
    expect(redline.unattributed[0].after).toMatch(/^step order: intake > acknowledge > crm_open > verify/);
    expect(deltaLabel(redline.unattributed[0])).toBe("Charter changed");

    const controlsReversed = base();
    for (const n of controlsReversed.nodes) n.controls.reverse();
    expect(diffCharters(a, controlsReversed, [])).toMatchObject({ deltas: [], unattributed: [] });
  });

  it("reports added steps and flows, a changed guard as removed plus added, a moved control, and changed step fields", () => {
    const a = base();
    const b = base();
    const grade = b.nodes.find((n) => n.id === "grade");
    const review = b.nodes.find((n) => n.id === "human_review");
    const routed = b.edges.find((e) => e.from === "grade" && e.to === "human_review");
    if (!grade || !review || !routed) throw new Error("fixture: nodes missing");
    grade.expectedDurationMins = 30;
    grade.label = "Grade and route";
    routed.condition = "always";
    review.controls.push(...grade.controls.splice(0, 1));
    b.edges.push({ from: "intake", to: "verify" });
    b.name = "Renamed charter";

    const redline = diffCharters(a, b, []);
    expect(redline.deltas).toEqual([]);
    expect(redline.unattributed).toEqual([
      { kind: "node_changed", before: "charter name: Claims Adjudication — Process Charter", after: "charter name: Renamed charter" },
      { kind: "node_changed", node: "grade", before: "expectedDurationMins: 2", after: "expectedDurationMins: 30" },
      { kind: "node_changed", node: "grade", before: "label: Grade & route", after: "label: Grade and route" },
      expect.objectContaining({ kind: "control_changed", node: "human_review", controlId: "CTRL-RISK-ROUTING", before: expect.stringMatching(/\(on step grade\)$/), after: expect.stringMatching(/\(on step human_review\)$/) }),
      { kind: "edge_added", node: "intake", after: "intake → verify" },
      { kind: "edge_removed", node: "grade", before: "grade → human_review [routing = straight_through (auto-decide) | human_review (wait)]" },
      { kind: "edge_added", node: "grade", after: "grade → human_review [always]" },
    ]);
  });
});

describe("diffCharters: purity and hostile documents", () => {
  it("does not modify its inputs and returns the same result twice", () => {
    const a = deepFreeze(base());
    const b = deepFreeze(accept(base(), LIMIT_CHANGE, LIMIT_ID));
    const amendments = deepFreeze([amendment(LIMIT_ID, LIMIT_CHANGE)]);
    const first = diffCharters(a, b, amendments);
    expect(diffCharters(a, b, amendments)).toEqual(first);
    expect(a).toEqual(base());
    expect(first.deltas).toHaveLength(2);
  });

  it("reads documents at rest defensively: wrong types, missing arrays and hostile ids do not throw", () => {
    const a = base();
    const hostile = {
      id: 7,
      version: "1.1.0",
      name: { toString: () => "x" },
      description: null,
      nodes: [
        { id: "__proto__", label: "<script>alert(1)</script>", agent: "human", lane: "Intake", description: 5, controls: [{ id: "constructor", description: ["a"], kind: {} }, null, 3], expectedDurationMins: "soon" },
        null,
        "not a node",
      ],
      edges: [{ from: "__proto__", to: "toString" }, null],
      changelog: [{ version: "1.1.0", at: 12, proposalId: {} }, null, "junk"],
      thresholds: { "routing.autoApproveLimitCents": "a lot", "routing.maxFraudScore": Number.NaN, "routing.minGradeScore": 90 },
      updatedAt: AT,
    } as unknown as ProcessCharter;

    const junkAmendments = [null, "x", { id: 3 }, { id: "A", status: "accepted" }] as unknown as CharterAmendment[];
    const redline = diffCharters(a, hostile, junkAmendments);
    expect(redline.deltas).toEqual([]);
    expect(redline.from).toBe("1.0.0");
    expect(redline.to).toBe("1.1.0");
    // Only the well-formed governed threshold is read; malformed ones are ignored, not printed.
    expect(redline.unattributed.filter((d) => d.kind === "threshold_changed")).toEqual([{ kind: "threshold_changed", node: "grade", thresholdKey: "routing.minGradeScore", after: "90" }]);
    // Non-text values are named, never dumped.
    const added = redline.unattributed.find((d) => d.kind === "control_added");
    expect(added).toEqual({ kind: "control_added", node: "__proto__", controlId: "constructor", after: "[not text] [[not text]]" });
    // Every shipped step and control is gone from the hostile document.
    expect(redline.unattributed.filter((d) => d.kind === "control_removed")).toHaveLength(15);
    expect(() => diffCharters(hostile, a, junkAmendments)).not.toThrow();
    expect(() => diffCharters({} as ProcessCharter, a, [])).not.toThrow();
    expect(() => diffCharters(undefined as unknown as ProcessCharter, null as unknown as ProcessCharter, [])).not.toThrow();
    expect(diffCharters(undefined as unknown as ProcessCharter, a, []).deltas).toEqual([]);
    expect(() => diffCharters(a, { nodes: "x", edges: 4 } as unknown as ProcessCharter, undefined as unknown as CharterAmendment[])).not.toThrow();
  });

  it("keeps repeated control ids apart instead of collapsing them", () => {
    const a = base();
    const b = base();
    const intake = b.nodes.find((n) => n.id === "intake");
    if (!intake) throw new Error("fixture: intake missing");
    intake.controls.push({ id: "CTRL-FNOL-DATED", kind: "evidence", description: "A second control under the same id." });
    const redline = diffCharters(a, b, []);
    expect(redline.unattributed).toEqual([{ kind: "control_added", node: "intake", controlId: "CTRL-FNOL-DATED", after: "A second control under the same id. [evidence]" }]);
  });
});

describe("reading a redline", () => {
  it("labels and describes rows", () => {
    expect(deltaLabel({ kind: "control_added" })).toBe("Control added");
    expect(deltaLabel({ kind: "threshold_changed" })).toBe("Threshold moved");
    expect(deltaLabel({ kind: "node_changed", node: "grade", after: "step added: x" })).toBe("Step added");
    expect(deltaLabel({ kind: "node_changed", node: "grade", before: "a", after: "b" })).toBe("Step changed");
    expect(describeDelta({ kind: "threshold_changed", node: "grade", thresholdKey: "routing.maxFraudScore", before: "0.25", after: "0.10" })).toBe("Threshold moved routing.maxFraudScore on grade: 0.25 → 0.10");
    expect(describeDelta({ kind: "control_removed", node: "verify", controlId: "CTRL-X", before: "text [sla]" })).toBe("Control removed CTRL-X on verify: text [sla]");
    expect(controlText({ description: "d", kind: "sla", regulatoryRef: "NAIC MDL-902 §6A" })).toBe("d [sla; NAIC MDL-902 §6A]");
    expect(controlText({ description: "d" })).toBe("d");
  });

  it("finds the accepted amendment the changelog names for a version", () => {
    const b = accept(base(), LIMIT_CHANGE, LIMIT_ID);
    const accepted = amendment(LIMIT_ID, LIMIT_CHANGE);
    expect(amendmentBehindVersion(b, [accepted], "1.1.0")).toBe(accepted);
    expect(amendmentBehindVersion(b, [accepted], "1.0.0")).toBeUndefined();
    expect(amendmentBehindVersion(b, [amendment(LIMIT_ID, LIMIT_CHANGE, { status: "proposed" })], "1.1.0")).toBeUndefined();
    expect(amendmentBehindVersion(b, [], "1.1.0")).toBeUndefined();
    expect(amendmentBehindVersion({} as ProcessCharter, [accepted], "1.1.0")).toBeUndefined();
  });
});

/* ───────────────────────────── diffWords ───────────────────────────── */

describe("diffWords", () => {
  const side = (segments: ReturnType<typeof diffWords>, drop: "removed" | "added") =>
    segments
      .filter((s) => s.op !== drop)
      .map((s) => s.text)
      .join(" ");

  it("marks only the words that differ, removed before added", () => {
    expect(diffWords("Acknowledge within 15 days of notice", "Acknowledge within 10 business days of notice")).toEqual([
      { op: "same", text: "Acknowledge within" },
      { op: "removed", text: "15" },
      { op: "added", text: "10 business" },
      { op: "same", text: "days of notice" },
    ]);
  });

  it("returns one unchanged segment for identical text and handles empty sides", () => {
    expect(diffWords("same text here", "same   text\nhere")).toEqual([{ op: "same", text: "same text here" }]);
    expect(diffWords("", "new words")).toEqual([{ op: "added", text: "new words" }]);
    expect(diffWords("old words", "")).toEqual([{ op: "removed", text: "old words" }]);
    expect(diffWords("", "")).toEqual([]);
    expect(diffWords(undefined as unknown as string, 5 as unknown as string)).toEqual([]);
  });

  it("reconstructs both texts from its segments", () => {
    const pairs: [string, string][] = [
      ["Governed threshold: payouts above $2,500.00 route to human review (previously $5,000.00). [four_eyes]", "Governed threshold: payouts above $1,000.00 route to human review (previously $2,500.00). [four_eyes]"],
      ["a b c d e f", "f e d c b a"],
      ["one", "two"],
      ["x y", "x y z z z"],
      ["the quick brown fox", "quick the fox brown the"],
    ];
    for (const [before, after] of pairs) {
      const segments = diffWords(before, after);
      expect(side(segments, "added")).toBe(before);
      expect(side(segments, "removed")).toBe(after);
      // No two neighbouring segments share an operation: runs are merged.
      segments.slice(1).forEach((s, i) => expect(s.op).not.toBe(segments[i].op));
    }
  });

  it("does not attempt a diff too large to compute and shows both texts whole", () => {
    const long = Array.from({ length: 1_001 }, (_, i) => `w${i}`).join(" ");
    const other = Array.from({ length: 1_000 }, (_, i) => `v${i}`).join(" ");
    expect(1_001 * 1_000).toBeGreaterThan(MAX_DIFF_CELLS);
    expect(diffWords(long, other)).toEqual([
      { op: "removed", text: long },
      { op: "added", text: other },
    ]);
  });
});

/* ───────────────────────────── Versions ───────────────────────────── */

describe("compareVersions", () => {
  it("orders numerically, with unparseable strings last and by text", () => {
    expect(["1.10.0", "1.2.0", "1.9.0", "2.0.0", "1.0.0"].sort(compareVersions)).toEqual(["1.0.0", "1.2.0", "1.9.0", "1.10.0", "2.0.0"]);
    expect(["beta", "1.0.0", "alpha", "0.9.9"].sort(compareVersions)).toEqual(["0.9.9", "1.0.0", "alpha", "beta"]);
    expect(compareVersions("1.1.0", "1.1.0")).toBe(0);
    expect(parseSemver("1.4.0")).toEqual([1, 4, 0]);
    for (const bad of ["1.4", "v1.4.0", "1.4.0-rc1", " 1.4.0", "", "1..0", 140, null, undefined]) expect(parseSemver(bad)).toBeUndefined();
  });
});

describe("selectVersionPair", () => {
  const versions = ["1.0.0", "1.1.0", "1.2.0", "1.10.0"].map((version) => ({ version }));

  it("defaults to the last two versions", () => {
    expect(selectVersionPair(versions)).toEqual({ from: "1.2.0", to: "1.10.0", unknown: [], swapped: false, defaulted: true });
    // Whatever order the list arrives in.
    expect(selectVersionPair([...versions].reverse())).toMatchObject({ from: "1.2.0", to: "1.10.0" });
    expect(selectVersionPair([{ version: "1.0.0" }])).toEqual({ from: "1.0.0", to: "1.0.0", unknown: [], swapped: false, defaulted: true });
    expect(selectVersionPair([])).toEqual({ unknown: [], swapped: false, defaulted: true });
  });

  it("pairs a single requested side with its neighbour", () => {
    expect(selectVersionPair(versions, undefined, "1.1.0")).toMatchObject({ from: "1.0.0", to: "1.1.0", defaulted: false });
    expect(selectVersionPair(versions, undefined, "1.0.0")).toMatchObject({ from: "1.0.0", to: "1.0.0" });
    expect(selectVersionPair(versions, "1.0.0")).toMatchObject({ from: "1.0.0", to: "1.10.0", swapped: false });
    expect(selectVersionPair(versions, " 1.1.0 ", ["1.2.0", "1.0.0"])).toMatchObject({ from: "1.1.0", to: "1.2.0" });
  });

  it("swaps a pair given newest-first, by semver and not by text", () => {
    expect(selectVersionPair(versions, "1.10.0", "1.2.0")).toEqual({ from: "1.2.0", to: "1.10.0", unknown: [], swapped: true, defaulted: false });
    expect(selectVersionPair(versions, "1.2.0", "1.10.0").swapped).toBe(false);
  });

  it("reports unknown versions, bounded in length, and falls back to the default for that side", () => {
    const long = "9".repeat(500);
    expect(selectVersionPair(versions, "7.7.7", long)).toEqual({ from: "1.2.0", to: "1.10.0", unknown: ["7.7.7", "9".repeat(32)], swapped: false, defaulted: true });
    expect(selectVersionPair(versions, "__proto__", "1.1.0")).toMatchObject({ from: "1.0.0", to: "1.1.0", unknown: ["__proto__"] });
    expect(selectVersionPair(versions, "", "  ")).toMatchObject({ unknown: [], defaulted: true });
  });
});

describe("listCharterVersions on a real store", () => {
  type Stored = { id: string; charter: unknown };
  const AMD = "AMD-PHOTOS_MISSING-001";

  async function acceptOnStore(ctx: ReturnType<typeof makeInsightDeps>, id: string, change: Record<string, unknown>, reviewer = "governance.lead") {
    await ctx.meridian.getCharter();
    await ctx.deps.db.collection<CharterAmendment>("amendments").upsert(amendment(id, change, { status: "proposed", resolvedAt: undefined, resolvedBy: undefined }));
    await ctx.meridian.resolveAmendment(id, "accepted", reviewer);
  }

  it("lists nothing and writes nothing before a charter has been published", async () => {
    const { deps, meridian } = makeInsightDeps();
    expect(await listCharterVersions(deps)).toEqual([]);
    expect(await meridian.listCharterVersions()).toEqual([]);
    expect(await deps.db.collection<Stored>("charters").size()).toBe(0);
  });

  it("lists the seeded version as active with its changelog entry", async () => {
    const { deps, meridian } = makeInsightDeps();
    await meridian.getCharter();
    expect(await listCharterVersions(deps)).toEqual([
      { version: "1.0.0", publishedAt: DEFAULT_PROCESS_CHARTER.updatedAt, active: true, change: DEFAULT_PROCESS_CHARTER.changelog[0].change },
    ]);
  });

  it("lists each published version oldest first with the active flag, the change and the amendment behind it", async () => {
    const ctx = makeInsightDeps({ now: new Date(AT) });
    await acceptOnStore(ctx, AMD, PHOTOS_CHANGE);
    await acceptOnStore(ctx, LIMIT_ID, LIMIT_CHANGE);

    const versions = await ctx.meridian.listCharterVersions();
    expect(versions).toEqual([
      { version: "1.0.0", publishedAt: DEFAULT_PROCESS_CHARTER.updatedAt, active: false, change: DEFAULT_PROCESS_CHARTER.changelog[0].change },
      { version: "1.1.0", publishedAt: AT, active: false, change: expect.stringMatching(/^Added control CTRL-PHOTOS to verify/), proposalId: AMD },
      { version: "1.2.0", publishedAt: AT, active: true, change: "Adjusted routing.autoApproveLimitCents from $5,000.00 to $2,500.00", proposalId: LIMIT_ID },
    ]);
    expect(versions.filter((v) => v.active)).toHaveLength(1);

    // The redline between the stored snapshots is fully attributed: nothing on this store was changed by hand.
    const [from, to] = await Promise.all([ctx.meridian.getCharterVersion("1.0.0"), ctx.meridian.getCharterVersion("1.2.0")]);
    if (!from || !to) throw new Error("snapshots missing");
    const redline = diffCharters(from, to, await ctx.meridian.listAmendments());
    expect(redline.unattributed).toEqual([]);
    expect(redline.deltas.map((d) => d.attributedTo?.proposalId)).toEqual([AMD, LIMIT_ID, LIMIT_ID]);
    expect(redline.deltas.every((d) => d.attributedTo?.resolvedBy === "governance.lead")).toBe(true);
  });

  it("orders by semver, not by text or insertion", async () => {
    const { deps, meridian } = makeInsightDeps();
    await meridian.getCharter();
    const charters = deps.db.collection<Stored>("charters");
    for (const version of ["1.10.0", "1.2.0", "2.0.0", "1.9.0"]) {
      await charters.upsert({ id: `version:${version}`, charter: { ...base(), version, updatedAt: LATER } });
    }
    const versions = await listCharterVersions(deps);
    expect(versions.map((v) => v.version)).toEqual(["1.0.0", "1.2.0", "1.9.0", "1.10.0", "2.0.0"]);
    // A snapshot without a changelog entry for its own version falls back to its updatedAt and carries no change text.
    expect(versions[1]).toEqual({ version: "1.2.0", publishedAt: LATER, active: false });
  });

  it("ignores unreadable documents and never repairs them", async () => {
    const { deps, meridian } = makeInsightDeps();
    await meridian.getCharter();
    const charters = deps.db.collection<Stored>("charters");
    await charters.upsert({ id: "version:9.9.9", charter: "not a charter" });
    await charters.upsert({ id: "version:1.5.0", charter: { ...base(), version: "1.5.0", nodes: [] } });
    await charters.upsert({ id: "version:1.6.0", charter: { ...base(), version: "1.6.0", nodes: [{ id: "intake" }] } });
    await charters.upsert({ id: "version:1.7.0", charter: { ...base(), version: "1.7.0", changelog: "none" } });
    // The id and the content disagree about the version: not listed under either.
    await charters.upsert({ id: "version:1.8.0", charter: { ...base(), version: "1.3.0" } });
    await charters.upsert({ id: "version:", charter: { ...base(), version: "" } });
    await charters.upsert({ id: `version:${"9".repeat(40)}`, charter: { ...base(), version: "9".repeat(40) } });
    await charters.upsert({ id: "version:1.4.0 ", charter: { ...base(), version: "1.4.0 " } });
    await charters.upsert({ id: "something-else", charter: base() });
    await charters.upsert({ id: "version:1.1.0", charter: { ...base(), version: "1.1.0", updatedAt: LATER } });

    const before = JSON.stringify(await charters.list());
    expect((await listCharterVersions(deps)).map((v) => v.version)).toEqual(["1.0.0", "1.1.0"]);
    expect(JSON.stringify(await charters.list())).toBe(before);
  });

  it("flags no version as active when the active document is unreadable, and leaves that document alone", async () => {
    const { deps, meridian } = makeInsightDeps();
    await meridian.getCharter();
    const charters = deps.db.collection<Stored>("charters");
    await charters.upsert({ id: "active", charter: { broken: true } });
    const versions = await listCharterVersions(deps);
    expect(versions).toEqual([{ version: "1.0.0", publishedAt: DEFAULT_PROCESS_CHARTER.updatedAt, active: false, change: DEFAULT_PROCESS_CHARTER.changelog[0].change }]);
    expect((await charters.get("active"))?.charter).toEqual({ broken: true });
  });
});
