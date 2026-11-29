import { describe, expect, it } from "vitest";
import {
  CLAIM_FILE_NOTATION_PROVIDER,
  NO_EMAIL_ON_FILE,
  WrittenDeliveryPendingError,
  acknowledgeStep,
  applyClockEffects,
  decisionNoticeStep,
  resolveRecipient,
  sendCommunication,
  screenOpening,
} from "@/agents/comms";
import type { AgentContext, LlmClient, LlmRequest, LlmResult } from "@/core/agent";
import { loadConfig, type AppConfig } from "@/core/config";
import { getDatabase } from "@/core/db";
import type { EmailSender, Integrations } from "@/core/integrations";
import { createLedger, type AuditLedger } from "@/core/ledger";
import { createLlmClient } from "@/core/llm";
import { createPolicyRepository } from "@/core/policy-repo";
import { MDL_902, initComplianceState, makeClock, markProofOfLoss, profileForState, regulatoryDueAt } from "@/core/regulatory";
import type { AuditEvent, ClaimRecord, IntakeResult, ProcessCharter, StepId } from "@/core/types";
import { SAMPLE_POLICIES } from "@/data/policies";
import { getScenario } from "@/data/scenarios";
import { createOutboxSender, listOutbox } from "@/integrations/email";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DAY = 86_400_000;
const T0 = new Date("2026-11-29T15:00:00.000Z");

const STUB_CHARTER: ProcessCharter = { id: "charter", version: "1.0.0", name: "stub", description: "stub", nodes: [], edges: [], updatedAt: T0.toISOString(), changelog: [] };
const LOSS_TYPES: Record<string, string> = { "clean-auto": "collision", "water-damage-home": "water_damage", "suspicious-theft": "theft", "lapsed-policy": "wind_hail", "incomplete-renters": "theft" };

function claimFor(scenarioId: string, intake: Partial<IntakeResult> = {}): ClaimRecord {
  const s = getScenario(scenarioId)?.buildSubmission(T0);
  if (!s) throw new Error(scenarioId);
  const policy = SAMPLE_POLICIES.find((p) => p.policyNumber === s.policyNumber);
  return {
    id: `CLM-2026-${String(Math.floor(Math.random() * 900_000) + 100_000)}`,
    createdAt: T0.toISOString(),
    updatedAt: T0.toISOString(),
    status: "in_progress",
    submission: s,
    intake: {
      claimant: { name: s.claimantName ?? "Unknown claimant", email: s.claimantEmail, role: "insured" },
      policyNumber: policy?.policyNumber,
      lineOfBusiness: policy?.lineOfBusiness,
      lossDate: s.lossDate,
      lossType: LOSS_TYPES[scenarioId] ?? "other",
      summary: "Summary.",
      damagedItems: [],
      estimatedLossCents: s.estimatedLossCents ?? 0,
      injuriesReported: false,
      missingInformation: [],
      completenessScore: 1,
      confidence: 0.9,
      extractedAt: T0.toISOString(),
      mode: "simulated",
      ...intake,
    },
    grades: [],
    crm: { participantIds: [], claimItemIds: [], claimCoverageIds: [], warnings: [] },
    communications: [],
    compliance: initComplianceState({ notificationAt: s.receivedAt, jurisdiction: policy?.state }),
    run: { charterVersion: "1.0.0", steps: [], trace: [] },
  };
}

interface Harness {
  ctx: AgentContext;
  ledger: AuditLedger;
  events(): Promise<AuditEvent[]>;
}

function harness(claim: ClaimRecord, opts: { at?: Date; step?: StepId; llm?: LlmClient; email?: EmailSender; config?: Partial<AppConfig> } = {}): Harness {
  const db = getDatabase(mkdtempSync(join(tmpdir(), "meridian-comms-test-")));
  const config: AppConfig = { ...loadConfig(), dataDir: db.dataDir, ...opts.config };
  const ledger = createLedger(db);
  const at = opts.at ?? T0;
  const now = () => new Date(at.getTime());
  const unused = () => Promise.reject(new Error("not used in comms tests"));
  const integrations: Integrations = {
    email: opts.email ?? createOutboxSender(db),
    payments: { mode: "mock", provider: "stripe_global_payouts", ensureRecipient: unused, createPayout: unused, getPayout: unused },
    crm: { mode: "mock", describeFields: unused, create: unused, update: unused, upsertByExternalId: unused, findOne: unused, list: unused },
    deploy: { mode: "mock", createDeployment: unused, getDeployment: unused, listDeployments: unused },
  };
  const step = opts.step ?? "acknowledge";
  const ctx: AgentContext = {
    claim,
    step,
    agent: "comms-agent",
    now,
    config,
    db,
    llm: opts.llm ?? createLlmClient(config),
    integrations,
    ledger,
    policies: createPolicyRepository(),
    charter: STUB_CHARTER,
    audit: (input) => ledger.append({ ts: now().toISOString(), claimId: claim.id, step, actor: { type: "agent", id: "comms-agent" }, action: input.action, category: input.category, mode: input.mode, detail: input.detail ?? {}, regulatoryRefs: input.regulatoryRefs }),
  };
  return { ctx, ledger, events: () => ledger.list({ claimId: claim.id }) };
}


