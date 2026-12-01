import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentContext } from "@/core/agent";
import type { Database } from "@/core/db";
import type { AuditLedger } from "@/core/ledger";
import type { CommunicationKind, HumanReviewInput, CharterAmendment } from "@/core/types";

const h = vi.hoisted(() => ({
  comms: [] as { claimId: string; kind: string; reason?: string; at: string; step: string }[],
  failCommsFor: new Set<string>(),
  ops: [] as { fn: string; args: unknown[]; claims: number }[],
}));

vi.mock("@/agents/registry", async () => {
  const { ALL_STEPS, scriptedHandlers } = await import("./fakes");
  const { humanReviewStep } = await import("@/core/hitl");
  const roster = [{ id: "intake-agent", name: "Submission Agent", kind: "ai", role: "r", description: "d", steps: ["intake"], tools: [], liveEnv: ["ANTHROPIC_API_KEY"] }];
  return { STEP_ORDER: ALL_STEPS, STEP_HANDLERS: { ...scriptedHandlers(), human_review: humanReviewStep }, AGENT_ROSTER: roster };
});
vi.mock("@/agents/assayer", async () => {
  const f = await import("./fakes");
  return {
    getActiveCharter: async () => f.stubCharter(),
    // The runtime's insight delegations also read these two from the barrel (the stub charter governs no thresholds).
    getCharterVersion: async (_db: Database, version: string) => (version === f.stubCharter().version ? f.stubCharter() : undefined),
    effectiveRouting: <R>(routing: R) => routing,
    recordHumanDecision: f.fakeRecordHumanDecision,
    resolveAmendment: async (db: Database, ledger: AuditLedger, id: string, status: "accepted" | "rejected", reviewer: string, now: Date) => {
      const col = db.collection<CharterAmendment>("amendments");
      const p = await col.get(id);
      if (!p) throw new Error("missing");
      const resolved = { ...p, status, resolvedBy: reviewer, resolvedAt: now.toISOString() };
      await col.upsert(resolved);
      await ledger.append({ actor: { type: "human", id: reviewer }, action: "charter.amendment.resolved", category: "decision", detail: { id } });
      return resolved;
    },
  };
});
vi.mock("@/agents/comms", async () => {
  const f = await import("./fakes");
  class WrittenDeliveryPendingError extends Error {
    constructor(
      readonly claimId: string,
      readonly pendingCommunicationId: string,
    ) {
      super(`${claimId}: status letter ${pendingCommunicationId} is already in the claim file awaiting written delivery`);
      this.name = "WrittenDeliveryPendingError";
    }
  }
  return {
    WrittenDeliveryPendingError,
    isClaimFileNotation: (r: { provider: string }) => r.provider === "claim-file-notation",
    sendCommunication: async (ctx: AgentContext, kind: CommunicationKind, opts?: { infoRequested?: string[]; reason?: string }) => {
      if (h.failCommsFor.has(ctx.claim.id)) throw new Error("Email provider rejected the message");
      const pending = ctx.claim.communications.find((c) => c.kind === "status_update" && c.provider === "claim-file-notation");
      if (kind === "status_update" && pending) throw new WrittenDeliveryPendingError(ctx.claim.id, pending.id);
      h.comms.push({ claimId: ctx.claim.id, kind, reason: opts?.reason, at: ctx.now().toISOString(), step: ctx.step });
      return f.fakeSendCommunication(ctx, kind, opts);
    },
  };
});
vi.mock("@/agents/ops", () => {
  type Deps = { listClaims: () => Promise<unknown[]> };
  const record = async (fn: string, deps: Deps, args: unknown[]) => h.ops.push({ fn, args, claims: (await deps.listClaims()).length });
  return {
    runOpsCheck: async (deps: Deps) => (await record("runOpsCheck", deps, []), { id: "ops_1", at: "", checks: [], summary: "ok", mode: "mock" }),
    triggerDeployment: async (deps: Deps, target: string, reason: string) => (await record("triggerDeployment", deps, [target, reason]), { id: "dpl_1", url: "u", target, state: "QUEUED", createdAt: "", mode: "mock" }),
    listDeployments: async (deps: Deps) => (await record("listDeployments", deps, []), []),
  };
});
vi.mock("@/integrations", async () => {
  const { stubIntegrations } = await import("./fakes");
  return { createIntegrations: () => stubIntegrations() };
});

import { ConflictError, NotFoundError, ValidationError } from "@/core/errors";
import {
  STATUS_LETTER_LEAD_DAYS,
  createMeridian,
  crmRecordRefs,
  deepMerge,
  describeIntegrations,
  getMeridian,
  hasCommunicatedDecision,
  isMoreTimeNoticeDue,
  isStatusLetterDue,
  needsSlaMonitoring,
  pendingDecisionClock,
  processEnvironment,
  statusUpdateReason,
} from "@/core/runtime";
import { scriptedRail } from "./fakes";
import { loadConfig } from "@/core/config";
import type { ClaimRecord, SlaClock } from "@/core/types";
import { DEMO_SCENARIOS, getScenario } from "@/data/scenarios";

const DAY = 86_400_000;
const T0 = new Date();

