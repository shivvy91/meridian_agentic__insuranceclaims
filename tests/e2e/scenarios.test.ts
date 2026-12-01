/**
 * End-to-end: every demo scenario through the REAL agents (simulated LLM, mock integrations), played on a clock
 * exactly like `npm run demo`: submit at day 0, apply each scenario's scripted reviews on their days (preliminary
 * requests, then the decision), and run the daily MDL-902 SLA sweep in between. Asserts the BUILD_SPEC §3.4
 * expectations plus the MDL-902 evidence trail.
 *
 * Amounts are read from the claim's own verification result where the expectation is "what the agent computed",
 * so the suite holds when the coverage math changes; literal amounts are the policy math for each scenario.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { getDatabase } from "@/core/db";
import { MDL_902 } from "@/core/regulatory";
import { STATUS_LETTER_LEAD_DAYS, createMeridian, needsSlaMonitoring } from "@/core/runtime";
import type { MeridianService } from "@/core/service";
import type { AuditEvent, ClaimRecord, CommunicationKind, HumanReviewInput, SlaSweepResult } from "@/core/types";
import { DEMO_SCENARIOS, getScenario, reviewSchedule } from "@/data/scenarios";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DAY = 86_400_000;
const T0 = new Date();
const at = (days: number) => new Date(T0.getTime() + days * DAY);
const longDate = (d: Date | string) => new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" }).format(new Date(d));

let meridian: MeridianService;
let dataDir: string;
let clock = T0.getTime();
/** Claim as it stood when the run first paused (before any scripted review). */
const atGate: Record<string, ClaimRecord> = {};
/** Claim at the end of the timeline. */
const final: Record<string, ClaimRecord> = {};
/** Every daily sweep, by day offset. */
const sweeps = new Map<number, SlaSweepResult>();
let horizon = 0;

const letters = (c: ClaimRecord, kind: CommunicationKind) => c.communications.filter((m) => m.kind === kind);
const scripted = (id: string) => getScenario(id)?.scriptedReview as HumanReviewInput;
const claimOf = (id: string) => final[id];

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "meridian-e2e-"));
  meridian = createMeridian({ dataDir, now: () => new Date(clock) });
  const ids: Record<string, string> = {};
  for (const scenario of DEMO_SCENARIOS) {
    const submitted = await meridian.submitClaim(scenario.buildSubmission(T0));
    atGate[scenario.id] = submitted;
    ids[scenario.id] = submitted.id;
  }
  const schedule = DEMO_SCENARIOS.flatMap((s) => reviewSchedule(s).map((r) => ({ scenario: s.id, ...r })));
  const lastReviewDay = Math.max(0, ...schedule.map((r) => r.afterDays));
  for (let day = 0; day <= 120; day++) {
    clock = at(day).getTime();
    for (const r of schedule.filter((x) => x.afterDays === day)) {
      const claim = (await meridian.getClaim(ids[r.scenario])) as ClaimRecord;
      if (claim.status === "awaiting_human" || claim.status === "info_requested") await meridian.recordHumanReview(claim.id, r.review);
    }
    if (day > 0) sweeps.set(day, await meridian.slaSweep());
    horizon = day;
    // Same stopping rule as the demo: every review applied, every open claim has had its first §7B letter.
    const open = (await meridian.listClaims()).filter(needsSlaMonitoring);
    if (day >= lastReviewDay && open.every((c) => c.communications.some((m) => m.kind === "status_update"))) break;
  }
  for (const scenario of DEMO_SCENARIOS) final[scenario.id] = (await meridian.getClaim(ids[scenario.id])) as ClaimRecord;
});