function fakeLlm(opening: string): { llm: LlmClient; requests: LlmRequest<unknown>[] } {
  const requests: LlmRequest<unknown>[] = [];
  const llm: LlmClient = {
    mode: "llm",
    async generate<T>(req: LlmRequest<T>): Promise<LlmResult<T>> {
      requests.push(req as LlmRequest<unknown>);
      const data = req.schema.parse({ opening });
      return { data, mode: "llm", model: "claude-test", usage: { inputTokens: 10, outputTokens: 20 }, latencyMs: 5 };
    },
    modelId: async () => "claude-test",
  };
  return { llm, requests };
}

const clock = (claim: ClaimRecord, key: string) => claim.compliance.clocks.find((c) => c.key === key);

describe("sendCommunication — acknowledgment (§6A)", () => {
  it("emails the letter, files the copy, meets the 15-day clock and audits email.sent with refs", async () => {
    const claim = claimFor("clean-auto");
    const h = harness(claim, { at: new Date(T0.getTime() + 3_600_000) });
    const record = await sendCommunication(h.ctx, "acknowledgment");

    expect(record.id).toMatch(/^com_[0-9a-f]{20}$/);
    expect(record).toMatchObject({ claimId: claim.id, kind: "acknowledgment", to: "dana.whitfield@example.com", provider: "outbox", mode: "mock", generatedBy: "simulated" });
    expect(record.regulatoryRefs).toEqual([MDL_902.ack, MDL_902.forms]);
    expect(record.sentAt).toBe(new Date(T0.getTime() + 3_600_000).toISOString());
    expect(record.bodyText).toContain(claim.id);
    expect(record.bodyHtml).toContain("<!doctype html>");
    expect(record.from).toBe(h.ctx.config.email.from);
    expect(claim.communications).toEqual([record]);
    expect(clock(claim, "ack_15d")).toMatchObject({ status: "met", satisfiedAt: record.sentAt });

    const [outboxed] = await listOutbox(h.ctx.db, claim.id);
    expect(outboxed).toMatchObject({ id: record.providerMessageId, subject: record.subject, text: record.bodyText, replyTo: h.ctx.config.insurer.claimsEmail });

    const events = await h.events();
    expect(events.map((e) => e.action)).toEqual(["llm.generate", "email.sent"]);
    const sent = events[1];
    expect(sent).toMatchObject({ category: "communication", mode: "mock", regulatoryRefs: [MDL_902.ack, MDL_902.forms] });
    expect(sent.detail).toMatchObject({ kind: "acknowledgment", communicationId: record.id, provider: "outbox", generatedBy: "simulated" });
    expect(sent.detail.clocks).toEqual([{ key: "ack_15d", change: "satisfied", status: "met", dueAt: clock(claim, "ack_15d")?.dueAt }]);
    expect(JSON.stringify(sent.detail)).not.toContain("Dear ");
    expect(String(sent.detail.to)).toBe("d***@example.com");
    expect(events[0]).toMatchObject({ category: "llm", mode: "simulated", detail: { task: "letter.opening.acknowledgment", fallbackReason: "simulated_mode" } });
  });

  it("records a late acknowledgment as breached when sent after the due date", async () => {
    const claim = claimFor("clean-auto");
    const h = harness(claim, { at: new Date(T0.getTime() + 16 * DAY) });
    await sendCommunication(h.ctx, "acknowledgment");
    const ack = clock(claim, "ack_15d");
    expect(ack?.status).toBe("breached");
    expect(ack?.satisfiedAt).toBe(new Date(T0.getTime() + 16 * DAY).toISOString());
  });

  it("with no email on file, files a dated notation that written delivery is pending — it satisfies no clock (regression: a notation counted as the §6A acknowledgment)", async () => {
    const claim = claimFor("clean-auto", { claimant: { name: "Walk-in Claimant", role: "insured" }, policyNumber: undefined });
    delete claim.submission.claimantEmail;
    delete claim.submission.policyNumber;
    const h = harness(claim);
    const record = await sendCommunication(h.ctx, "acknowledgment");

    expect(record).toMatchObject({ to: NO_EMAIL_ON_FILE, provider: CLAIM_FILE_NOTATION_PROVIDER, mode: "system", sentAt: T0.toISOString() });
    expect(record.providerMessageId).toMatch(/^note_/);
    expect(record.regulatoryRefs).toEqual([MDL_902.ack, MDL_902.forms, MDL_902.fileDocumentation]);
    expect(record.bodyText).toMatch(/mail copies to/i);
    expect(record.bodyText).not.toContain("Reply to this email");
    // Nothing reached the claimant, so the §6A clock stays open.
    expect(clock(claim, "ack_15d")).toMatchObject({ status: "open" });
    expect(clock(claim, "ack_15d")?.satisfiedAt).toBeUndefined();
    expect(await listOutbox(h.ctx.db)).toEqual([]);
    // §4: the notation is still on file and audited, flagged as pending written delivery.
    const notation = (await h.events()).find((e) => e.action === "claim_file.notation");
    expect(notation).toMatchObject({ category: "communication", mode: "system", regulatoryRefs: record.regulatoryRefs, detail: { communicationId: record.id, writtenDeliveryPending: true, clocks: [] } });
    // Staff are told to acknowledge by phone or mail and record it.
    const pending = claim.compliance.findings.find((f) => f.code === "WRITTEN_DELIVERY_PENDING");
    expect(pending).toMatchObject({ severity: "warning", ref: MDL_902.ack });
    expect(pending?.detail).toContain(record.id);
    expect(pending?.detail).toMatch(/by phone or mail and record the date/);
  });

  it("acknowledgeStep reports a notation as written delivery pending, and a retry does not satisfy the clock", async () => {
    const claim = claimFor("clean-auto", { claimant: { name: "Walk-in Claimant", role: "insured" }, policyNumber: undefined });
    delete claim.submission.claimantEmail;
    delete claim.submission.policyNumber;
    const h = harness(claim);
    const first = await acknowledgeStep.run(h.ctx);
    expect(first.summary).toContain("written delivery pending");
    expect(first.summary).not.toContain("ack_15d met");
    await acknowledgeStep.run(h.ctx);
    expect(clock(claim, "ack_15d")?.status).toBe("open");
  });

  it("a decision letter filed as a notation neither satisfies the decision clock nor closes the §7B cycle", async () => {
    const claim = claimFor("clean-auto", { claimant: { name: "Walk-in Claimant", role: "insured" }, policyNumber: undefined });
    delete claim.submission.claimantEmail;
    delete claim.submission.policyNumber;
    markProofOfLoss(claim.compliance, T0.toISOString());
    claim.decision = { outcome: "approved", payoutCents: 100_000, decidedAt: T0.toISOString(), decidedBy: { type: "human", id: "adjuster.lee" } };
    await sendCommunication(harness(claim, { step: "decision_notice" }).ctx, "decision_acceptance");
    expect(clock(claim, "decision_21d")).toMatchObject({ status: "open" });
    expect(clock(claim, "status_45d")).toMatchObject({ status: "open" });
    expect(claim.compliance.findings.find((f) => f.code === "WRITTEN_DELIVERY_PENDING")?.ref).toBe(MDL_902.decision);
  });

  it("refuses to file a second status notation while one is pending, so daily sweeps do not pile up undeliverable copies", async () => {
    const claim = claimFor("clean-auto", { claimant: { name: "Walk-in Claimant", role: "insured" }, policyNumber: undefined });
    delete claim.submission.claimantEmail;
    delete claim.submission.policyNumber;
    const first = await sendCommunication(harness(claim, { at: new Date(T0.getTime() + 43 * DAY) }).ctx, "status_update", { reason: "Investigating." });
    expect(clock(claim, "status_45d")?.status).toBe("open");
    const h = harness(claim, { at: new Date(T0.getTime() + 44 * DAY) });
    await expect(sendCommunication(h.ctx, "status_update", { reason: "Investigating." })).rejects.toBeInstanceOf(WrittenDeliveryPendingError);
    await expect(sendCommunication(h.ctx, "status_update", { reason: "Investigating." })).rejects.toThrow(first.id);
    expect(claim.communications.filter((c) => c.kind === "status_update")).toHaveLength(1);
    expect(await h.events()).toEqual([]);
  });

  it("falls back to the policyholder's email when the FNOL has none", async () => {
    const claim = claimFor("clean-auto", { claimant: { name: "Dana Whitfield", role: "insured" } });
    delete claim.submission.claimantEmail;
    const r = await resolveRecipient(claim, createPolicyRepository());
    expect(r.email).toBe("dana.whitfield@example.com");
    expect(r.policy?.policyNumber).toBe("AUTO-TX-100245");
  });

  it("does not file the letter or move the clock when the provider rejects the send", async () => {
    const claim = claimFor("clean-auto");
    const failing: EmailSender = {
      mode: "live",
      send: async () => {
        throw new Error("Resend rejected the message (HTTP 422 validation_error)");
      },
    };
    const h = harness(claim, { email: failing });
    await expect(sendCommunication(h.ctx, "acknowledgment")).rejects.toThrow(/422/);
    expect(claim.communications).toEqual([]);
    expect(clock(claim, "ack_15d")?.status).toBe("open");
    const failed = (await h.events()).find((e) => e.action === "email.failed");
    expect(failed).toMatchObject({ mode: "live", detail: { kind: "acknowledgment" } });
  });
});