/** A service on an isolated data dir with a movable clock. */
function service(opts: Parameters<typeof createMeridian>[0] = {}) {
  let now = T0.getTime();
  const meridian = createMeridian({ now: () => new Date(now), ...opts });
  return {
    meridian,
    travel: (days: number) => (now = T0.getTime() + days * DAY),
    submit: (scenarioId: string, autoAdvance = true) => {
      const s = getScenario(scenarioId);
      if (!s) throw new Error(scenarioId);
      return meridian.submitClaim(s.buildSubmission(T0), { autoAdvance });
    },
  };
}

const review = (id: string) => getScenario(id)?.scriptedReview as HumanReviewInput;

beforeEach(() => {
  h.comms.length = 0;
  h.ops.length = 0;
  h.failCommsFor.clear();
  scriptedRail.status = "posted";
});

describe("createMeridian / getMeridian", () => {
  it("creates isolated instances on fresh temp dirs and deep-merges config overrides", async () => {
    const a = service().meridian;
    const b = service().meridian;
    await a.submitClaim(getScenario("clean-auto")!.buildSubmission(T0), { autoAdvance: false });
    expect(await a.listClaims()).toHaveLength(1);
    expect(await b.listClaims()).toHaveLength(0);

    const merged = deepMerge(loadConfig(), { routing: { autoApproveLimitCents: 100 } });
    expect(merged.routing).toEqual({ ...loadConfig().routing, autoApproveLimitCents: 100 });
    expect(merged.insurer).toEqual(loadConfig().insurer);
  });

  it("applies config overrides to routing (always_human sends even a clean claim to review)", async () => {
    const { submit } = service({ config: { routing: { mode: "always_human" } } });
    const claim = await submit("clean-auto");
    expect(claim.status).toBe("awaiting_human");
    expect(claim.review?.reasons.join(" ")).toMatch(/always_human/);
  });

  it("getMeridian is a process singleton on the configured data dir", async () => {
    const one = getMeridian();
    expect(getMeridian()).toBe(one);
    const claim = await one.submitClaim(getScenario("clean-auto")!.buildSubmission(new Date()), { autoAdvance: false });
    expect(await getMeridian().getClaim(claim.id)).toBeDefined();
    expect(await service().meridian.getClaim(claim.id)).toBeUndefined();
  });

  it("two services on the same data dir share one ledger and one claim lock table", async () => {
    const dir = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "meridian-shared-"));
    const a = createMeridian({ dataDir: dir });
    const b = createMeridian({ dataDir: dir });
    const scenario = getScenario("clean-auto")!;
    const claim = await a.submitClaim(scenario.buildSubmission(new Date()), { autoAdvance: false });
    const [ra, rb] = await Promise.all([a.advance(claim.id), b.advance(claim.id), a.submitClaim(scenario.buildSubmission(new Date())), b.submitClaim(scenario.buildSubmission(new Date()))]);
    expect(ra.status).toBe("closed");
    expect(rb.status).toBe("closed");
    expect(ra.run.trace).toEqual(rb.run.trace);
    expect(await a.verifyLedger()).toMatchObject({ ok: true });
  });
});

