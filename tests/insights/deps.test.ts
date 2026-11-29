/**
 * InsightDeps as built by the runtime: the handles are the service's own, and `spawn` creates a sibling service on
 * the SAME Database and ledger with its own clock and config patch (the cohort seeder depends on exactly this).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createMeridian, insightDepsOf } from "@/core/runtime";
import type { MeridianService } from "@/core/service";
import { DEFAULT_ROUTING } from "@/agents/assayer/charter";
import { TEST_NOW, fixedClock, makeInsightDeps, scenarioSubmission } from "../helpers";

const DAY_MS = 86_400_000;
const LATER = new Date(TEST_NOW.getTime() + 2 * DAY_MS);
/** Explicit routing so the developer's environment cannot change what "straight-through" means here. */
const RISK_BASED = { routing: { ...DEFAULT_ROUTING } };

describe("insightDepsOf", () => {
  it("hands out the service's own store, ledger, clock, policy book and LLM client", async () => {
    const { meridian, deps } = makeInsightDeps({ config: RISK_BASED });
    const claim = await meridian.submitClaim(scenarioSubmission("clean-auto"));

    expect((await deps.db.collection<{ id: string }>("claims").list()).map((c) => c.id)).toEqual([claim.id]);
    expect((await deps.ledger.list({ claimId: claim.id })).length).toBeGreaterThan(0);
    expect((await deps.ledger.verify()).count).toBe((await meridian.verifyLedger()).count);
    expect(deps.now().toISOString()).toBe(TEST_NOW.toISOString());
    expect(deps.now()).not.toBe(deps.now());
    expect(deps.config.dataDir).toBe(deps.db.dataDir);
    expect(deps.llm.mode).toBe("simulated");
    expect((await deps.policies.list()).length).toBe((await meridian.policies()).length);
  });

  it("refuses a service that is not a Meridian runtime (e.g. a mocked facade)", () => {
    expect(() => insightDepsOf({} as MeridianService)).toThrow(/not created by createMeridian/);
  });

  it("lets a test replace only the LLM client", () => {
    const llm = { mode: "llm" as const, generate: () => Promise.reject(new Error("unused")), modelId: async () => undefined };
    const { deps } = makeInsightDeps({ llm });
    expect(deps.llm).toBe(llm);
  });
});