describe("every scenario", () => {
  it.each(DEMO_SCENARIOS.map((s) => [s.id]))("%s is acknowledged under MDL-902 §6A/§6D within the 15-day clock", (id) => {
    const claim = claimOf(id);
    const [ack] = letters(claim, "acknowledgment");
    expect(ack, "acknowledgment letter").toBeDefined();
    expect(ack.regulatoryRefs).toContain(MDL_902.ack);
    expect(ack.bodyText).toContain(claim.id);
    expect(claim.compliance.clocks.find((c) => c.key === "ack_15d")).toMatchObject({ status: "met" });
  });

  it.each(DEMO_SCENARIOS.map((s) => [s.id]))("%s executed the charter in order with audit evidence for every completed step", async (id) => {
    const claim = claimOf(id);
    expect(claim.run.trace[0]?.step).toBe("intake");
    expect(claim.run.steps.every((s) => s.status !== "failed")).toBe(true);
    const events = await meridian.listAudit({ claimId: claim.id });
    for (const step of claim.run.steps.filter((s) => s.status === "completed")) {
      expect(events.some((e: AuditEvent) => e.action === "step.completed" && e.step === step.id), `step.completed for ${step.id}`).toBe(true);
    }
    expect(claim.crm.claimId, "FSC Claim record").toBeDefined();
    expect(claim.grades.some((g) => g.stage === "pre_decision")).toBe(true);
  });

  it("reaches each scenario's expected path", () => {
    const path = (c: ClaimRecord) => {
      if (c.review?.straightThrough) return "straight_through";
      if (c.status === "info_requested") return "info_request";
      const d = c.review?.final?.decision;
      return d === "approve" ? "human_approve" : d === "adjust" ? "human_adjust" : d === "deny" ? "human_deny" : `unexpected:${c.status}`;
    };
    expect(Object.fromEntries(DEMO_SCENARIOS.map((s) => [s.id, path(claimOf(s.id))]))).toEqual(Object.fromEntries(DEMO_SCENARIOS.map((s) => [s.id, s.expectedPath])));
  });

  it("the timeline ran daily sweeps through the last scheduled review", () => {
    expect(horizon).toBeGreaterThanOrEqual(61);
    expect(sweeps.size).toBe(horizon);
  });
});

describe("clean-auto — straight-through", () => {
  it("auto-approves the computed payout ($3,180 − $500 = $2,680.00), pays it, and closes with a passing attestation", () => {
    const claim = claimOf("clean-auto");
    const recommended = claim.verification?.recommendedPayoutCents;
    expect(recommended).toBe(268_000);
    expect(claim.status).toBe("closed");
    expect(claim.review?.straightThrough).toBeDefined();
    expect(claim.decision).toMatchObject({ outcome: "approved", payoutCents: recommended, decidedBy: { type: "system", id: "straight-through-policy" } });
    expect(claim.payment).toMatchObject({ amountCents: recommended, status: "posted", idempotencyKey: `${claim.id}:payout:v1`, attempt: 1, rail: "stripe_global_payouts" });
    expect(letters(claim, "decision_acceptance")).toHaveLength(1);
    expect(letters(claim, "payment_confirmation")).toHaveLength(1);
    expect(claim.compliance.clocks.find((c) => c.key === "decision_21d")).toMatchObject({ status: "met" });
    expect(claim.grades.find((g) => g.stage === "pre_decision")?.routing.decision).toBe("straight_through");
    expect(claim.grades.some((g) => g.stage === "final")).toBe(true);
    expect(claim.compliance.attestation).toMatchObject({ by: "compliance-agent", passed: true });
  });

  it("links the FSC records, including the payment summary", async () => {
    const records = await meridian.crmRecords(claimOf("clean-auto").id);
    const types = new Set(records.map((r) => r.sobject));
    for (const t of ["Account", "InsurancePolicy", "Claim", "ClaimParticipant", "ClaimPaymentSummary"]) expect(types, t).toContain(t);
  });
});