describe("sendCommunication — decision letters (§7A)", () => {
  it("opens the 21-day clock at the decision when proofs of loss were never marked, meets it, and closes the §7B cycle", async () => {
    const claim = claimFor("suspicious-theft");
    claim.decision = { outcome: "denied", payoutCents: 0, provision: "HO-3 Section I — Conditions: Duties After Loss", decidedAt: T0.toISOString(), decidedBy: { type: "human", id: "siu.ortega" } };
    const h = harness(claim, { step: "decision_notice" });
    const letter = await sendCommunication(h.ctx, "decision_denial");
    expect(letter.bodyText).toContain("HO-3 Section I — Conditions: Duties After Loss");
    expect(clock(claim, "decision_21d")).toMatchObject({ status: "met", startedAt: T0.toISOString(), satisfiedAt: T0.toISOString() });
    expect(claim.compliance.clocks.filter((c) => c.key === "status_45d").map((c) => c.status)).toEqual(["not_applicable"]);
    const sent = (await h.events()).find((e) => e.action === "email.sent");
    expect((sent?.detail.clocks as { change: string }[]).map((c) => c.change)).toEqual(["opened", "satisfied", "closed"]);
  });

  it("meets an existing decision clock when sent within 21 days of proofs of loss", async () => {
    const claim = claimFor("clean-auto");
    markProofOfLoss(claim.compliance, new Date(T0.getTime() - 5 * DAY).toISOString());
    claim.decision = { outcome: "approved", payoutCents: 268_000, decidedAt: T0.toISOString(), decidedBy: { type: "system", id: "straight-through-policy" } };
    await sendCommunication(harness(claim).ctx, "decision_acceptance");
    expect(clock(claim, "decision_21d")).toMatchObject({ status: "met", satisfiedAt: T0.toISOString() });
  });

  it("keeps a missed §7B status cycle breached when the decision letter goes out after it (regression: closing erased the miss)", async () => {
    const claim = claimFor("water-damage-home");
    markProofOfLoss(claim.compliance, T0.toISOString());
    claim.decision = { outcome: "approved", payoutCents: 1_620_000, decidedAt: new Date(T0.getTime() + 60 * DAY).toISOString(), decidedBy: { type: "human", id: "adjuster.lee" } };
    const h = harness(claim, { at: new Date(T0.getTime() + 60 * DAY), step: "decision_notice" });
    await sendCommunication(h.ctx, "decision_acceptance");
    const status = claim.compliance.clocks.filter((c) => c.key === "status_45d");
    expect(status.map((c) => [c.cycle, c.status])).toEqual([[1, "breached"]]);
    expect(status[0].satisfiedAt).toBeUndefined();
    const sent = (await h.events()).find((e) => e.action === "email.sent");
    expect(sent?.detail.clocks).toEqual(expect.arrayContaining([expect.objectContaining({ key: "status_45d", change: "breached", status: "breached" })]));
  });

  it("marks the decision clock breached when the letter goes out after 21 days", async () => {
    const claim = claimFor("clean-auto");
    markProofOfLoss(claim.compliance, T0.toISOString());
    claim.decision = { outcome: "approved", payoutCents: 268_000, decidedAt: T0.toISOString(), decidedBy: { type: "system", id: "x" } };
    await sendCommunication(harness(claim, { at: new Date(T0.getTime() + 22 * DAY) }).ctx, "decision_acceptance");
    expect(clock(claim, "decision_21d")?.status).toBe("breached");
  });
});

