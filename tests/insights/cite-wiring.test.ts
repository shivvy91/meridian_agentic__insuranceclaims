/**
 * Runtime wiring of the proving-run citation: `resolveAmendment` calls `citeProvingRun` once, for an acceptance
 * only, after its own validation and before the resolution is written. The proving-actions module is mocked, so
 * this pins the wiring whatever the module's body does.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ cite: vi.fn() }));
vi.mock("@/insights/proving-actions", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/insights/proving-actions")>()), citeProvingRun: h.cite }));

import { ConflictError, NotFoundError, ValidationError } from "@/core/errors";
import type { CharterAmendment } from "@/core/types";
import type { InsightDeps } from "@/insights/deps";
import { TEST_NOW, makeInsightDeps } from "../helpers";

function amendment(id: string): CharterAmendment {
  return {
    id,
    createdAt: TEST_NOW.toISOString(),
    source: "impact_study",
    title: "Tighten the straight-through limit",
    description: "d",
    targetNode: "grade",
    change: { kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 500_000, to: 250_000 },
    evidenceClaimIds: [],
    status: "proposed",
    provingRunId: "PRV-001",
  };
}

async function setup(...ids: string[]) {
  const made = makeInsightDeps();
  for (const id of ids) await made.deps.db.collection<CharterAmendment>("amendments").upsert(amendment(id));
  return made;
}

beforeEach(() => {
  h.cite.mockReset();
  h.cite.mockResolvedValue(undefined);
});

describe("resolveAmendment → citeProvingRun", () => {
  it("cites on acceptance with the runtime's own deps, the amendment id and the trimmed reviewer, before the resolution is written", async () => {
    const { meridian, deps } = await setup("AMD-WIF.AUTO_APPROVE_LIMIT-001");
    const seenAtCall: { actions: string[]; status?: string } = { actions: [] };
    h.cite.mockImplementation(async (d: InsightDeps, id: string) => {
      seenAtCall.actions = (await d.ledger.list()).map((e) => e.action);
      seenAtCall.status = (await d.db.collection<CharterAmendment>("amendments").get(id))?.status;
    });

    const resolved = await meridian.resolveAmendment("AMD-WIF.AUTO_APPROVE_LIMIT-001", "accepted", "  owner.kim ");

    expect(h.cite).toHaveBeenCalledTimes(1);
    const [passedDeps, id, reviewer] = h.cite.mock.calls[0] as [InsightDeps, string, string];
    expect(passedDeps.db).toBe(deps.db);
    expect(passedDeps.ledger).toBe(deps.ledger);
    expect(id).toBe("AMD-WIF.AUTO_APPROVE_LIMIT-001");
    expect(reviewer).toBe("owner.kim");
    expect(seenAtCall).toEqual({ actions: [], status: "proposed" });

    expect(resolved).toMatchObject({ status: "accepted", resolvedBy: "owner.kim", provingRunId: "PRV-001", source: "impact_study" });
    expect((await meridian.listAudit()).map((e) => e.action)).toEqual(["charter.amendment.resolved", "charter.version.bumped"]);
    expect((await meridian.getCharter()).version).toBe("1.1.0");
    expect((await meridian.routingInForce()).effective.autoApproveLimitCents).toBe(250_000);
  });

  it("does not cite a rejection", async () => {
    const { meridian } = await setup("AMD-WIF.AUTO_APPROVE_LIMIT-001");
    expect(await meridian.resolveAmendment("AMD-WIF.AUTO_APPROVE_LIMIT-001", "rejected", "owner.kim")).toMatchObject({ status: "rejected" });
    expect(h.cite).not.toHaveBeenCalled();
    expect((await meridian.getCharter()).version).toBe("1.0.0");
  });

  it("does not cite when the request fails validation: unknown id, blank reviewer, bad status, already resolved", async () => {
    const { meridian } = await setup("AMD-A-001", "AMD-B-001");
    await expect(meridian.resolveAmendment("AMD-NOPE-001", "accepted", "owner.kim")).rejects.toBeInstanceOf(NotFoundError);
    await expect(meridian.resolveAmendment("AMD-A-001", "accepted", "   ")).rejects.toBeInstanceOf(ValidationError);
    await expect(meridian.resolveAmendment("AMD-A-001", "maybe" as never, "owner.kim")).rejects.toBeInstanceOf(ValidationError);
    await meridian.resolveAmendment("AMD-B-001", "rejected", "owner.kim");
    await expect(meridian.resolveAmendment("AMD-B-001", "accepted", "owner.kim")).rejects.toBeInstanceOf(ConflictError);
    expect(h.cite).not.toHaveBeenCalled();
  });

  it("a failing citation stops the acceptance: nothing is resolved and the charter keeps its version", async () => {
    const { meridian } = await setup("AMD-A-001");
    h.cite.mockRejectedValue(new Error("ledger unavailable"));
    await expect(meridian.resolveAmendment("AMD-A-001", "accepted", "owner.kim")).rejects.toThrow("ledger unavailable");
    expect((await meridian.listAmendments())[0]).toMatchObject({ status: "proposed" });
    expect((await meridian.getCharter()).version).toBe("1.0.0");
    expect(await meridian.listAudit()).toEqual([]);
  });
});