describe("water-damage-home — human adjust", () => {
  it("routes to a human because the computed payout ($18,500 − $1,000 = $17,500) exceeds the straight-through limit", () => {
    const gate = atGate["water-damage-home"];
    expect(gate.status).toBe("awaiting_human");
    expect(gate.verification?.recommendedPayoutCents).toBe(1_750_000);
    expect(gate.grades.at(-1)?.routing.decision).toBe("human_review");
    expect(gate.review?.reasons.length).toBeGreaterThan(0);
  });

  it("pays the adjusted $16,200 — a documented reduction below the recommendation — and closes", () => {
    const claim = claimOf("water-damage-home");
    expect(scripted("water-damage-home").approvedPayoutCents).toBeLessThan(claim.verification?.recommendedPayoutCents ?? 0);
    expect(claim.decision).toMatchObject({ outcome: "approved", payoutCents: 1_620_000, decidedBy: { type: "human", id: "adjuster.lee" } });
    expect(claim.payment).toMatchObject({ amountCents: 1_620_000, status: "posted" });
    expect(claim.status).toBe("closed");
  });

  it("records the disagreement in the Calibration Log and proposes a BETTERMENT_REMOVED charter change", async () => {
    const claim = claimOf("water-damage-home");
    const entry = (await meridian.listCalibrations()).find((d) => d.claimId === claim.id);
    expect(entry).toMatchObject({ agreed: false, reasonCode: "BETTERMENT_REMOVED", humanDecision: { decision: "adjust", payoutCents: 1_620_000 } });
    expect(entry?.proposalId).toBeDefined();
    const proposal = (await meridian.listAmendments()).find((p) => p.id === entry?.proposalId);
    expect(proposal).toMatchObject({ source: "human_correction", status: "proposed" });
    expect(proposal?.evidenceClaimIds).toContain(claim.id);
  });
});

describe("suspicious-theft — documents requested on day 0, §7B letter, Duties After Loss denial on day 61", () => {
  it("raises fraud signals and recommends investigation", () => {
    const v = atGate["suspicious-theft"].verification;
    expect(v?.recommendation).toBe("investigate");
    expect(v?.fraudSignals.length).toBeGreaterThanOrEqual(3);
    expect(v?.fraudScore).toBeGreaterThan(0.25);
    expect(atGate["suspicious-theft"].status).toBe("awaiting_human");
  });

  it("the loss is eight days after policy inception, as the scenario title says", () => {
    expect(getScenario("suspicious-theft")?.title).toBe("Jewelry theft eight days after policy inception");
    const early = atGate["suspicious-theft"].verification?.fraudSignals.find((s) => s.code === "EARLY_LOSS_AFTER_INCEPTION");
    expect(early?.detail).toMatch(/\b8 day/);
  });

  it("asks on day 0 for the police report number, proof of ownership and a sworn proof of loss within 60 days", () => {
    const claim = claimOf("suspicious-theft");
    const [request] = letters(claim, "info_request");
    expect(request.sentAt).toBe(T0.toISOString());
    const items = getScenario("suspicious-theft")?.preliminaryReviews?.[0]?.review.infoRequested ?? [];
    expect(items.join(" ")).toMatch(/police report number/i);
    expect(items.join(" ")).toMatch(/receipts, appraisals or photos/);
    expect(items.join(" ")).toMatch(/sworn proof of loss within 60 days/);
    for (const item of items) expect(request.bodyText).toContain(item);
    expect(claim.review?.history.map((h) => [h.decision, h.decidedAt])).toEqual([
      ["request_info", T0.toISOString()],
      ["deny", at(61).toISOString()],
    ]);
  });

  it("tells Priya, in the acknowledgment and the request, the Duties After Loss 60 days and the date they end, which the day-61 denial comes after", () => {
    const claim = claimOf("suspicious-theft");
    const sixty = `Your policy's Duties After Loss condition gives you 60 days after our request to send us your signed, sworn proof of loss: please send it by ${longDate(at(60))}.`;
    for (const kind of ["acknowledgment", "info_request"] as const) {
      const [letter] = letters(claim, kind);
      expect(letter.sentAt).toBe(T0.toISOString());
      expect(letter.bodyText.replace(/\s+/g, " "), kind).toContain(sixty);
    }
    expect(new Date(claim.decision!.decidedAt).getTime()).toBeGreaterThan(at(60).getTime());
  });

  it("gets its 45-day §7B status letter on time, before the denial, without repeating the item list in the reason", () => {
    const claim = claimOf("suspicious-theft");
    const [status] = letters(claim, "status_update");
    expect(status, "status letter").toBeDefined();
    const cycle1 = claim.compliance.clocks.find((c) => c.key === "status_45d" && c.cycle === 1);
    expect(cycle1).toMatchObject({ status: "met", satisfiedAt: status.sentAt });
    const lead = new Date(cycle1!.dueAt).getTime() - new Date(status.sentAt).getTime();
    expect(lead).toBeGreaterThanOrEqual(0);
    expect(lead).toBeLessThanOrEqual(STATUS_LETTER_LEAD_DAYS * DAY);
    expect(new Date(status.sentAt).getTime()).toBeLessThan(at(61).getTime());
    expect(status.regulatoryRefs).toContain(MDL_902.moreTime);
    expect(status.bodyText).toContain(`We are still waiting for the information we asked you for on ${longDate(T0)}.`);
    const sentOn = [...sweeps].find(([, r]) => r.statusLettersSent.some((s) => s.communicationId === status.id))?.[0];
    expect(sentOn).toBeGreaterThanOrEqual(40);
    expect(sentOn).toBeLessThanOrEqual(45);
  });

  it("denies on day 61 citing Duties After Loss in a written §7A denial, with notes stating what was requested, when, and that nothing came; nothing is paid", () => {
    const claim = claimOf("suspicious-theft");
    const review = scripted("suspicious-theft");
    const provision = review.denialProvision as string;
    expect(provision).toContain("submit a signed, sworn proof of loss within 60 days after our request");
    expect(review.notes).toMatch(/day the claim was reported/);
    expect(review.notes).toMatch(/none of it has been received/);
    expect(claim.decision).toMatchObject({ outcome: "denied", payoutCents: 0, provision, decidedAt: at(61).toISOString() });
    const requestedAt = claim.review?.history.find((h) => h.decision === "request_info")?.decidedAt as string;
    expect(new Date(claim.decision!.decidedAt).getTime() - new Date(requestedAt).getTime()).toBeGreaterThan(60 * DAY);
    expect(claim.payment).toBeUndefined();
    expect(claim.run.steps.find((s) => s.id === "payment")?.status).toBe("skipped");
    const [denial] = letters(claim, "decision_denial");
    expect(denial.sentAt).toBe(at(61).toISOString());
    expect(denial.bodyText).toContain(provision);
    expect(denial.regulatoryRefs).toContain(MDL_902.decision);
    expect(claim.status).toBe("closed");
  });

  it("the duties denial comes after the 60-day window, so the compliance check raises no premature-denial finding", () => {
    const claim = claimOf("suspicious-theft");
    expect(claim.compliance.findings.map((f) => f.code)).toContain("DENIAL_CITES_PROVISION");
    expect(claim.compliance.findings.map((f) => f.code)).not.toContain("DENIAL_BEFORE_DUTY_LAPSED");
    expect(claim.compliance.attestation?.passed).toBe(true);
  });
});