describe("sendCommunication — status update (§7B) and info request", () => {
  it("satisfies the current 45-day cycle, arms the next one and states when the next letter is due", async () => {
    const claim = claimFor("clean-auto");
    const at = new Date(T0.getTime() + 44 * DAY);
    const letter = await sendCommunication(harness(claim, { at }).ctx, "status_update", { reason: "We are waiting for the body shop's supplemental estimate." });
    const statusClocks = claim.compliance.clocks.filter((c) => c.key === "status_45d");
    expect(statusClocks.map((c) => [c.cycle, c.status])).toEqual([
      [1, "met"],
      [2, "open"],
    ]);
    expect(statusClocks[1].dueAt).toBe(regulatoryDueAt(T0, 90, "calendar").toISOString());
    expect(letter.regulatoryRefs).toEqual([MDL_902.moreTime]);
    expect(letter.bodyText).toContain("We are waiting for the body shop's supplemental estimate.");
    expect(letter.bodyText.replace(/\s+/g, " ")).toContain("no later than February 27, 2027, and at least every 45 days after that");
  });

  it("an info request sent before the 21-day date extends the decision clock (§7B), so a later decision is met", async () => {
    const claim = claimFor("water-damage-home");
    markProofOfLoss(claim.compliance, T0.toISOString());
    const h = harness(claim, { at: new Date(T0.getTime() + 2 * DAY), step: "human_review" });
    const letter = await sendCommunication(h.ctx, "info_request", { infoRequested: ["Plumber's invoice for the failed supply line"] });
    expect(clock(claim, "decision_21d")).toMatchObject({ status: "open", extendedAt: letter.sentAt });
    const sent = (await h.events()).find((e) => e.action === "email.sent");
    expect(sent?.regulatoryRefs).toContain(MDL_902.moreTime);
    expect(sent?.detail.clocks).toEqual([expect.objectContaining({ key: "decision_21d", change: "extended", extendedAt: letter.sentAt })]);

    claim.decision = { outcome: "approved", payoutCents: 1_620_000, decidedAt: new Date(T0.getTime() + 30 * DAY).toISOString(), decidedBy: { type: "human", id: "adjuster.lee" } };
    await sendCommunication(harness(claim, { at: new Date(T0.getTime() + 30 * DAY), step: "decision_notice" }).ctx, "decision_acceptance");
    expect(clock(claim, "decision_21d")).toMatchObject({ status: "met", extendedAt: letter.sentAt });
  });

  it("a status letter sent after the 21-day date does not extend the decision clock", async () => {
    const claim = claimFor("water-damage-home");
    markProofOfLoss(claim.compliance, T0.toISOString());
    await sendCommunication(harness(claim, { at: new Date(T0.getTime() + 25 * DAY) }).ctx, "status_update", { reason: "Investigating." });
    expect(clock(claim, "decision_21d")).toMatchObject({ status: "breached" });
    expect(clock(claim, "decision_21d")?.extendedAt).toBeUndefined();
  });

  it("an early §7B more-time notice extends the decision clock but still owes the 45-day letter, and says so", async () => {
    const claim = claimFor("water-damage-home");
    markProofOfLoss(claim.compliance, T0.toISOString());
    const letter = await sendCommunication(harness(claim, { at: new Date(T0.getTime() + 18 * DAY) }).ctx, "status_update", { reason: "We are waiting for the mitigation company's final invoice." });
    expect(clock(claim, "decision_21d")?.extendedAt).toBe(letter.sentAt);
    expect(claim.compliance.clocks.filter((c) => c.key === "status_45d").map((c) => [c.cycle, c.status])).toEqual([[1, "open"]]);
    // The letter promises the next one by the 45-day date (January 13, 2027), not the 90-day date.
    expect(letter.bodyText.replace(/\s+/g, " ")).toContain("no later than January 13, 2027");
  });

  it("itemizes the requested information without moving any clock", async () => {
    const claim = claimFor("clean-auto");
    const before = structuredClone(claim.compliance.clocks);
    const items = ["Police report number", "Photos of the rear bumper"];
    const letter = await sendCommunication(harness(claim, { step: "human_review" }).ctx, "info_request", { infoRequested: items });
    for (const item of items) expect(letter.bodyText).toContain(item);
    expect(letter.regulatoryRefs).toEqual([MDL_902.forms, MDL_902.moreTime]);
    expect(claim.compliance.clocks).toEqual(before);
  });
});

