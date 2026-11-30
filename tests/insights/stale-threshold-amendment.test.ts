/**
 * Regression: a threshold amendment that was a valid tightening when filed can go stale once a stricter one is
 * accepted. Accepting the stale one used to LOOSEN routing in force and write a changelog entry naming the wrong
 * "from" value. Acceptance now re-checks against the charter as it stands and refuses with 409.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConflictError } from "@/core/errors";
import { createMeridian } from "@/core/runtime";
import { assertThresholdStillTightens } from "@/agents/assayer/charter";
import { DEFAULT_PROCESS_CHARTER } from "@/agents/assayer/charter";
import type { ProcessCharter } from "@/core/types";

const LIMIT = "routing.autoApproveLimitCents" as const;

function fresh() {
  return createMeridian({ dataDir: mkdtempSync(join(tmpdir(), "meridian-stale-amd-")), config: { llm: { mode: "simulated" } } });
}

describe("stale threshold amendments", () => {
  it("refuses a filed tightening that a stricter accepted amendment has overtaken, and routing stays as strict", async () => {
    const meridian = fresh();
    const looser = await meridian.proposeThresholdAmendment({ key: LIMIT, to: 250_000, proposedBy: "analyst.a" });
    const tighter = await meridian.proposeThresholdAmendment({ key: LIMIT, to: 100_000, proposedBy: "analyst.b" });

    await meridian.resolveAmendment(tighter.id, "accepted", "governance.lead");
    expect((await meridian.routingInForce()).effective.autoApproveLimitCents).toBe(100_000);

    await expect(meridian.resolveAmendment(looser.id, "accepted", "governance.lead")).rejects.toBeInstanceOf(ConflictError);
    await expect(meridian.resolveAmendment(looser.id, "accepted", "governance.lead")).rejects.toThrow(/stale/);

    // Nothing changed: same limit, same version, the stale amendment is still open for a person to reject.
    expect((await meridian.routingInForce()).effective.autoApproveLimitCents).toBe(100_000);
    expect((await meridian.getCharter()).version).toBe("1.1.0");
    const stale = (await meridian.listAmendments()).find((a) => a.id === looser.id);
    expect(stale?.status).toBe("proposed");
    expect((await meridian.listAudit()).filter((e) => e.action === "charter.version.bumped")).toHaveLength(1);

    // Rejecting it is still allowed.
    expect((await meridian.resolveAmendment(looser.id, "rejected", "governance.lead")).status).toBe("rejected");
    expect((await meridian.verifyLedger()).ok).toBe(true);
  });

  it("still accepts a further tightening after an earlier one", async () => {
    const meridian = fresh();
    const first = await meridian.proposeThresholdAmendment({ key: LIMIT, to: 250_000, proposedBy: "analyst.a" });
    await meridian.resolveAmendment(first.id, "accepted", "governance.lead");
    const second = await meridian.proposeThresholdAmendment({ key: LIMIT, to: 125_000, proposedBy: "analyst.a" });
    await meridian.resolveAmendment(second.id, "accepted", "governance.lead");
    expect((await meridian.routingInForce()).effective.autoApproveLimitCents).toBe(125_000);
    expect((await meridian.getCharter()).version).toBe("1.2.0");
  });

  it("applies the right direction for each threshold, and treats an equal value as stale", () => {
    const governed = (t: Record<string, number>): ProcessCharter => ({ ...structuredClone(DEFAULT_PROCESS_CHARTER), thresholds: t }) as ProcessCharter;
    const c = governed({ "routing.autoApproveLimitCents": 200_000, "routing.minGradeScore": 90, "routing.maxFraudScore": 0.2 });
    const check = (key: "routing.autoApproveLimitCents" | "routing.minGradeScore" | "routing.maxFraudScore", to: number) => () =>
      assertThresholdStillTightens("AMD-X", c, { kind: "adjust_threshold", key, from: 0, to });

    expect(check(LIMIT, 150_000)).not.toThrow();
    expect(check(LIMIT, 200_000)).toThrow(ConflictError);
    expect(check(LIMIT, 300_000)).toThrow(ConflictError);
    expect(check("routing.minGradeScore", 95)).not.toThrow();
    expect(check("routing.minGradeScore", 90)).toThrow(ConflictError);
    expect(check("routing.minGradeScore", 85)).toThrow(ConflictError);
    expect(check("routing.maxFraudScore", 0.1)).not.toThrow();
    expect(check("routing.maxFraudScore", 0.3)).toThrow(ConflictError);
    // A threshold the charter does not govern yet is not stale (filing already checked it against routing in force).
    expect(() => assertThresholdStillTightens("AMD-Y", structuredClone(DEFAULT_PROCESS_CHARTER), { kind: "adjust_threshold", key: LIMIT, from: 500_000, to: 400_000 })).not.toThrow();
  });
});

describe("a refused stale acceptance leaves no citation", () => {
  it("does not write charter.amendment.proving_cited when the acceptance is refused as stale", async () => {
    const meridian = fresh();
    const looser = await meridian.proposeThresholdAmendment({ key: LIMIT, to: 250_000, proposedBy: "analyst.a" });
    const tighter = await meridian.proposeThresholdAmendment({ key: LIMIT, to: 100_000, proposedBy: "analyst.b" });
    await meridian.resolveAmendment(tighter.id, "accepted", "governance.lead");
    // A proving run recorded against the stale amendment under the version now in force.
    await meridian.runProvingRun({ kind: "amendment", amendmentId: looser.id }, "analyst.a");
    const citedBefore = (await meridian.listAudit()).filter((e) => e.action === "charter.amendment.proving_cited").length;

    await expect(meridian.resolveAmendment(looser.id, "accepted", "governance.lead")).rejects.toBeInstanceOf(ConflictError);

    const citedAfter = (await meridian.listAudit()).filter((e) => e.action === "charter.amendment.proving_cited").length;
    expect(citedAfter).toBe(citedBefore);
    expect((await meridian.verifyLedger()).ok).toBe(true);
  });
});