describe("lapsed-policy — deny recommendation confirmed", () => {
  it("finds the policy not in force at the date of loss and recommends denial", () => {
    const v = atGate["lapsed-policy"].verification;
    expect(v?.policyInForceAtLoss).toBe(false);
    expect(v?.recommendation).toBe("deny");
    expect(v?.recommendedPayoutCents).toBe(0);
  });

  it("denies citing the Policy Period provision", () => {
    const claim = claimOf("lapsed-policy");
    expect(claim.decision).toMatchObject({ outcome: "denied", payoutCents: 0 });
    const [denial] = letters(claim, "decision_denial");
    expect(denial.bodyText).toContain("Policy Period and Territory");
    expect(claim.status).toBe("closed");
  });

  it("acknowledges the dealer estimate and photos as the proof of loss, as verification then did, with the 21 days from the notice", () => {
    const claim = claimOf("lapsed-policy");
    const ack = letters(claim, "acknowledgment")[0].bodyText.replace(/\s+/g, " ");
    expect(ack).toContain("The repair estimate and photos you sent with your claim serve as your proof of loss, so you do not need to complete this form unless we ask you for it.");
    expect(ack).toContain("Your repair estimate and photos serve as your proof of loss, so we will tell you in writing within 21 business days of receiving them");
    expect(ack).not.toContain("Complete, sign and return");
    // A Personal Auto Policy: its duties condition fixes no period, so none is stated.
    expect(ack).not.toMatch(/Duties After Loss|60 days/);
    expect(atGate["lapsed-policy"].verification?.proofOfLossComplete).toBe(true);
    expect(claim.compliance.clocks.find((c) => c.key === "decision_21d")?.startedAt).toBe(claim.submission.receivedAt);
  });
});