describe("applyClockEffects", () => {
  it("re-arms under the claim's regulatory profile (business days in KY)", () => {
    const compliance = initComplianceState({ notificationAt: T0.toISOString(), jurisdiction: "KY" });
    const effects = applyClockEffects(compliance, "status_update", T0.toISOString());
    expect(effects.map((e) => e.change)).toEqual(["satisfied", "armed"]);
    expect(effects[1].dueAt).toBe(makeClock("status_45d", T0.toISOString(), profileForState("KY"), 2).dueAt);
    expect(effects[1].dueAt).toBe(regulatoryDueAt(T0, 90, "business").toISOString());
  });

  it("records a deadline that passed before the letter as breached first", () => {
    const compliance = initComplianceState({ notificationAt: T0.toISOString(), jurisdiction: "TX" });
    const effects = applyClockEffects(compliance, "acknowledgment", new Date(T0.getTime() + 50 * DAY).toISOString());
    expect(effects.map((e) => [e.key, e.change, e.status])).toEqual([
      ["ack_15d", "breached", "breached"],
      ["status_45d", "breached", "breached"],
      ["ack_15d", "satisfied", "breached"],
    ]);
  });

  it("has no clock effect for payment confirmations or info requests", () => {
    const compliance = initComplianceState({ notificationAt: T0.toISOString(), jurisdiction: "TX" });
    expect(applyClockEffects(compliance, "payment_confirmation", T0.toISOString())).toEqual([]);
    expect(applyClockEffects(compliance, "info_request", T0.toISOString())).toEqual([]);
  });
});

