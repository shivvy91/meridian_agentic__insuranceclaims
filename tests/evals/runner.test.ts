/**
 * Smoke test of the harness against the REAL pipeline (offline: simulated LLM, mock integrations): the
 * canonical clean claim must flow straight-through and score every check, with telemetry from the ledger.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadGoldenSet, selectCases } from "../../evals/lib/dataset";
import { policyBookBase, runCases } from "../../evals/lib/runner";
import { scoreCase } from "../../evals/lib/score";

describe("eval runner (real pipeline)", () => {
  it("runs a clean case end-to-end in isolation and scores it", async () => {
    const [clean] = selectCases(loadGoldenSet(), { ids: ["auto-collision-clean"] });
    const rootDir = mkdtempSync(join(tmpdir(), "meridian-eval-test-"));
    const [obs] = await runCases([clean], { base: policyBookBase(), rootDir, llmMode: "simulated" });

    expect(obs.error).toBeUndefined();
    expect(obs.claimId).toMatch(/^CLM-\d{4}-\d{6}$/);
    expect(obs.intake?.resolvedPolicyNumber).toBe("AUTO-TX-100245");
    expect(obs.routing.decision).toBe("straight_through");
    expect(obs.decision).toMatchObject({ outcome: "approved", payoutCents: 195_000 });
    expect(obs.compliance).toMatchObject({ acknowledgmentSent: true, acknowledgmentHasRef: true, ack15dStatus: "met" });
    expect(obs.ledgerOk).toBe(true);
    expect(obs.llm.calls).toBeGreaterThanOrEqual(2);
    expect(Object.keys(obs.llm.byMode)).toEqual(["simulated"]);
    expect(obs.llm.byTask).toHaveProperty("fnol.extract");
    expect(obs.llm.byTask).toHaveProperty("claim.verify");

    const result = scoreCase(clean, obs);
    expect(result.failed).toEqual([]);
  });
});
