/**
 * Hallmarks (WP6): provenance per control over a three-version stub. Baseline controls are unattested, amendment
 * controls carry the resolver and the since-version, and a missing snapshot gives "unknown" rather than a guess.
 */
import { describe, expect, it } from "vitest";
import { CONTROL_IDS, DEFAULT_PROCESS_CHARTER, applyCharterChange } from "@/agents/assayer/charter";
import { MDL_902, NAIC_MODEL_PROFILE } from "@/core/regulatory";
import type { CalibrationEntry, CharterAmendment, Hallmark, ProcessCharter } from "@/core/types";
import { REPLAYED_CONTROL_IDS } from "@/insights/control-coverage";
import { UNKNOWN_VERSION, computeHallmarks, controlAuthority, hallmarksFor, isCataloguedReference, verifierLabel } from "@/insights/hallmarks";

const AT = "2026-11-02T12:00:00.000Z";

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

const calibration = (claimId: string, proposalId: string): CalibrationEntry => ({
  id: `cal-${claimId}`,
  claimId,
  at: AT,
  reviewer: "adjuster.1",
  agentRecommendation: { recommendation: "approve", payoutCents: 100_00 },
  humanDecision: { decision: "adjust", payoutCents: 85_00 },
  agreed: false,
  delta: "adjusted",
  proposalId,
});

const ADD_CONTROL = { kind: "add_control", node: "verify", control: { id: "CTRL-BETTERMENT", kind: "evidence", description: "Betterment is removed from a repair estimate before the payable amount is set." } } as const;
const LIMIT_2500 = { kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 500_000, to: 250_000 } as const;

/** Three versions: 1.0.0 (baseline), 1.1.0 (+ control via AMD-A), 1.2.0 (governed limit via AMD-B). */
function threeVersions() {
  const v1 = structuredClone(DEFAULT_PROCESS_CHARTER);
  const v2 = applyCharterChange(v1, ADD_CONTROL, { at: AT, proposalId: "AMD-BETTERMENT_REMOVED-001" });
  const v3 = applyCharterChange(v2, LIMIT_2500, { at: AT, proposalId: "AMD-WIF.AUTO_APPROVE_LIMIT-001" });
  const amendments = [
    amendment("AMD-BETTERMENT_REMOVED-001", { change: { ...ADD_CONTROL }, evidenceClaimIds: ["CLM-1", "CLM-2"], resolvedBy: "governance.lead" }),
    amendment("AMD-WIF.AUTO_APPROVE_LIMIT-001", { source: "impact_study", change: { ...LIMIT_2500 }, resolvedBy: "risk.owner", provingRunId: "PRV-001" }),
  ];
  const calibrations = [calibration("CLM-2", "AMD-BETTERMENT_REMOVED-001"), calibration("CLM-3", "AMD-BETTERMENT_REMOVED-001"), calibration("CLM-9", "AMD-OTHER-001")];
  return { v1, v2, v3, amendments, calibrations };
}

const of = (hallmarks: readonly Hallmark[], controlId: string): Hallmark => {
  const hit = hallmarks.find((h) => h.controlId === controlId);
  if (!hit) throw new Error(`no hallmark for ${controlId}`);
  return hit;
};