describe("claims lifecycle", () => {
  it("validates the FNOL before anything is stored", async () => {
    const { meridian } = service();
    await expect(meridian.submitClaim({ ...getScenario("clean-auto")!.buildSubmission(T0), narrative: "" })).rejects.toBeInstanceOf(ValidationError);
    expect(await meridian.listClaims()).toEqual([]);
    expect(await meridian.listAudit()).toEqual([]);
  });

  it("stores and audits the notification of claim; autoAdvance=false leaves it received", async () => {
    const { meridian, submit } = service();
    const claim = await submit("clean-auto", false);
    expect(claim.status).toBe("received");
    expect(await meridian.getClaim(claim.id)).toEqual(claim);
    const [event] = await meridian.listAudit({ claimId: claim.id });
    expect(event).toMatchObject({
      action: "claim.received",
      category: "workflow",
      actor: { type: "system", id: "orchestrator" },
      regulatoryRefs: ["NAIC MDL-902 §6A", "NAIC MDL-902 §4"],
      detail: { channel: "web", scenario: "clean-auto", notificationAt: claim.submission.receivedAt, jurisdiction: "TX", policyNumberProvided: true },
      ts: T0.toISOString(),
    });
    expect((await meridian.advance(claim.id)).status).toBe("closed");
  });

  it("runs straight-through claims to closure and parks the rest in a deadline-ordered review queue", async () => {
    const { meridian, submit, travel } = service();
    const auto = await submit("clean-auto");
    travel(1);
    const water = await submit("water-damage-home");
    travel(2);
    const renters = await submit("incomplete-renters");
    expect(auto.status).toBe("closed");
    expect(auto.payment).toMatchObject({ amountCents: 268_000, status: "posted" });
    expect(water.status).toBe("awaiting_human");
    expect((await meridian.listClaims()).map((c) => c.id)).toEqual([renters.id, water.id, auto.id]);

    await meridian.recordHumanReview(renters.id, review("incomplete-renters"));
    const queue = await meridian.reviewQueue();
    expect(queue.map((c) => c.status).sort()).toEqual(["awaiting_human", "info_requested"]);
    // CO (calendar days) is due before DE (business days), so water comes first.
    expect(queue.map((c) => c.id)).toEqual([water.id, renters.id]);
  });

  it("ranks a claim whose §7A clock a §7B notice extended by its status-letter clock, not the stale 21-day date", async () => {
    const dir = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "meridian-extended-"));
    const { meridian, submit } = service({ dataDir: dir });
    const water = await submit("water-damage-home");
    const theft = await submit("suspicious-theft");
    expect([water.status, theft.status]).toEqual(["awaiting_human", "awaiting_human"]);
    const { getDatabase } = await import("@/core/db");
    const at = (days: number) => new Date(T0.getTime() + days * DAY).toISOString();
    const clock = (key: SlaClock["key"], dueDays: number, extra: Partial<SlaClock> = {}): SlaClock => ({ key, label: key, regulatoryRef: "NAIC MDL-902", startedAt: at(0), dueAt: at(dueDays), status: "open", ...extra });
    const store = (claim: ClaimRecord, clocks: SlaClock[]) => getDatabase(dir).collection<ClaimRecord>("claims").upsert({ ...claim, compliance: { ...claim.compliance, clocks } });
    // Water's decision clock is due on day 5 but a more-time notice on day 1 extended it; its next §7B letter is due on day 45.
    await store(water, [clock("decision_21d", 5, { extendedAt: at(1) }), clock("status_45d", 45, { cycle: 1 })]);
    // Theft's decision clock is unextended and due on day 20.
    await store(theft, [clock("decision_21d", 20), clock("status_45d", 45, { cycle: 1 })]);
    expect((await meridian.reviewQueue()).map((c) => c.id)).toEqual([theft.id, water.id]);
  });

  it("ranks it by the 21-day date again once a missed §7B status letter voided the extension", async () => {
    const dir = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "meridian-lapsed-"));
    const { meridian, submit, travel } = service({ dataDir: dir });
    const water = await submit("water-damage-home");
    const theft = await submit("suspicious-theft");
    const { getDatabase } = await import("@/core/db");
    const at = (days: number) => new Date(T0.getTime() + days * DAY).toISOString();
    const clock = (key: SlaClock["key"], dueDays: number, extra: Partial<SlaClock> = {}): SlaClock => ({ key, label: key, regulatoryRef: "NAIC MDL-902", startedAt: at(0), dueAt: at(dueDays), status: "open", ...extra });
    const store = (claim: ClaimRecord, clocks: SlaClock[]) => getDatabase(dir).collection<ClaimRecord>("claims").upsert({ ...claim, compliance: { ...claim.compliance, clocks } });
    // Water's decision clock (due day 5) was extended on day 1; its cycle-1 status letter is due on day 45 and never sent.
    await store(water, [clock("decision_21d", 5, { extendedAt: at(1) }), clock("status_45d", 45, { cycle: 1 })]);
    await store(theft, [clock("decision_21d", 20), clock("status_45d", 45, { cycle: 1 })]);
    travel(10);
    expect((await meridian.reviewQueue()).map((c) => c.id)).toEqual([theft.id, water.id]);
    // Day 46: the letter was missed, the extension lapsed, and water's day-5 decision date is the most urgent deadline.
    travel(46);
    expect((await meridian.reviewQueue()).map((c) => c.id)).toEqual([water.id, theft.id]);
  });

  it("recordHumanReview applies HITL semantics and resumes the run", async () => {
    const { meridian, submit } = service();
    await expect(meridian.recordHumanReview("CLM-2026-404404", { reviewer: "a", decision: "approve" })).rejects.toBeInstanceOf(NotFoundError);
    const water = await submit("water-damage-home");
    const done = await meridian.recordHumanReview(water.id, review("water-damage-home"));
    expect(done.status).toBe("closed");
    expect(done.payment?.amountCents).toBe(1_620_000);
    expect(await meridian.listCalibrations()).toHaveLength(1);
    await expect(meridian.recordHumanReview(water.id, { reviewer: "a", decision: "approve" })).rejects.toBeInstanceOf(ConflictError);
    expect((await meridian.listCommunications(water.id)).map((c) => c.kind).sort()).toEqual(["acknowledgment", "decision_acceptance"]);
    expect(await meridian.listCommunications("CLM-0000-000000")).toEqual([]);
  });

  it("seedDemo submits every scenario; reset wipes everything and restarts ids", async () => {
    const { meridian } = service();
    const seeded = await meridian.seedDemo();
    expect(seeded.map((c) => c.submission.scenario)).toEqual(DEMO_SCENARIOS.map((s) => s.id));
    expect(seeded[0].status).toBe("closed");
    expect(seeded.slice(1).every((c) => c.status === "awaiting_human")).toBe(true);
    expect((await meridian.reviewQueue()).length).toBe(4);

    await meridian.reset();
    expect(await meridian.listClaims()).toEqual([]);
    expect(await meridian.verifyLedger()).toMatchObject({ ok: true, count: 0 });
    const again = await meridian.submitClaim(getScenario("clean-auto")!.buildSubmission(T0));
    expect(again.id).toBe(seeded[0].id);
    expect(again.status).toBe("closed");
  });
});