describe("LLM opening (llm mode)", () => {
  it("asks for a low-effort opening, inserts it into the template and records generatedBy=llm", async () => {
    const opening = "Thank you for letting us know about the collision on Lamar Boulevard — we know this is a hassle, and we are here to help.";
    const { llm, requests } = fakeLlm(opening);
    const claim = claimFor("clean-auto");
    const h = harness(claim, { llm });
    const record = await sendCommunication(h.ctx, "acknowledgment");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ agent: "comms-agent", task: "letter.opening.acknowledgment", effort: "low" });
    expect(requests[0].system).not.toContain(claim.id);
    expect(record.generatedBy).toBe("llm");
    expect(record.bodyText).toContain(opening);
    // The regulatory skeleton is still the code template.
    expect(record.bodyText).toContain("Proof of Loss");
    const event = (await h.events()).find((e) => e.action === "llm.generate");
    expect(event).toMatchObject({ mode: "llm", detail: { model: "claude-test", openingAccepted: true } });
  });

  it("rejects an opening that states amounts or deadlines and uses the template opening", async () => {
    const { llm } = fakeLlm("Good news! We will pay you $2,680 within 3 days.");
    const claim = claimFor("clean-auto");
    claim.decision = { outcome: "approved", payoutCents: 268_000, decidedAt: T0.toISOString(), decidedBy: { type: "system", id: "x" } };
    const h = harness(claim, { llm });
    const record = await sendCommunication(h.ctx, "decision_acceptance");
    expect(record.generatedBy).toBe("simulated");
    expect(record.bodyText).not.toContain("within 3 days");
    expect(record.bodyText).toContain("Good news: we have finished reviewing your claim");
    expect((await h.events()).find((e) => e.action === "llm.generate")?.detail.openingAccepted).toBe(false);
  });

  it("screenOpening enforces the rules", () => {
    expect(screenOpening("We're sorry this happened, and we're here to help you through your claim.")).toBeDefined();
    for (const bad of ["Dear Dana, thanks for writing to us about this.", "Your claim CLM-2026-000001 is being processed now.", "Visit https://example.com for more information today.", "We will decide within 21 days of today, promise.", "<b>Hello</b> there, we received your claim."]) {
      expect(screenOpening(bad)).toBeUndefined();
    }
  });
});