describe("computeHallmarks over three versions", () => {
  const { v1, v2, v3, amendments, calibrations } = threeVersions();
  const hallmarks = computeHallmarks([v1, v2, v3], amendments, calibrations);

  it("returns one line per control of the last version, each labelled replayed or declared-only", () => {
    const controls = v3.nodes.flatMap((n) => n.controls.map((c) => ({ node: n.id, id: c.id })));
    expect(hallmarks.map((h) => ({ node: h.node, id: h.controlId }))).toEqual(controls);
    expect(hallmarks).toHaveLength(17);
    for (const h of hallmarks) expect(["replayed", "declared_only"]).toContain(h.enforcement);
    expect(hallmarks.filter((h) => h.enforcement === "replayed").map((h) => h.controlId)).toEqual([...REPLAYED_CONTROL_IDS]);
  });

  it("a baseline control is unattested: verifier null, since the first version, with its authority", () => {
    expect(of(hallmarks, CONTROL_IDS.ack15d)).toEqual({
      controlId: CONTROL_IDS.ack15d,
      node: "acknowledge",
      origin: "baseline",
      sinceVersion: "1.0.0",
      verifier: null,
      authority: { ref: MDL_902.ack, sourceUrl: NAIC_MODEL_PROFILE.source, verification: "model_text" },
      evidenceClaims: 0,
      enforcement: "replayed",
    });
    const noRef = of(hallmarks, CONTROL_IDS.payoutMath);
    expect(noRef).toMatchObject({ origin: "baseline", verifier: null, enforcement: "declared_only" });
    expect(noRef.authority).toBeUndefined();
    expect(verifierLabel(noRef)).toBe("unattested (seeded baseline)");
    expect(hallmarks.filter((h) => h.origin === "baseline").every((h) => h.verifier === null && h.amendmentId === undefined)).toBe(true);
  });

  it("an amendment control carries the resolver, the since-version, the source and the evidence count", () => {
    expect(of(hallmarks, "CTRL-BETTERMENT")).toEqual({
      controlId: "CTRL-BETTERMENT",
      node: "verify",
      origin: "amendment",
      amendmentId: "AMD-BETTERMENT_REMOVED-001",
      amendmentSource: "human_correction",
      sinceVersion: "1.1.0",
      verifier: "governance.lead",
      // CLM-1 and CLM-2 on the amendment, CLM-2 and CLM-3 in the Calibration Log: three distinct claims.
      evidenceClaims: 3,
      enforcement: "declared_only",
    });
    expect(of(hallmarks, "CTRL-THRESHOLD-AUTO-APPROVE-LIMIT")).toMatchObject({
      node: "grade",
      origin: "amendment",
      amendmentId: "AMD-WIF.AUTO_APPROVE_LIMIT-001",
      amendmentSource: "impact_study",
      sinceVersion: "1.2.0",
      verifier: "risk.owner",
      evidenceClaims: 0,
      enforcement: "declared_only",
    });
    expect(verifierLabel(of(hallmarks, "CTRL-BETTERMENT"))).toBe("governance.lead");
  });

  it("describes an earlier version from its own point of view", () => {
    const atV2 = computeHallmarks([v1, v2], amendments, calibrations);
    expect(atV2).toHaveLength(16);
    expect(of(atV2, "CTRL-BETTERMENT").sinceVersion).toBe("1.1.0");
    expect(atV2.some((h) => h.controlId.startsWith("CTRL-THRESHOLD-"))).toBe(false);
    expect(computeHallmarks([v1], [], [])).toHaveLength(15);
    expect(computeHallmarks([], [], [])).toEqual([]);
  });

  it("is pure", () => {
    const before = JSON.stringify([v1, v2, v3, amendments, calibrations]);
    computeHallmarks([v1, v2, v3], amendments, calibrations);
    expect(JSON.stringify([v1, v2, v3, amendments, calibrations])).toBe(before);
  });
});

describe("missing snapshots", () => {
  const { v1, v3, amendments, calibrations } = threeVersions();

  it("gives sinceVersion 'unknown' when a snapshot on the way back is missing", () => {
    const hallmarks = computeHallmarks([v1, v3], amendments, calibrations);
    for (const h of hallmarks) expect(h.sinceVersion).toBe(UNKNOWN_VERSION);
    // Without the trail the origin falls back to the accepted amendment that wrote the control id, never to a guess.
    expect(of(hallmarks, CONTROL_IDS.ack15d)).toMatchObject({ origin: "baseline", verifier: null });
    expect(verifierLabel(of(hallmarks, CONTROL_IDS.ack15d))).toBe("unattested (origin not established: a version snapshot is missing)");
    expect(of(hallmarks, "CTRL-BETTERMENT")).toMatchObject({ origin: "amendment", amendmentId: "AMD-BETTERMENT_REMOVED-001", verifier: "governance.lead", evidenceClaims: 3 });
    expect(of(hallmarks, "CTRL-THRESHOLD-AUTO-APPROVE-LIMIT")).toMatchObject({ origin: "amendment", amendmentId: "AMD-WIF.AUTO_APPROVE_LIMIT-001", verifier: "risk.owner" });
  });

  it("with no snapshots and no amendment records, nothing is attributed", () => {
    const hallmarks = computeHallmarks([v3], [], []);
    expect(hallmarks.every((h) => h.sinceVersion === UNKNOWN_VERSION && h.verifier === null && h.origin === "baseline")).toBe(true);
  });
});

describe("what never becomes a verifier", () => {
  it("a proposed or rejected amendment, or one resolved by a blank name", () => {
    const { v1, v2 } = threeVersions();
    for (const overrides of [{ status: "proposed", resolvedBy: undefined }, { status: "rejected" }, { resolvedBy: "   " }] as Partial<CharterAmendment>[]) {
      const h = of(computeHallmarks([v1, v2], [amendment("AMD-BETTERMENT_REMOVED-001", overrides)], []), "CTRL-BETTERMENT");
      expect(h).toMatchObject({ origin: "amendment", amendmentId: "AMD-BETTERMENT_REMOVED-001", verifier: null });
      expect(verifierLabel(h)).toBe("unattested (no accepted resolution on file)");
    }
  });

  it("a version whose changelog entry names no amendment", () => {
    const v1 = structuredClone(DEFAULT_PROCESS_CHARTER);
    const v2 = applyCharterChange(v1, ADD_CONTROL, { at: AT });
    const h = of(computeHallmarks([v1, v2], [], []), "CTRL-BETTERMENT");
    expect(h).toMatchObject({ origin: "amendment", sinceVersion: "1.1.0", verifier: null, evidenceClaims: 0 });
    expect(h.amendmentId).toBeUndefined();
    expect(verifierLabel(h)).toBe("unattested (changed after the baseline; no amendment named)");
  });
});