describe("slaSweep (MDL-902 §7B time travel)", () => {
  it("sends a status letter only when the 45-day cycle is due within 3 days, dated as of the sweep", async () => {
    const { meridian, submit } = service();
    await submit("clean-auto");
    const renters = await submit("incomplete-renters");
    await meridian.recordHumanReview(renters.id, review("incomplete-renters"));
    const stored = (await meridian.getClaim(renters.id)) as ClaimRecord;
    expect(stored.compliance.jurisdiction).toBe("DE");
    const due = new Date(stored.compliance.clocks.find((c) => c.key === "status_45d")!.dueAt);

    const early = await meridian.slaSweep(new Date(due.getTime() - (STATUS_LETTER_LEAD_DAYS + 1) * DAY));
    expect(early).toMatchObject({ examined: 1, statusLettersSent: [], breaches: [] });

    const asOf = new Date(due.getTime() - DAY);
    const sweep = await meridian.slaSweep(asOf);
    expect(sweep.asOf).toBe(asOf.toISOString());
    expect(sweep.statusLettersSent).toEqual([{ claimId: renters.id, communicationId: expect.any(String) }]);
    expect(sweep.breaches).toEqual([]);
    expect(h.comms.at(-1)).toMatchObject({ claimId: renters.id, kind: "status_update", at: asOf.toISOString(), step: "human_review" });
    // Plain language with a readable date; the letter itself lists the outstanding items, so the reason does not.
    const asked = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" }).format(T0);
    expect(h.comms.at(-1)?.reason).toBe(`We are still waiting for the information we asked you for on ${asked}. We have not yet received properly executed proofs of loss.`);
    expect(h.comms.at(-1)?.reason).not.toMatch(/\d{4}-\d{2}-\d{2}|Police report number/);

    const after = (await meridian.getClaim(renters.id)) as ClaimRecord;
    const cycles = after.compliance.clocks.filter((c) => c.key === "status_45d");
    expect(cycles.map((c) => [c.cycle, c.status])).toEqual([
      [1, "met"],
      [2, "open"],
    ]);
    const sweepEvent = (await meridian.listAudit()).at(-1);
    expect(sweepEvent).toMatchObject({ action: "compliance.sla_sweep", category: "compliance", actor: { type: "system", id: "cron" }, ts: asOf.toISOString(), detail: { examined: 1, statusLetters: [renters.id] } });

    expect((await meridian.slaSweep(asOf)).statusLettersSent).toEqual([]);
  });

  it("§7B first leg: sends the more-time notice before the 21-day decision deadline, once, and still sends the 45-day letter", async () => {
    const { meridian, submit } = service();
    const water = await submit("water-damage-home");
    const decision = water.compliance.clocks.find((c) => c.key === "decision_21d");
    expect(decision).toMatchObject({ status: "open", startedAt: T0.toISOString() });
    const due = new Date(decision!.dueAt);
    expect(pendingDecisionClock(water)?.key).toBe("decision_21d");
    expect(isMoreTimeNoticeDue(water, new Date(due.getTime() - STATUS_LETTER_LEAD_DAYS * DAY - 1))).toBe(false);
    expect(isMoreTimeNoticeDue(water, new Date(due.getTime() - STATUS_LETTER_LEAD_DAYS * DAY))).toBe(true);

    expect((await meridian.slaSweep(new Date(due.getTime() - (STATUS_LETTER_LEAD_DAYS + 1) * DAY))).statusLettersSent).toEqual([]);
    const asOf = new Date(due.getTime() - 2 * DAY);
    const sweep = await meridian.slaSweep(asOf);
    expect(sweep.statusLettersSent.map((s) => s.claimId)).toEqual([water.id]);
    expect(h.comms.at(-1)).toMatchObject({ kind: "status_update", at: asOf.toISOString(), reason: "Your claim is being reviewed by a claims professional before a decision can be made." });

    const extended = (await meridian.getClaim(water.id)) as ClaimRecord;
    expect(extended.compliance.clocks.find((c) => c.key === "decision_21d")?.extendedAt).toBe(asOf.toISOString());
    expect(pendingDecisionClock(extended)).toBeUndefined();
    // The 21-day deadline passes without a breach, and no second notice goes out.
    const after = await meridian.slaSweep(new Date(due.getTime() + DAY));
    expect(after).toMatchObject({ statusLettersSent: [], breaches: [] });
    // The 45-day letter is still owed on its own date (§7B: 45 days from notification, every 45 days thereafter).
    const cycle1 = extended.compliance.clocks.find((c) => c.key === "status_45d" && c.cycle === 1);
    expect(cycle1?.satisfiedAt).toBeUndefined();
    const day43 = await meridian.slaSweep(new Date(new Date(cycle1!.dueAt).getTime() - DAY));
    expect(day43.statusLettersSent.map((s) => s.claimId)).toEqual([water.id]);
    expect(h.comms.filter((c) => c.kind === "status_update")).toHaveLength(2);
  });

  it("an overdue 21-day decision clock gets one late notice, not one per sweep", async () => {
    const { meridian, submit } = service();
    const water = await submit("water-damage-home");
    const due = new Date(water.compliance.clocks.find((c) => c.key === "decision_21d")!.dueAt);
    const late = await meridian.slaSweep(new Date(due.getTime() + 2 * DAY));
    expect(late.statusLettersSent.map((s) => s.claimId)).toEqual([water.id]);
    expect(late.breaches.map((b) => b.clock)).toEqual(["decision_21d"]);
    expect((await meridian.slaSweep(new Date(due.getTime() + 3 * DAY))).statusLettersSent).toEqual([]);
  });

  it("no more-time notice once a decision is on file or before proofs of loss", async () => {
    const { submit } = service();
    const water = await submit("water-damage-home");
    const decided: ClaimRecord = { ...water, decision: { outcome: "approved", payoutCents: 1, decidedAt: T0.toISOString(), decidedBy: { type: "human", id: "a" } } };
    expect(pendingDecisionClock(decided)).toBeUndefined();
    const theft = await submit("suspicious-theft");
    expect(theft.compliance.clocks.some((c) => c.key === "decision_21d")).toBe(false);
    expect(isMoreTimeNoticeDue(theft, new Date(T0.getTime() + 60 * DAY))).toBe(false);
  });

  it("collects outstanding breaches, still sends the overdue status letter, and skips decided or closed claims", async () => {
    const { meridian, submit } = service();
    const auto = await submit("clean-auto");
    const water = await submit("water-damage-home");
    const lapsed = await submit("lapsed-policy");
    await meridian.recordHumanReview(lapsed.id, review("lapsed-policy"));

    const sweep = await meridian.slaSweep(new Date(T0.getTime() + 50 * DAY));
    expect(sweep.examined).toBe(1);
    expect(sweep.breaches.map((b) => `${b.claimId}:${b.clock}`).sort()).toEqual([`${water.id}:decision_21d`, `${water.id}:status_45d`]);
    expect(sweep.statusLettersSent.map((s) => s.claimId)).toEqual([water.id]);
    const late = ((await meridian.getClaim(water.id)) as ClaimRecord).compliance.clocks.find((c) => c.key === "status_45d" && c.cycle === 1);
    expect(late).toMatchObject({ status: "breached", satisfiedAt: new Date(T0.getTime() + 50 * DAY).toISOString() });
    expect(h.comms.filter((c) => c.kind === "status_update").map((c) => c.claimId)).not.toContain(auto.id);
  });

  it("keeps sweeping when one claim's letter fails, and audits the failure", async () => {
    const { meridian, submit } = service();
    const water = await submit("water-damage-home");
    const theft = await submit("suspicious-theft");
    h.failCommsFor.add(water.id);
    const sweep = await meridian.slaSweep(new Date(T0.getTime() + 44 * DAY));
    expect(sweep.statusLettersSent.map((s) => s.claimId)).toEqual([theft.id]);
    expect((await meridian.listAudit()).at(-1)?.detail.failures).toEqual([{ claimId: water.id, kind: "error", error: "Email provider rejected the message" }]);
  });

  it("a status notation awaiting written delivery is recorded as written_delivery_pending, not an unexpected error", async () => {
    const dir = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "meridian-notation-"));
    const { meridian, submit } = service({ dataDir: dir });
    const water = await submit("water-damage-home");
    const { getDatabase } = await import("@/core/db");
    const stored = (await meridian.getClaim(water.id)) as ClaimRecord;
    // Simulate an earlier sweep that could only file a dated notation (no email on file).
    stored.communications.push({ ...stored.communications[0], id: "com_note_1", kind: "status_update", provider: "claim-file-notation", to: "(no email on file)", mode: "system" });
    await getDatabase(dir).collection<ClaimRecord>("claims").upsert(stored);
    const sweep = await meridian.slaSweep(new Date(T0.getTime() + 44 * DAY));
    expect(sweep.statusLettersSent).toEqual([]);
    expect((await meridian.listAudit()).at(-1)?.detail.failures).toEqual([{ claimId: water.id, kind: "written_delivery_pending", error: expect.stringContaining("awaiting written delivery"), pendingCommunicationId: "com_note_1" }]);
  });

  it("a decision filed only as a claim-file notation is not a communicated decision — the claim stays monitored", async () => {
    const { submit } = service();
    const water = await submit("water-damage-home");
    const letter = { ...water.communications[0], id: "com_dec", kind: "decision_acceptance" as const };
    expect(hasCommunicatedDecision({ ...water, communications: [...water.communications, letter] })).toBe(true);
    const notation = { ...letter, provider: "claim-file-notation", to: "(no email on file)", mode: "system" as const };
    const notified = { ...water, communications: [...water.communications, notation] };
    expect(hasCommunicatedDecision(notified)).toBe(false);
    expect(needsSlaMonitoring(notified)).toBe(true);
    // Nor does a pending §7B notation count as the written more-time notice.
    const statusNote = { ...notation, id: "com_st", kind: "status_update" as const };
    expect(pendingDecisionClock({ ...water, communications: [...water.communications, statusNote] })?.key).toBe("decision_21d");
  });

  it("rejects an invalid as-of date", async () => {
    await expect(service().meridian.slaSweep(new Date("nope"))).rejects.toBeInstanceOf(ValidationError);
  });

  it("status letter reasons stay claimant-appropriate", async () => {
    const { submit } = service();
    const water = await submit("water-damage-home");
    expect(statusUpdateReason(water)).toBe("Your claim is being reviewed by a claims professional before a decision can be made.");
    expect(statusUpdateReason({ ...water, status: "in_progress", compliance: { ...water.compliance, proofOfLossReceivedAt: undefined } })).toBe("We have not yet received properly executed proofs of loss.");
    expect(statusUpdateReason({ ...water, status: "in_progress" })).toBe("Our investigation of your claim is still in progress.");
    expect(statusUpdateReason(water)).not.toMatch(/fraud|limit|score/i);
    const due = new Date(water.compliance.clocks.find((c) => c.key === "status_45d")!.dueAt).getTime();
    expect(isStatusLetterDue(water, new Date(due - STATUS_LETTER_LEAD_DAYS * DAY - 1))).toBe(false);
    expect(isStatusLetterDue(water, new Date(due - STATUS_LETTER_LEAD_DAYS * DAY))).toBe(true);
  });
});