describe("InsightDeps.spawn", () => {
  it("shares the parent's Database and ledger: a claim submitted through the sibling is visible through the parent, and the ledger verifies", async () => {
    const { meridian: parent, deps } = makeInsightDeps({ config: RISK_BASED });
    const sibling = deps.spawn(fixedClock(LATER));

    const siblingDeps = insightDepsOf(sibling);
    expect(siblingDeps.db).toBe(deps.db);
    expect(siblingDeps.ledger).toBe(deps.ledger);

    const submitted = await sibling.submitClaim(scenarioSubmission("clean-auto", LATER));

    const seen = await parent.getClaim(submitted.id);
    expect(seen).toBeDefined();
    expect(seen).toEqual(await sibling.getClaim(submitted.id));
    expect((await parent.listClaims()).map((c) => c.id)).toEqual([submitted.id]);
    expect((await parent.listAudit({ claimId: submitted.id })).length).toBeGreaterThan(5);
    expect(await parent.listAudit()).toEqual(await sibling.listAudit());

    const fromParent = await parent.verifyLedger();
    expect(fromParent.ok).toBe(true);
    expect(fromParent.count).toBeGreaterThan(0);
    expect(await sibling.verifyLedger()).toEqual(fromParent);
  });

  it("gives the sibling its own clock: its claim and ledger events carry the sibling's time, the parent's keep the parent's", async () => {
    let siblingNow = LATER.getTime();
    const { meridian: parent, deps } = makeInsightDeps({ config: RISK_BASED });
    const sibling = deps.spawn(() => new Date(siblingNow));

    const early = await parent.submitClaim(scenarioSubmission("clean-auto"));
    const late = await sibling.submitClaim(scenarioSubmission("water-damage-home", LATER));

    expect(early.createdAt).toBe(TEST_NOW.toISOString());
    expect(late.createdAt).toBe(LATER.toISOString());
    const stamps = (events: { ts: string }[]) => [...new Set(events.map((e) => e.ts))];
    expect(stamps(await parent.listAudit({ claimId: early.id }))).toEqual([TEST_NOW.toISOString()]);
    expect((await parent.listAudit({ claimId: late.id })).length).toBeGreaterThan(5);
    expect(stamps(await parent.listAudit({ claimId: late.id }))).toEqual([LATER.toISOString()]);

    // The sibling's clock is movable and independent of the parent's.
    siblingNow += 3 * DAY_MS;
    const sweep = await sibling.slaSweep();
    expect(sweep.asOf).toBe(new Date(LATER.getTime() + 3 * DAY_MS).toISOString());
    expect(deps.now().toISOString()).toBe(TEST_NOW.toISOString());
  });

  it("applies the config patch to the sibling only", async () => {
    const { meridian: parent, deps } = makeInsightDeps({ config: RISK_BASED });
    const sibling = deps.spawn(fixedClock(TEST_NOW), { routing: { mode: "always_human" } });

    const viaParent = await parent.submitClaim(scenarioSubmission("clean-auto"));
    const viaSibling = await sibling.submitClaim(scenarioSubmission("clean-auto", TEST_NOW, { claimantEmail: "someone.else@example.com" }));

    expect(viaParent.review?.straightThrough).toBeDefined();
    expect(viaSibling.status).toBe("awaiting_human");
    expect(viaSibling.review?.straightThrough).toBeUndefined();

    // deepMerge copies: the parent's config is untouched, and unpatched keys carry over to the sibling.
    expect(deps.config.routing).toEqual(DEFAULT_ROUTING);
    const siblingConfig = insightDepsOf(sibling).config;
    expect(siblingConfig.routing).toEqual({ ...DEFAULT_ROUTING, mode: "always_human" });
    expect(siblingConfig.insurer).toEqual(deps.config.insurer);
    expect(await sibling.routingInForce()).toMatchObject({ operator: { mode: "always_human" }, charterVersion: "1.0.0" });
    expect(await parent.routingInForce()).toMatchObject({ operator: DEFAULT_ROUTING, effective: DEFAULT_ROUTING, charterVersion: "1.0.0" });
  });

  it("ignores a dataDir in the patch: the sibling can never be pointed at another store", async () => {
    const { meridian: parent, deps } = makeInsightDeps({ config: RISK_BASED });
    const elsewhere = mkdtempSync(join(tmpdir(), "meridian-test-elsewhere-"));
    const sibling = deps.spawn(fixedClock(TEST_NOW), { dataDir: elsewhere });

    expect(insightDepsOf(sibling).db).toBe(deps.db);
    expect(insightDepsOf(sibling).config.dataDir).toBe(deps.config.dataDir);
    const claim = await sibling.submitClaim(scenarioSubmission("clean-auto"), { autoAdvance: false });
    expect(await parent.getClaim(claim.id)).toBeDefined();
  });

  it("keeps one hash chain when parent and sibling write at the same time", async () => {
    const { meridian: parent, deps } = makeInsightDeps({ config: RISK_BASED });
    const sibling = deps.spawn(fixedClock(LATER));

    const [a, b, c] = await Promise.all([
      parent.submitClaim(scenarioSubmission("clean-auto")),
      sibling.submitClaim(scenarioSubmission("suspicious-theft", LATER)),
      sibling.submitClaim(scenarioSubmission("clean-auto", LATER, { claimantEmail: "someone.else@example.com" })),
    ]);

    expect(new Set([a.id, b.id, c.id]).size).toBe(3);
    const events = await parent.listAudit();
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    for (const claim of [a, b, c]) expect(events.some((e) => e.claimId === claim.id)).toBe(true);
    const verification = await parent.verifyLedger();
    expect(verification).toMatchObject({ ok: true, count: events.length });
  });

  it("a reset through the sibling empties the parent's view, and the shared store keeps working afterwards", async () => {
    const { meridian: parent, deps } = makeInsightDeps({ config: RISK_BASED });
    const sibling = deps.spawn(fixedClock(TEST_NOW));
    await parent.submitClaim(scenarioSubmission("clean-auto"));
    expect((await parent.verifyLedger()).count).toBeGreaterThan(0);

    await sibling.reset();
    expect(await parent.listClaims()).toEqual([]);
    expect(await parent.verifyLedger()).toMatchObject({ ok: true, count: 0 });

    const viaSibling = await sibling.submitClaim(scenarioSubmission("clean-auto"));
    const viaParent = await parent.submitClaim(scenarioSubmission("water-damage-home"));
    expect((await parent.listClaims()).map((c) => c.id).sort()).toEqual([viaSibling.id, viaParent.id].sort());
    expect((await sibling.verifyLedger()).ok).toBe(true);
    // The parent's own adapters still work on the store the sibling reset (mock state lives in the db).
    expect((await parent.listCommunications(viaParent.id)).length).toBeGreaterThan(0);
    expect((await parent.crmRecords(viaParent.id)).length).toBeGreaterThan(0);
  });

  it("two services on different stores stay isolated (spawn is the only way to share one)", async () => {
    const { meridian: one } = makeInsightDeps();
    const two = createMeridian({ now: fixedClock(TEST_NOW) });
    await one.submitClaim(scenarioSubmission("clean-auto"), { autoAdvance: false });
    expect(await two.listClaims()).toEqual([]);
    expect(insightDepsOf(two).db).not.toBe(insightDepsOf(one).db);
  });
});

describe("insight facade on an empty store", () => {
  it("answers the read-style methods with 'nothing stored'", async () => {
    const { meridian } = makeInsightDeps();
    expect(await meridian.cohortStatus()).toMatchObject({ loaded: false });
    expect(await meridian.listProvingRuns()).toEqual([]);
    expect(await meridian.listSources()).toEqual([]);
    expect(await meridian.listDraftingRuns()).toEqual([]);
    expect(await meridian.getCharterVersion("9.9.9")).toBeUndefined();
  });

  it("returns a published charter version by number", async () => {
    const { meridian } = makeInsightDeps();
    const active = await meridian.getCharter();
    expect(await meridian.getCharterVersion(active.version)).toEqual(active);
  });

  it("reports the stricter of operator config and governed charter as the routing in force", async () => {
    const { meridian } = makeInsightDeps({ config: { routing: { ...DEFAULT_ROUTING, autoApproveLimitCents: 250_000 } } });
    const inForce = await meridian.routingInForce();
    expect(inForce.operator.autoApproveLimitCents).toBe(250_000);
    expect(inForce.effective).toEqual(inForce.operator);
    expect(inForce.charterVersion).toBe((await meridian.getCharter()).version);
  });
});