describe("re-worded controls and Sourcebook origins", () => {
  it("a control whose text was replaced is dated from the version that carries the present wording", () => {
    const { v1, v2, v3, amendments } = threeVersions();
    const v4 = applyCharterChange(v3, { kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 250_000, to: 100_000 }, { at: AT, proposalId: "AMD-WIF.AUTO_APPROVE_LIMIT-002" });
    const all = [...amendments, amendment("AMD-WIF.AUTO_APPROVE_LIMIT-002", { source: "impact_study", resolvedBy: "risk.second" })];
    expect(of(computeHallmarks([v1, v2, v3, v4], all, []), "CTRL-THRESHOLD-AUTO-APPROVE-LIMIT")).toMatchObject({
      sinceVersion: "1.3.0",
      amendmentId: "AMD-WIF.AUTO_APPROVE_LIMIT-002",
      verifier: "risk.second",
    });
    // A baseline control re-worded by hand in a later snapshot is no longer "baseline".
    const reworded = structuredClone(v2);
    (reworded.nodes.find((n) => n.id === "payment") as ProcessCharter["nodes"][number]).controls[0].description = "Payment may be released at any time.";
    // ...and the amendment that produced that version is not credited with it: it wrote a different control.
    const edited = of(computeHallmarks([v1, reworded], amendments, []), CONTROL_IDS.payAfterDecision);
    expect(edited).toMatchObject({ origin: "amendment", sinceVersion: "1.1.0", verifier: null, evidenceClaims: 0 });
    expect(edited.amendmentId).toBeUndefined();
    expect(verifierLabel(edited)).toBe("unattested (changed after the baseline; no amendment named)");
  });

  it("carries the Sourcebook document a control was drafted from", () => {
    const v1 = structuredClone(DEFAULT_PROCESS_CHARTER);
    const change = { kind: "add_control", node: "payment", control: { id: "CTRL-SRC-001-1", kind: "four_eyes", description: "A second adjuster signs off any payment re-issued after a return." } } as const;
    const v2 = applyCharterChange(v1, change, { at: AT, proposalId: "AMD-SRC.PAYMENT-001" });
    const filed = amendment("AMD-SRC.PAYMENT-001", {
      source: "sourcebook",
      change: { ...change },
      resolvedBy: "governance.lead",
      provenance: { sourceId: "SRC-001", sourceTitle: "Claims desk procedure memo", sourceSha256: "a".repeat(64), draftingRunId: "DRF-001", findingId: "F-1", quote: "q", start: 0, end: 1 },
    });
    expect(of(hallmarksFor(v2, new Map([[v1.version, v1]]), [filed], []), "CTRL-SRC-001-1")).toMatchObject({
      origin: "amendment",
      amendmentSource: "sourcebook",
      sourceId: "SRC-001",
      verifier: "governance.lead",
      enforcement: "declared_only",
    });
  });
});

describe("authority", () => {
  it("is attached only for a reference the registry holds", () => {
    for (const ref of Object.values(MDL_902)) expect(controlAuthority({ regulatoryRef: ref })).toEqual({ ref, sourceUrl: NAIC_MODEL_PROFILE.source, verification: NAIC_MODEL_PROFILE.verification });
    expect(controlAuthority({ regulatoryRef: "Made-Up Statute §9" })).toBeUndefined();
    expect(controlAuthority({ regulatoryRef: "NAIC MDL-902 §99" })).toBeUndefined();
    expect(controlAuthority({})).toBeUndefined();
    expect(isCataloguedReference(" NAIC MDL-902 §6A")).toBe(false);
  });

  it("an invented reference on a control yields no authority in its hallmark", () => {
    const charter = structuredClone(DEFAULT_PROCESS_CHARTER);
    charter.nodes[0].controls.push({ id: "CTRL-LOCAL", kind: "evidence", description: "A local rule citing a statute nobody checked.", regulatoryRef: "Made-Up Statute §9" });
    const h = of(computeHallmarks([charter], [], []), "CTRL-LOCAL");
    expect(h.authority).toBeUndefined();
    expect(JSON.stringify(h)).not.toContain("Made-Up");
  });
});