describe("incomplete-renters — request info, §7B status letters", () => {
  it("resolves the policy by holder email and flags the gaps", () => {
    const gate = atGate["incomplete-renters"];
    expect(gate.intake?.policyNumber).toBe("REN-DE-510066");
    expect(gate.intake?.missingInformation.length).toBeGreaterThan(0);
    expect(gate.compliance.jurisdiction).toBe("DE");
    expect(gate.status).toBe("awaiting_human");
  });

  it("sends an itemized info-request letter (the proof of loss form is linked, not 'enclosed') and stays info_requested", async () => {
    const claim = claimOf("incomplete-renters");
    expect(claim.status).toBe("info_requested");
    expect(claim.decision).toBeUndefined();
    const [request] = letters(claim, "info_request");
    const items = scripted("incomplete-renters").infoRequested ?? [];
    expect(items).toContain("Signed proof of loss form (link provided in this letter)");
    expect(items.join(" ")).not.toMatch(/enclosed/i);
    for (const item of items) expect(request.bodyText).toContain(item);
    // A renters (HO-4) insured asked for the sworn proof of loss is told the 60 days and the date, the same in both letters.
    const sixty = `Your policy's Duties After Loss condition gives you 60 days after our request to send us your signed, sworn proof of loss: please send it by ${longDate(at(60))}.`;
    expect(request.bodyText.replace(/\s+/g, " ")).toContain(sixty);
    expect(letters(claim, "acknowledgment")[0].bodyText.replace(/\s+/g, " ")).toContain(sixty);
    expect(claim.run.steps.find((s) => s.id === "human_review")?.status).toBe("waiting");
    expect((await meridian.reviewQueue()).map((c) => c.id)).toEqual([claim.id]);
  });

  it("the daily sweep sends the §7B status letter once the 45-day cycle is within the lead window", () => {
    const claim = claimOf("incomplete-renters");
    const [status] = letters(claim, "status_update");
    expect(status).toBeDefined();
    const cycle1 = claim.compliance.clocks.find((c) => c.key === "status_45d" && c.cycle === 1);
    const lead = new Date(cycle1!.dueAt).getTime() - new Date(status.sentAt).getTime();
    expect(lead).toBeGreaterThanOrEqual(0);
    expect(lead).toBeLessThanOrEqual(STATUS_LETTER_LEAD_DAYS * DAY);
    expect(status.regulatoryRefs).toContain(MDL_902.moreTime);
    // The sweep the day before sent nothing for this claim, and no sweep found a breach.
    const sentOn = [...sweeps].find(([, r]) => r.statusLettersSent.some((s) => s.communicationId === status.id))?.[0] as number;
    expect(sweeps.get(sentOn - 1)?.statusLettersSent.map((s) => s.claimId)).not.toContain(claim.id);
    expect([...sweeps.values()].flatMap((r) => r.breaches)).toEqual([]);
    expect(claim.compliance.clocks.filter((c) => c.key === "status_45d").map((c) => c.status)).toEqual(["met", "open"]);
  });
});

describe("platform evidence", () => {
  it("dashboard metrics reflect the book", async () => {
    const m = await meridian.metrics();
    expect(m.totalClaims).toBe(5);
    expect(m.totalPaidCents).toBe(claimOf("clean-auto").verification!.recommendedPayoutCents + 1_620_000);
    expect(m.straightThroughRate).toBeCloseTo(1 / 4);
    expect(m.byStatus.closed).toBe(4);
    expect(m.byStatus.info_requested).toBe(1);
    expect(m.ledgerOk).toBe(true);
  });

  it("the hash-chained ledger verifies, and editing one stored event breaks verification", async () => {
    const ok = await meridian.verifyLedger();
    expect(ok.ok).toBe(true);
    expect(ok.count).toBeGreaterThan(50);

    const audit = getDatabase(dataDir).collection<AuditEvent>("audit");
    const victim = (await audit.list()).find((e) => e.action === "review.decided");
    if (!victim) throw new Error("no review.decided event to tamper with");
    await audit.upsert({ ...victim, detail: { ...victim.detail, payoutCents: 9_999_999 } });

    const broken = await meridian.verifyLedger();
    expect(broken.ok).toBe(false);
    expect(broken.brokenAtSeq).toBe(victim.seq);
    expect((await meridian.metrics()).ledgerOk).toBe(false);
  });
});