describe("applyPayoutUpdate (Stripe webhook)", () => {
  it("ignores unknown payouts and webhook redeliveries", async () => {
    const { meridian, submit } = service();
    const claim = await submit("clean-auto");
    expect(await meridian.applyPayoutUpdate("obp_unknown", "posted")).toBeUndefined();
    const count = (await meridian.listAudit()).length;
    expect((await meridian.applyPayoutUpdate(claim.payment!.outboundPaymentId, "posted"))?.updatedAt).toBe(claim.updatedAt);
    expect((await meridian.listAudit()).length).toBe(count);
    await expect(meridian.applyPayoutUpdate(claim.payment!.outboundPaymentId, "lost" as never)).rejects.toBeInstanceOf(ValidationError);
  });

  it("a payout still processing holds the claim open (approved, not awaiting a human) until the posted webhook closes it", async () => {
    scriptedRail.status = "processing";
    const { meridian, submit } = service();
    const claim = await submit("clean-auto");
    expect(claim.status).toBe("approved");
    expect(claim.run.steps.find((s) => s.id === "payment")).toMatchObject({ status: "waiting", summary: "Settlement pending — awaiting payout confirmation" });
    expect(claim.run.steps.find((s) => s.id === "compliance_close")?.status).toBe("pending");
    expect(await meridian.reviewQueue()).toEqual([]);
    // Re-polling keeps waiting without new trace entries.
    expect((await meridian.advance(claim.id)).run.trace).toEqual(claim.run.trace);

    const paid = await meridian.applyPayoutUpdate(claim.payment!.outboundPaymentId, "posted");
    expect(paid?.status).toBe("closed");
    expect(paid?.payment?.status).toBe("posted");
    expect(paid?.compliance.attestation).toMatchObject({ passed: true });
    expect(paid?.run.steps.filter((s) => ["payment", "crm_settle", "compliance_close"].includes(s.id)).map((s) => s.status)).toEqual(["completed", "completed", "completed"]);
    expect(paid?.run.trace.filter((t) => t.step === "payment").map((t) => t.status)).toEqual(["waiting", "completed"]);
    // The confirmation goes out once, for the posted payout.
    expect(h.comms.filter((c) => c.kind === "payment_confirmation")).toEqual([expect.objectContaining({ claimId: claim.id, step: "payment" })]);
    const events = await meridian.listAudit({ claimId: claim.id });
    expect(events.find((e) => e.action === "payment.status_changed")).toMatchObject({ actor: { type: "system", id: "stripe-webhook" }, detail: { from: "processing", to: "posted" } });
    expect(events.find((e) => e.action === "step.completed" && e.step === "payment")?.actor).toEqual({ type: "system", id: "stripe-webhook" });

    // Redelivery is a no-op.
    const count = events.length;
    expect((await meridian.applyPayoutUpdate(claim.payment!.outboundPaymentId, "posted"))?.status).toBe("closed");
    expect((await meridian.listAudit({ claimId: claim.id })).length).toBe(count);
  });

  it("a failed payout while settling fails the payment step with the reason; the claim stays approved for re-issue", async () => {
    scriptedRail.status = "processing";
    const { meridian, submit } = service();
    const claim = await submit("clean-auto");
    const failed = await meridian.applyPayoutUpdate(claim.payment!.outboundPaymentId, "failed", "invalid routing number");
    expect(failed?.status).toBe("approved");
    expect(failed?.run.steps.find((s) => s.id === "payment")).toMatchObject({ status: "failed", error: expect.stringContaining("invalid routing number") });
    expect(failed?.compliance.findings.map((f) => f.code)).toEqual(["PAYOUT_FAILED"]);
    expect(failed?.compliance.attestation).toBeUndefined();

    scriptedRail.status = "posted";
    const reissued = await meridian.advance(claim.id);
    expect(reissued.status).toBe("closed");
    expect(reissued.payment).toMatchObject({ attempt: 2, idempotencyKey: `${claim.id}:payout:v2`, status: "posted" });
  });

  it("a return after closure re-opens settlement, invalidates the attestation, and advance() re-issues and re-closes", async () => {
    const { meridian, submit } = service();
    const claim = await submit("clean-auto");
    expect(claim.compliance.attestation).toMatchObject({ passed: true });
    const returned = await meridian.applyPayoutUpdate(claim.payment!.outboundPaymentId, "returned", "account closed");
    expect(returned?.status).toBe("approved");
    expect(returned?.payment).toMatchObject({ status: "returned", failureReason: "account closed" });
    expect(returned?.compliance.attestation).toMatchObject({ passed: false, at: claim.compliance.attestation?.at });
    expect(returned?.compliance.findings.map((f) => [f.code, f.severity])).toEqual([
      ["PAYOUT_RETURNED", "warning"],
      ["PAYOUT_REVERSED_AFTER_CLOSE", "critical"],
    ]);
    expect(returned?.compliance.findings.at(-1)?.ref).toBe("Process Charter CTRL-PAY-AFTER-DECISION");
    const steps = Object.fromEntries((returned?.run.steps ?? []).map((s) => [s.id, s.status]));
    expect(steps).toMatchObject({ payment: "failed", crm_settle: "pending", compliance_close: "pending" });
    const actions = (await meridian.listAudit({ claimId: claim.id })).map((e) => `${e.action}${e.step ? `:${e.step}` : ""}`);
    expect(actions.slice(-5)).toEqual(["payment.status_changed", "step.failed:payment", "step.reopened:crm_settle", "step.reopened:compliance_close", "compliance.attestation_invalidated"]);
    const invalidated = (await meridian.listAudit({ claimId: claim.id })).at(-1);
    expect(invalidated).toMatchObject({ category: "compliance", actor: { type: "system", id: "stripe-webhook" }, detail: { code: "PAYOUT_REVERSED_AFTER_CLOSE", payoutStatus: "returned", reopenedSteps: ["crm_settle", "compliance_close"] } });

    const reissued = await meridian.advance(claim.id);
    expect(reissued.status).toBe("closed");
    expect(reissued.payment).toMatchObject({ attempt: 2, idempotencyKey: `${claim.id}:payout:v2` });
    expect(reissued.run.steps.find((s) => s.id === "compliance_close")).toMatchObject({ status: "completed", attempts: 2 });
    // A late event for the superseded payout is acknowledged (matched) but changes nothing.
    const stale = await meridian.applyPayoutUpdate(claim.payment!.outboundPaymentId, "returned", "duplicate event");
    expect(stale?.updatedAt).toBe(reissued.updatedAt);
  });

  it("stale and impossible transitions never regress a payout", async () => {
    const { meridian, submit } = service();
    const claim = await submit("clean-auto");
    const id = claim.payment!.outboundPaymentId;
    // An out-of-order "processing" event after "posted" is ignored; posted → failed is not a real transition.
    expect((await meridian.applyPayoutUpdate(id, "processing"))?.payment?.status).toBe("posted");
    const bogus = await meridian.applyPayoutUpdate(id, "failed", "invalid routing number");
    expect(bogus?.payment?.status).toBe("posted");
    expect(bogus?.status).toBe("closed");
    expect(bogus?.updatedAt).toBe(claim.updatedAt);
  });
});