describe("acknowledgeStep", () => {
  it("sends once and is idempotent on retry", async () => {
    const claim = claimFor("clean-auto");
    const h = harness(claim);
    const first = await acknowledgeStep.run(h.ctx);
    expect(first).toMatchObject({ status: "completed", mode: "mock" });
    expect(first.summary).toContain("ack_15d met");
    const second = await acknowledgeStep.run(h.ctx);
    expect(second).toMatchObject({ status: "completed", mode: "system" });
    expect(second.summary).toContain("already on file");
    expect(claim.communications.filter((c) => c.kind === "acknowledgment")).toHaveLength(1);
    expect(acknowledgeStep).toMatchObject({ step: "acknowledge", agent: "comms-agent" });
  });
});

describe("decisionNoticeStep", () => {
  it("fails without a decision", async () => {
    const claim = claimFor("clean-auto");
    const out = await decisionNoticeStep.run(harness(claim, { step: "decision_notice" }).ctx);
    expect(out.status).toBe("failed");
    expect(claim.communications).toEqual([]);
  });

  it("fails a denial without a provision with control CTRL-DENIAL-PROVISION", async () => {
    const claim = claimFor("lapsed-policy");
    claim.decision = { outcome: "denied", payoutCents: 0, provision: "  ", decidedAt: T0.toISOString(), decidedBy: { type: "human", id: "adjuster.lee" } };
    const h = harness(claim, { step: "decision_notice" });
    const out = await decisionNoticeStep.run(h.ctx);
    expect(out.status).toBe("failed");
    expect(out.error).toContain("CTRL-DENIAL-PROVISION");
    expect(out.error).toContain(MDL_902.decision);
    expect(claim.communications).toEqual([]);
    const violation = (await h.events()).find((e) => e.action === "control.violation");
    expect(violation).toMatchObject({ category: "compliance", regulatoryRefs: [MDL_902.decision], detail: { control: "CTRL-DENIAL-PROVISION" } });
  });

  it("sends a written denial citing the provision, once", async () => {
    const provision = "Personal Auto Policy — Policy Period and Territory (loss occurred after the policy expired/lapsed)";
    const claim = claimFor("lapsed-policy");
    claim.decision = { outcome: "denied", payoutCents: 0, provision, decidedAt: T0.toISOString(), decidedBy: { type: "human", id: "adjuster.lee" } };
    const h = harness(claim, { step: "decision_notice" });
    const out = await decisionNoticeStep.run(h.ctx);
    expect(out.status).toBe("completed");
    expect(out.summary).toContain("Policy Period and Territory");
    expect((await decisionNoticeStep.run(h.ctx)).summary).toContain("already on file");
    const denials = claim.communications.filter((c) => c.kind === "decision_denial");
    expect(denials).toHaveLength(1);
    expect(denials[0].bodyText).toContain(provision);
  });

  it("sends a written acceptance for an approval", async () => {
    const claim = claimFor("clean-auto");
    claim.verification = {
      policyFound: true,
      policyInForceAtLoss: true,
      coverageMatched: { code: "COLL", name: "Collision", limitCents: 3_500_000, deductibleCents: 50_000 },
      covered: true,
      exclusionsTriggered: [],
      fraudSignals: [],
      fraudScore: 0,
      documentChecks: [],
      proofOfLossComplete: true,
      recommendedReserveCents: 318_000,
      recommendedPayoutCents: 268_000,
      recommendation: "approve",
      rationale: "",
      confidence: 0.9,
      verifiedAt: T0.toISOString(),
      mode: "simulated",
    };
    claim.decision = { outcome: "approved", payoutCents: 268_000, decidedAt: T0.toISOString(), decidedBy: { type: "system", id: "straight-through-policy" } };
    const out = await decisionNoticeStep.run(harness(claim, { step: "decision_notice" }).ctx);
    expect(out).toMatchObject({ status: "completed", mode: "mock" });
    expect(out.summary).toContain("$2,680.00");
    const [acceptance] = claim.communications;
    expect(acceptance.kind).toBe("decision_acceptance");
    expect(acceptance.bodyText).toContain("Approved payment: $2,680.00");
  });
});