describe("governance, CRM, ops, platform", () => {
  it("resolves charter amendments with validation, not-found and conflict checks", async () => {
    const dir = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "meridian-prop-"));
    const meridian = createMeridian({ dataDir: dir, now: () => new Date(T0) });
    const { getDatabase } = await import("@/core/db");
    const proposal: CharterAmendment = { id: "prop_1", createdAt: T0.toISOString(), source: "human_correction", title: "t", description: "d", change: {}, evidenceClaimIds: [], status: "proposed" };
    await getDatabase(dir).collection<CharterAmendment>("amendments").upsert(proposal);

    await expect(meridian.resolveAmendment("prop_x", "accepted", "lee")).rejects.toBeInstanceOf(NotFoundError);
    await expect(meridian.resolveAmendment("prop_1", "maybe" as never, "lee")).rejects.toBeInstanceOf(ValidationError);
    await expect(meridian.resolveAmendment("prop_1", "accepted", "  ")).rejects.toBeInstanceOf(ValidationError);
    expect(await meridian.resolveAmendment("prop_1", "accepted", " lee ")).toMatchObject({ status: "accepted", resolvedBy: "lee", resolvedAt: T0.toISOString() });
    await expect(meridian.resolveAmendment("prop_1", "rejected", "lee")).rejects.toBeInstanceOf(ConflictError);
    expect((await meridian.listAmendments()).map((p) => p.status)).toEqual(["accepted"]);
    expect((await meridian.getCharter()).id).toBe("charter-test");
  });

  it("answers the insight read delegations against the mocked assayer", async () => {
    const { meridian } = service();
    const inForce = await meridian.routingInForce();
    expect(inForce.charterVersion).toBe("1.0.0");
    expect(inForce.effective).toEqual(inForce.operator);
    expect((await meridian.getCharterVersion("1.0.0"))?.id).toBe("charter-test");
    expect(await meridian.getCharterVersion("9.9.9")).toBeUndefined();
    expect(await meridian.cohortStatus()).toMatchObject({ loaded: false });
  });

  it("resolves every linked FSC record through CrmClient.findOne", async () => {
    const { meridian, submit } = service();
    const claim = await submit("clean-auto");
    const records = await meridian.crmRecords(claim.id);
    expect(records.map((r) => [r.sobject, r.id])).toEqual([["Claim", claim.crm.claimId]]);
    await expect(meridian.crmRecords("CLM-2026-404404")).rejects.toBeInstanceOf(NotFoundError);
    expect(
      crmRecordRefs({ accountId: "001A", policyId: "0YTB", claimId: "0ZuC", participantIds: ["P1", "P2"], claimItemIds: ["I1"], claimCoverageIds: ["V1"], paymentSummaryId: "S1", caseId: "500D", warnings: [] }),
    ).toEqual([
      { sobject: "Account", id: "001A" },
      { sobject: "InsurancePolicy", id: "0YTB" },
      { sobject: "Claim", id: "0ZuC" },
      { sobject: "ClaimParticipant", id: "P1" },
      { sobject: "ClaimParticipant", id: "P2" },
      { sobject: "ClaimItem", id: "I1" },
      { sobject: "ClaimCoverage", id: "V1" },
      { sobject: "ClaimPaymentSummary", id: "S1" },
      { sobject: "Case", id: "500D" },
    ]);
  });

  it("delegates ops to the ops agent with a listClaims dependency, validating deploy input", async () => {
    const { meridian, submit } = service();
    await submit("clean-auto");
    await meridian.runOpsCheck();
    await meridian.triggerDeployment("preview", "  demo build  ");
    await meridian.listDeployments();
    expect(h.ops).toEqual([
      { fn: "runOpsCheck", args: [], claims: 1 },
      { fn: "triggerDeployment", args: ["preview", "demo build"], claims: 1 },
      { fn: "listDeployments", args: [], claims: 1 },
    ]);
    await expect(meridian.triggerDeployment("staging" as never, "x")).rejects.toBeInstanceOf(ValidationError);
    await expect(meridian.triggerDeployment("preview", "   ")).rejects.toBeInstanceOf(ValidationError);
  });

  it("reports integration modes and missing env names without ever echoing secret values", async () => {
    const secrets = { STRIPE_SECRET_KEY: "sk_test_SUPERSECRETVALUE", RESEND_API_KEY: "re_TOPSECRETVALUE", SALESFORCE_CLIENT_SECRET: "sf-secret-VALUE", VERCEL_TOKEN: "vercel-TOKEN-VALUE" };
    Object.assign(process.env, secrets);
    try {
      const statuses = await service().meridian.integrationStatus();
      const json = JSON.stringify(statuses);
      for (const value of Object.values(secrets)) expect(json).not.toContain(value);
      const byId = Object.fromEntries(statuses.map((s) => [s.id, s]));
      expect(Object.keys(byId)).toEqual(["anthropic", "stripe", "salesforce", "email", "vercel"]);
      expect(byId.anthropic).toMatchObject({ mode: "simulated", configured: false, missingEnv: ["ANTHROPIC_API_KEY"] });
      expect(byId.email).toMatchObject({ mode: "mock", configured: true, missingEnv: ["MERIDIAN_LIVE_INTEGRATIONS=email"] });
      expect(byId.email.detail).toMatch(/not listed in MERIDIAN_LIVE_INTEGRATIONS/);
      expect(byId.stripe.missingEnv).toEqual([
        "STRIPE_API_VERSION",
        "STRIPE_FINANCIAL_ACCOUNT_ID",
        "STRIPE_DEFAULT_RECIPIENT_ID",
        "STRIPE_DEFAULT_PAYOUT_METHOD_ID",
        "STRIPE_WEBHOOK_SECRET",
        "MERIDIAN_LIVE_INTEGRATIONS=stripe",
      ]);
    } finally {
      for (const name of Object.keys(secrets)) delete process.env[name];
    }
  });

  it("describeIntegrations reflects live adapters and LLM mode", () => {
    const env = processEnvironment({ ANTHROPIC_API_KEY: "k", RESEND_API_KEY: "r", MERIDIAN_LIVE_INTEGRATIONS: "email, Stripe" });
    const statuses = describeIntegrations(loadConfig(), { stripe: "mock", salesforce: "mock", email: "live", vercel: "mock" }, { mode: "llm", model: "claude-test-model" }, env);
    const byId = Object.fromEntries(statuses.map((s) => [s.id, s]));
    expect(byId.anthropic).toMatchObject({ mode: "llm", configured: true, missingEnv: [] });
    expect(byId.anthropic.detail).toContain("claude-test-model");
    expect(byId.email).toMatchObject({ mode: "live", configured: true, missingEnv: [] });
    expect(byId.stripe.missingEnv).not.toContain("MERIDIAN_LIVE_INTEGRATIONS=stripe");
  });

  it("exposes the roster (as a copy), policies, audit filtering and metrics", async () => {
    const { meridian, submit } = service();
    const roster = meridian.agents();
    roster[0].name = "changed";
    expect(meridian.agents()[0].name).toBe("Submission Agent");
    expect((await meridian.policies()).length).toBe(5);

    const auto = await submit("clean-auto");
    const water = await submit("water-damage-home");
    expect((await meridian.listAudit({ claimId: water.id })).every((e) => e.claimId === water.id)).toBe(true);
    expect((await meridian.listAudit({ limit: 2 })).length).toBe(2);

    await meridian.recordHumanReview(water.id, review("water-damage-home"));
    const m = await meridian.metrics();
    expect(m).toMatchObject({ totalClaims: 2, straightThroughRate: 0.5, humanAgreementRate: 0, totalPaidCents: 268_000 + 1_620_000, ledgerOk: true, avgGradeScore: 92 });
    expect(m.byStatus.closed).toBe(2);
    expect(auto.id).not.toBe(water.id);
  });
});
