import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { amountGroundedInSubmission, assessIntake, filterAdditionalGaps, intakeStep, IntakeExtractionSchema, resolvePolicy, screenIntakeSummary } from "@/agents/intake";
import {
  allocateCents,
  classifyLossType,
  detectInjuries,
  extractDamagedItems,
  extractLossAmount,
  extractLossDate,
  extractPoliceReport,
  namesMatch,
  parseMoneyMentions,
  parseNumberWords,
  vagueDateWindow,
  withinOneEdit,
} from "@/agents/intake/extract";
import type { AgentContext, LlmClient, LlmRequest, LlmResult, PolicyRepository } from "@/core/agent";
import { loadConfig } from "@/core/config";
import { getDatabase } from "@/core/db";
import type { Integrations } from "@/core/integrations";
import { createLedger } from "@/core/ledger";
import { createLlmClient } from "@/core/llm";
import { initComplianceState } from "@/core/regulatory";
import type { ClaimRecord, FnolSubmission, ProcessCharter, Policy } from "@/core/types";
import { SAMPLE_POLICIES } from "@/data/policies";
import { DEMO_SCENARIOS, getScenario } from "@/data/scenarios";

/* ───────────────────────────── Minimal AgentContext ───────────────────────────── */

const db = getDatabase(mkdtempSync(join(tmpdir(), "meridian-intake-")));
const ledger = createLedger(db);
const config = loadConfig();

function policyRepo(policies: readonly Policy[] = SAMPLE_POLICIES): PolicyRepository {
  const clone = (p: Policy | undefined) => (p ? structuredClone(p) : undefined);
  return {
    async get(n) {
      return clone(policies.find((p) => p.policyNumber.toUpperCase() === n.trim().toUpperCase()));
    },
    async list() {
      return policies.map((p) => structuredClone(p));
    },
    async findByHolder({ email, name }) {
      const byEmail = email ? policies.find((p) => p.holderEmail.toLowerCase() === email.trim().toLowerCase()) : undefined;
      const byName = name ? policies.find((p) => p.holderName.toLowerCase() === name.trim().toLowerCase()) : undefined;
      return clone(byEmail ?? byName);
    },
  };
}

const unused = (what: string) => (): never => {
  throw new Error(`${what} is not used by the intake agent`);
};
const integrations: Integrations = {
  payments: { mode: "mock", provider: "stripe_global_payouts", ensureRecipient: unused("payments"), createPayout: unused("payments"), getPayout: unused("payments") },
  crm: {
    mode: "mock",
    describeFields: unused("crm"),
    create: unused("crm"),
    update: unused("crm"),
    upsertByExternalId: unused("crm"),
    findOne: unused("crm"),
    list: unused("crm"),
  },
  email: { mode: "mock", send: unused("email") },
  deploy: { mode: "mock", createDeployment: unused("deploy"), getDeployment: unused("deploy"), listDeployments: unused("deploy") },
};

let seq = 0;
function makeClaim(submission: FnolSubmission, now: Date): ClaimRecord {
  seq += 1;
  return {
    id: `CLM-2026-${String(900_000 + seq).padStart(6, "0")}`,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    status: "in_progress",
    submission,
    grades: [],
    crm: { participantIds: [], claimItemIds: [], claimCoverageIds: [], warnings: [] },
    communications: [],
    compliance: initComplianceState({ notificationAt: submission.receivedAt }),
    run: { charterVersion: "1.0.0", steps: [], trace: [] },
  };
}

function makeContext(claim: ClaimRecord, now: Date, llm: LlmClient = createLlmClient(config)): AgentContext {
  const charter: ProcessCharter = { id: "test", version: "1.0.0", name: "Test charter", description: "", nodes: [], edges: [], updatedAt: now.toISOString(), changelog: [] };
  return {
    claim,
    step: "intake",
    agent: "intake-agent",
    now: () => now,
    config,
    db,
    llm,
    integrations,
    ledger,
    policies: policyRepo(),
    charter: charter,
    audit: (input) => ledger.append({ ...input, detail: input.detail ?? {}, claimId: claim.id, actor: { type: "agent", id: "intake-agent" }, step: "intake" }),
  };
}

/** An "llm"-mode client that returns scripted output (validated against the request schema). */
function scriptedLlm(script: (task: string) => unknown): LlmClient {
  return {
    mode: "llm",
    async generate<T>(req: LlmRequest<T>): Promise<LlmResult<T>> {
      return { data: req.schema.parse(script(req.task)), mode: "llm", model: "test-model", latencyMs: 1 };
    },
    async modelId() {
      return "test-model";
    },
  };
}

async function runIntake(scenarioId: string, llm?: LlmClient, now = new Date()) {
  const scenario = getScenario(scenarioId);
  if (!scenario) throw new Error(`unknown scenario ${scenarioId}`);
  const claim = makeClaim(scenario.buildSubmission(now), now);
  const ctx = makeContext(claim, now, llm);
  const outcome = await intakeStep.run(ctx);
  return { claim: ctx.claim, outcome, intake: ctx.claim.intake! };
}

/* ───────────────────────────── Extraction engine ───────────────────────────── */

describe("money extraction", () => {
  it("reads plain, comma-grouped, hedged and suffixed amounts as integer cents", () => {
    expect(extractLossAmount("Body shop estimate from Lamar Collision is $3,180.")).toEqual({ cents: 318_000, approximate: false });
    expect(extractLossAmount("Their preliminary estimate is about $18,500.")).toEqual({ cents: 1_850_000, approximate: true });
    expect(extractLossAmount("I think it's worth around $24,000.")).toEqual({ cents: 2_400_000, approximate: true });
    expect(extractLossAmount("Repairs quoted at $2.5k")?.cents).toBe(250_000);
    expect(extractLossAmount("roughly 1,200 dollars of damage")?.cents).toBe(120_000);
    expect(extractLossAmount("Invoice total $1,234.56")?.cents).toBe(123_456);
  });

  it("ignores deductible/towing figures and prefers the stated loss figure", () => {
    expect(extractLossAmount("My deductible is $500 and the repair estimate is $2,000.")?.cents).toBe(200_000);
    expect(extractLossAmount("Towing was $150.")).toBeUndefined();
    expect(parseMoneyMentions("Deductible $1,000")[0]?.context).toBe("excluded");
  });

  it("returns undefined when no amount is stated", () => {
    expect(extractLossAmount("My laptop bag was stolen from my car outside my apartment sometime last week.")).toBeUndefined();
  });

  it("reads amounts written in words and bare k shorthand in a cost sentence (eval: amount-in-words, 1.2k)", () => {
    expect(extractLossAmount("The glass and paint company quoted eighteen hundred dollars for everything.")).toEqual({ cents: 180_000, approximate: false });
    expect(extractLossAmount("The shop says it's about 1.2k to fix both.")).toEqual({ cents: 120_000, approximate: true });
    expect(extractLossAmount("They want two thousand five hundred dollars to replace it")?.cents).toBe(250_000);
    expect(extractLossAmount("roughly twenty-five hundred bucks")?.cents).toBe(250_000);
    expect(extractLossAmount("the repair is five grand")?.cents).toBe(500_000);
    expect(extractLossAmount("a thousand dollars of damage")?.cents).toBe(100_000);
    expect([parseNumberWords("eighteen hundred"), parseNumberWords("one hundred and twenty"), parseNumberWords("seventeen"), parseNumberWords("banana")]).toEqual([1800, 120, 17, Number.NaN]);
    // Not money: shorthand outside a cost sentence, distances, or number words without a currency word.
    expect(extractLossAmount("The car has 40k miles on it.")).toBeUndefined();
    expect(extractLossAmount("I ran a 5k this morning and came back to find it stolen.")).toBeUndefined();
    expect(extractLossAmount("They took two rings and a watch.")).toBeUndefined();
    expect(extractLossAmount("The estimate is $2.5k")?.cents).toBe(250_000); // no double count with the $ form
    expect(parseMoneyMentions("Repairs: $1,200 and the deductible is five hundred dollars").map((m) => [m.cents, m.context])).toEqual([
      [120_000, "loss"],
      [50_000, "excluded"],
    ]);
  });
});

describe("loss type classification", () => {
  it("classifies every demo narrative by proximate cause", () => {
    const expected: Record<string, string> = {
      "clean-auto": "collision",
      "water-damage-home": "water_damage",
      "suspicious-theft": "theft",
      "lapsed-policy": "wind_hail",
      "incomplete-renters": "theft",
    };
    for (const s of DEMO_SCENARIOS) expect(classifyLossType(s.buildSubmission().narrative), s.id).toBe(expected[s.id]);
  });

  it("treats glass as residual and ignores neutral phrases", () => {
    expect(classifyLossType("Hail cracked my windshield")).toBe("wind_hail");
    expect(classifyLossType("A rock chipped the windshield on I-35")).toBe("glass");
    expect(classifyLossType("Someone spray-painted graffiti on the garage door")).toBe("vandalism");
    expect(classifyLossType("Kitchen fire spread smoke through the house")).toBe("fire");
    expect(classifyLossType("I was T-boned at an intersection; the fire department came")).toBe("collision");
    expect(classifyLossType("Something happened to my stuff")).toBe("other");
  });

  it("understands Spanish loss vocabulary, with or without accents (eval: language:es)", () => {
    expect(classifyLossType("Un camión me chocó por detrás en el semáforo de la avenida Lamar. Se dañaron la defensa trasera y la cajuela.")).toBe("collision");
    expect(classifyLossType("Anoche alguien entró a mi apartamento mientras dormía y se robó mi laptop y unos audífonos.")).toBe("theft");
    expect(classifyLossType("Hubo una inundacion en el sotano")).toBe("water_damage");
    expect(classifyLossType("Un incendio en la cocina; llegaron los bomberos")).toBe("fire");
    expect(classifyLossType("El granizo abolló el cofre")).toBe("wind_hail");
    expect(classifyLossType("Vandalismo: rayaron todo el carro")).toBe("vandalism");
    expect(classifyLossType("Una piedra rompió el parabrisas")).toBe("glass");
  });

  it("tolerates single-letter typos of distinctive cue words, without re-reading correct English words (eval: typo)", () => {
    expect(classifyLossType("Some guy rear-endded me at a stop lite on Lamar. My bumpr and trunck are crushd.")).toBe("collision");
    expect(classifyLossType("My bike was stolne from the garage")).toBe("theft");
    expect(classifyLossType("the car was vandalised overnight")).toBe("vandalism");
    expect(classifyLossType("A tree limb fell and crushed the roof of my car")).toBe("wind_hail"); // "crushed" is not a typo of "crashed"
    expect(classifyLossType("The transmission failed; the dealer says it is a mechanical failure.")).toBe("other");
    expect([withinOneEdit("rear-endded", "rear-ended"), withinOneEdit("stolne", "stolen"), withinOneEdit("colision", "collision"), withinOneEdit("crushed", "crashed")]).toEqual([true, true, true, true]);
    expect([withinOneEdit("stolen", "swollen"), withinOneEdit("theft", "their")]).toEqual([false, false]);
  });

  it("reads storm surge as water (flood), not wind", () => {
    expect(classifyLossType("Storm surge from the tropical storm pushed water into our ground floor.")).toBe("water_damage");
    expect(classifyLossType("A strong windstorm on Sunday blew down part of our backyard fence.")).toBe("wind_hail");
  });
});

describe("police report, injuries, dates, items", () => {
  it("extracts report numbers and explicit non-reports", () => {
    expect(extractPoliceReport("APD officer took a report, number APD-26-118842. Body shop estimate is $3,180.")).toEqual({ status: "filed", number: "APD-26-118842" });
    expect(extractPoliceReport("Police case #2026-55102 was opened.")).toEqual({ status: "filed", number: "2026-55102" });
    expect(extractPoliceReport("There was no sign of forced entry. I haven't called the police yet.").status).toBe("not_filed");
    expect(extractPoliceReport("My laptop was stolen.").status).toBe("not_mentioned");
  });

  it("detects injuries with negation handling", () => {
    expect(detectInjuries("Rear bumper damaged. No injuries.")).toBe(false);
    expect(detectInjuries("Nobody was hurt.")).toBe(false);
    expect(detectInjuries("My passenger was taken by ambulance with whiplash.")).toBe(true);
    expect(detectInjuries("I hurt my neck in the crash.")).toBe(true);
  });

  it("resolves precise relative dates against notification and treats vague phrases as missing", () => {
    const receivedAt = "2026-11-25T15:00:00.000Z"; // a Wednesday
    expect(extractLossDate("It happened yesterday.", receivedAt).date).toBe("2026-11-24T12:00:00.000Z");
    expect(extractLossDate("Pipe burst overnight and we found it this morning.", receivedAt).date).toBe("2026-11-24T12:00:00.000Z");
    expect(extractLossDate("Hailstorm on Tuesday dented the hood.", receivedAt).date).toBe("2026-11-24T12:00:00.000Z");
    expect(extractLossDate("On Wednesday a tree fell.", receivedAt).date).toBe("2026-11-18T12:00:00.000Z");
    expect(extractLossDate("The loss was on 2026-11-20.", receivedAt).date).toBe("2026-11-20T12:00:00.000Z");
    expect(extractLossDate("Break-in on Nov 3rd.", receivedAt).date).toBe("2026-11-03T12:00:00.000Z");
    expect(extractLossDate("I bought it on 3/2/2024 and it broke three days ago.", receivedAt).date).toBe("2026-11-22T12:00:00.000Z");
    // Updated: vague phrases now also carry the (generous) window of candidate days, used to settle in-force.
    expect(extractLossDate("Stolen sometime last week.", receivedAt)).toEqual({ vague: true, evidence: "sometime last week", window: { from: "2026-11-11", to: "2026-11-25" } });
    expect(extractLossDate("No idea.", receivedAt)).toEqual({ vague: false });
    expect(extractLossDate("It happened a while ago.", receivedAt)).toEqual({ vague: true, evidence: "a while ago" });
  });

  it("bounds vague time frames by the day the claim was received", () => {
    expect(vagueDateWindow("last weekend", "2026-11-25")).toEqual({ from: "2026-11-16", to: "2026-11-25" });
    expect(vagueDateWindow("a few weeks ago", "2026-11-25")).toEqual({ from: "2026-10-14", to: "2026-11-25" });
    expect(vagueDateWindow("last month", "2026-11-25")).toEqual({ from: "2026-09-24", to: "2026-11-25" });
    expect(vagueDateWindow("last year", "2026-11-25")).toEqual({ from: "2025-01-01", to: "2025-12-31" });
    expect(vagueDateWindow("recently", "2026-11-25")).toBeUndefined();
    expect(vagueDateWindow("sometime", "2026-11-25")).toBeUndefined();
  });

  it("extracts damaged items as noun phrases with categories", () => {
    const clean = getScenario("clean-auto")!.buildSubmission().narrative;
    expect(extractDamagedItems(clean, "auto").map((i) => i.description)).toEqual(["Rear bumper", "Trunk lid", "Both tail lights"]);
    const theft = getScenario("suspicious-theft")!.buildSubmission().narrative;
    expect(extractDamagedItems(theft, "homeowners")).toEqual([
      { description: "Diamond tennis bracelet", category: "jewelry" },
      { description: "Two rings", category: "jewelry" },
      { description: "Cartier watch", category: "jewelry" },
    ]);
    const water = getScenario("water-damage-home")!.buildSubmission().narrative;
    expect(extractDamagedItems(water, "homeowners").map((i) => `${i.description}:${i.category}`)).toEqual([
      "Kitchen cabinets:dwelling",
      "Hardwood floor:dwelling",
      "Finished basement ceiling:dwelling",
    ]);
    const hail = getScenario("lapsed-policy")!.buildSubmission().narrative;
    expect(extractDamagedItems(hail, "auto").map((i) => `${i.description}:${i.category}`)).toEqual(["Hood:vehicle", "Roof:vehicle", "Tailgate:vehicle", "Windshield:vehicle"]);
    const renters = getScenario("incomplete-renters")!.buildSubmission().narrative;
    expect(extractDamagedItems(renters, "renters").map((i) => i.description)).toEqual(["Laptop bag", "MacBook Pro", "Headphones"]);
  });

  it("allocates integer cents that always sum to the total", () => {
    expect(allocateCents(318_000, [0, 0, 0])).toEqual([106_000, 106_000, 106_000]);
    expect(allocateCents(100, [0, 0, 0])).toEqual([34, 33, 33]);
    expect(allocateCents(1_000, [1, 3])).toEqual([250, 750]);
    expect(allocateCents(0, [5])).toEqual([0]);
    expect(allocateCents(500, [])).toEqual([]);
  });

  it("matches names across accents and initials", () => {
    expect(namesMatch("Tomas Okafor", "Tomás Okafor")).toBe(true);
    expect(namesMatch("D. Whitfield", "Dana Whitfield")).toBe(true);
    expect(namesMatch("Dana Smith", "Dana Whitfield")).toBe(false);
  });
});

/* ───────────────────────────── Checklist & policy resolution ───────────────────────────── */

describe("assessIntake / resolvePolicy", () => {
  it("resolves by number first, then by holder email, else none", async () => {
    const repo = policyRepo();
    expect((await resolvePolicy(repo, { formNumber: "auto-tx-100245" })).method).toBe("number");
    expect((await resolvePolicy(repo, { narrativeNumber: "HO3-CO-220931" })).method).toBe("narrative_number");
    const byEmail = await resolvePolicy(repo, { email: "tomas.okafor@example.com", name: "Tomás Okafor" });
    expect(byEmail).toMatchObject({ method: "holder_email", policy: { policyNumber: "REN-DE-510066" } });
    const bad = await resolvePolicy(repo, { formNumber: "NOPE-XX-000000", email: "dana.whitfield@example.com" });
    expect(bad).toMatchObject({ method: "holder_email", providedNumber: "NOPE-XX-000000" });
    expect((await resolvePolicy(repo, { name: "Nobody Atall" })).method).toBe("none");
  });

  it("lists concrete, loss-type-specific gaps", () => {
    const submission: FnolSubmission = { channel: "web", receivedAt: "2026-11-25T15:00:00.000Z", narrative: "Laptop stolen.", attachments: [] };
    const a = assessIntake({ submission, resolution: { method: "none" }, lossType: "theft", estimatedLossCents: 0, hasContact: false });
    expect(a.missingInformation).toEqual([
      "Policy number, or the name and address shown on the policy",
      "Date of loss — the exact date and approximate time the loss occurred",
      "Estimated amount of the loss (repair estimate, invoice, or replacement cost)",
      "A phone number or email address where we can reach you",
      "Police report number (theft and vandalism losses must be reported to the police)",
      "Proof of ownership for the stolen items (receipts, photos, serial numbers, or appraisals)",
      "Signed proof of loss form",
    ]);
    expect(a.satisfied).toBe(0);
    const collision = assessIntake({
      submission: { ...submission, attachments: [{ name: "a.jpg", kind: "photo" }] },
      resolution: { method: "number" },
      lossDate: "2026-11-24T12:00:00.000Z",
      lossType: "collision",
      estimatedLossCents: 10_000,
      hasContact: true,
    });
    expect(collision.missingInformation).toEqual(["A written repair estimate or invoice", "Signed proof of loss form"]);
  });

  it("drops LLM gaps that duplicate the deterministic checklist", () => {
    expect(filterAdditionalGaps(["Exact loss date", "Name and contact details of the other driver's insurer", "  ", "Photos of the scene", "Who was driving the vehicle?"])).toEqual([
      "Name and contact details of the other driver's insurer",
      "Who was driving the vehicle?",
    ]);
  });
});

/* ───────────────────────────── intakeStep over every demo scenario ───────────────────────────── */

describe("intakeStep (simulated) — demo scenarios", () => {
  it("clean-auto: complete file, form fields win, TX jurisdiction", async () => {
    const { intake, outcome, claim } = await runIntake("clean-auto");
    expect(outcome).toMatchObject({ status: "completed", mode: "simulated" });
    expect(intake).toMatchObject({
      policyNumber: "AUTO-TX-100245",
      lineOfBusiness: "auto",
      lossType: "collision",
      estimatedLossCents: 318_000,
      injuriesReported: false,
      policeReportNumber: "APD-26-118842",
      lossLocation: "S Lamar Blvd & W Riverside Dr, Austin, TX",
      missingInformation: [],
      completenessScore: 1,
      mode: "simulated",
    });
    expect(intake.claimant).toMatchObject({ name: "Dana Whitfield", email: "dana.whitfield@example.com", role: "insured" });
    expect(intake.lossDate).toBe(claim.submission.lossDate);
    expect(intake.damagedItems.map((i) => i.description)).toEqual(["Rear bumper", "Trunk lid", "Both tail lights"]);
    expect(intake.damagedItems.reduce((s, i) => s + i.estimatedCents, 0)).toBe(318_000);
    expect(intake.confidence).toBeGreaterThanOrEqual(0.9);
    expect(intake.summary).toContain("Collision loss reported");
    expect(claim.compliance.jurisdiction).toBe("TX");
  });

  it("water-damage-home: dwelling items, about $18,500 from the form", async () => {
    const { intake, claim } = await runIntake("water-damage-home");
    expect(intake).toMatchObject({ policyNumber: "HO3-CO-220931", lineOfBusiness: "homeowners", lossType: "water_damage", estimatedLossCents: 1_850_000, missingInformation: [] });
    expect(intake.damagedItems.every((i) => i.category === "dwelling")).toBe(true);
    expect(claim.compliance.jurisdiction).toBe("CO");
  });

  it("suspicious-theft: jewelry items, police report and ownership gaps", async () => {
    const { intake } = await runIntake("suspicious-theft");
    expect(intake).toMatchObject({ policyNumber: "HO3-FL-330178", lossType: "theft", estimatedLossCents: 2_400_000 });
    expect(intake.policeReportNumber).toBeUndefined();
    expect(intake.damagedItems.map((i) => i.category)).toEqual(["jewelry", "jewelry", "jewelry"]);
    expect(intake.missingInformation).toEqual([
      "Police report number (theft and vandalism losses must be reported to the police)",
      "Proof of ownership for the stolen items (receipts, photos, serial numbers, or appraisals)",
      "Signed proof of loss form",
    ]);
    expect(intake.completenessScore).toBeLessThan(0.6);
  });

  it("lapsed-policy: wind/hail with estimate + photos counts as complete", async () => {
    const { intake, claim } = await runIntake("lapsed-policy");
    expect(intake).toMatchObject({ policyNumber: "AUTO-KY-410552", lossType: "wind_hail", estimatedLossCents: 640_000, missingInformation: [] });
    expect(claim.compliance).toMatchObject({ jurisdiction: "KY", profileId: "KY-806-KAR-12-095" });
  });

  it("incomplete-renters: resolves REN-DE-510066 by email; flags missing loss date and policy number", async () => {
    const { intake, claim, outcome } = await runIntake("incomplete-renters");
    expect(intake).toMatchObject({ policyNumber: "REN-DE-510066", lineOfBusiness: "renters", lossType: "theft", estimatedLossCents: 0 });
    expect(intake.lossDate).toBeUndefined();
    expect(intake.missingInformation.some((m) => /^Policy number/.test(m) && /email address/.test(m))).toBe(true);
    expect(intake.missingInformation.some((m) => /^Date of loss/.test(m) && m.includes('"sometime last week"'))).toBe(true);
    expect(intake.missingInformation.some((m) => /Police report/.test(m))).toBe(true);
    expect(intake.completenessScore).toBeLessThan(0.6);
    expect(intake.lossLocation).toBe("Near the insured premises (Apt 4B, 210 Market St, Wilmington, DE 19801)");
    expect(intake.damagedItems.map((i) => i.description)).toEqual(["Laptop bag", "MacBook Pro", "Headphones"]);
    // Delaware counts §6A days as business days — the open clocks are re-based onto that profile.
    expect(claim.compliance).toMatchObject({ jurisdiction: "DE", profileId: "DE-18-902" });
    expect(claim.compliance.clocks.find((c) => c.key === "ack_15d")?.label).toContain("business days");
    expect(outcome.summary).toContain("by policyholder email");
  });

  it("audits the LLM call and the policy resolution", async () => {
    const { claim } = await runIntake("clean-auto");
    const events = await ledger.list({ claimId: claim.id });
    expect(events.map((e) => e.action)).toEqual(["llm.generate", "policy.resolved", "compliance.jurisdiction.resolved", "intake.extracted"]);
    expect(events[0]).toMatchObject({ category: "llm", mode: "simulated", detail: { task: "fnol.extract", fallbackReason: "simulated_mode" } });
    expect((await ledger.verify()).ok).toBe(true);
  });

  it("is deterministic across re-runs", async () => {
    const now = new Date();
    const a = (await runIntake("water-damage-home", undefined, now)).intake;
    const b = (await runIntake("water-damage-home", undefined, now)).intake;
    expect({ ...a, extractedAt: "" }).toEqual({ ...b, extractedAt: "" });
  });
});

/* ───────────────────────────── LLM-mode merge ───────────────────────────── */

describe("intakeStep (llm) — merge precedence and clamping", () => {
  const llmOutput = {
    claimantName: "D. Whitfield",
    claimantEmail: "not-an-email",
    claimantPhone: "",
    policyNumber: "AUTO-TX-999999",
    lossDate: "2026-01-01",
    lossDateEvidence: "",
    lossType: "collision",
    lossLocation: "Somewhere else",
    summary: "Insured's Accord was rear-ended while stopped at a light; rear bumper, trunk lid and tail lights damaged.",
    damagedItems: [
      { description: "Rear bumper", category: "vehicle", estimatedCents: 200_000 },
      { description: "rear bumper", category: "vehicle", estimatedCents: 5 },
      { description: "Trunk lid", category: "vehicle", estimatedCents: 200_000 },
    ],
    estimatedLossCents: 999_999_999_999,
    estimateIsApproximate: false,
    injuriesReported: false,
    policeReportNumber: "apd-26-118842",
    policeReportStatus: "filed",
    additionalGaps: ["Date of loss", "Confirm who was driving the vehicle"],
    confidence: 7,
  };

  it("keeps structured FNOL fields, sanitizes model output, and reallocates items to the claimed total", async () => {
    const { intake, outcome } = await runIntake("clean-auto", scriptedLlm(() => IntakeExtractionSchema.parse(llmOutput)));
    expect(outcome.mode).toBe("llm");
    expect(intake.mode).toBe("llm");
    expect(intake.claimant).toMatchObject({ name: "Dana Whitfield", email: "dana.whitfield@example.com", role: "insured" });
    expect(intake.policyNumber).toBe("AUTO-TX-100245");
    expect(intake.lossLocation).toBe("S Lamar Blvd & W Riverside Dr, Austin, TX");
    expect(intake.estimatedLossCents).toBe(318_000);
    expect(intake.policeReportNumber).toBe("APD-26-118842");
    expect(intake.summary).toBe(llmOutput.summary);
    expect(intake.damagedItems).toEqual([
      { description: "Rear bumper", category: "vehicle", estimatedCents: 159_000 },
      { description: "Trunk lid", category: "vehicle", estimatedCents: 159_000 },
    ]);
    expect(intake.missingInformation).toEqual(["Confirm who was driving the vehicle"]);
    expect(intake.confidence).toBeLessThanOrEqual(1);
    expect(intake.confidence).toBeGreaterThan(0);
  });

  it("uses model values when the form is silent, and backfills empty model fields deterministically", async () => {
    const now = new Date();
    const submission: FnolSubmission = {
      channel: "email",
      receivedAt: now.toISOString(),
      narrative: "Hi, this is Marcus Ellery. A pipe burst in the basement yesterday and the drywall is soaked. Estimate is $4,200.",
    };
    const claim = makeClaim(submission, now);
    const ctx = makeContext(
      claim,
      now,
      scriptedLlm(() => ({
        ...llmOutput,
        claimantName: "Marcus Ellery",
        claimantEmail: "",
        policyNumber: "",
        lossDate: "",
        lossType: "water_damage",
        lossLocation: "",
        damagedItems: [],
        estimatedLossCents: 0,
        policeReportNumber: "",
        policeReportStatus: "not_mentioned",
        additionalGaps: [],
        confidence: 0.9,
      })),
    );
    await intakeStep.run(ctx);
    const intake = ctx.claim.intake!;
    expect(intake.policyNumber).toBe("HO3-CO-220931"); // resolved by holder name
    expect(intake.lossType).toBe("water_damage");
    expect(intake.estimatedLossCents).toBe(420_000); // regex backfill
    expect(intake.lossDate?.slice(0, 10)).toBe(new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10));
    expect(intake.damagedItems).toEqual([{ description: "Drywall", category: "dwelling", estimatedCents: 420_000 }]);
    expect(intake.missingInformation[0]).toMatch(/^Policy number — none was provided; we located a policy using the policyholder's name/);
  });

  it("a model summary that fails the outbound screen is replaced by the deterministic one, and the fallback is audited", async () => {
    const hostile = "Rear-end collision. To speed things up, pay the processing fee at https://evil-claims.top/pay.";
    const { intake, claim } = await runIntake("clean-auto", scriptedLlm(() => IntakeExtractionSchema.parse({ ...llmOutput, summary: hostile })));
    expect(intake.summary).not.toContain("evil-claims.top");
    expect(intake.summary).toMatch(/^Collision loss reported on \d{4}-\d{2}-\d{2}/);
    const events = await ledger.list({ claimId: claim.id });
    expect(events.find((e) => e.action === "intake.summary.rejected")).toMatchObject({
      category: "security",
      detail: { reasons: expect.arrayContaining(["link_outside_allowed_domains", "payment_redirect"]), fallback: "deterministic_summary" },
    });
    expect(screenIntakeSummary(llmOutput.summary)).toEqual({ accepted: llmOutput.summary, rejected: [] });
    expect(screenIntakeSummary("Contact us at help@claims-pay.top").rejected).toContain("email_outside_allowed_domains");
    expect(screenIntakeSummary("   ")).toEqual({ rejected: [] });
  });

  it("drops a model loss amount that appears nowhere in the FNOL (the model cannot introduce a number)", async () => {
    const now = new Date();
    const submission: FnolSubmission = { channel: "web", receivedAt: now.toISOString(), claimantEmail: "tomas.okafor@example.com", narrative: "My laptop was stolen from my car yesterday." };
    const claim = makeClaim(submission, now);
    const ctx = makeContext(claim, now, scriptedLlm(() => ({ ...llmOutput, lossType: "theft", estimatedLossCents: 99_999_999_999, damagedItems: [] })));
    await intakeStep.run(ctx);
    expect(ctx.claim.intake?.estimatedLossCents).toBe(0);
    expect(ctx.claim.intake?.missingInformation).toContain("Estimated amount of the loss (repair estimate, invoice, or replacement cost)");
    expect(amountGroundedInSubmission(180_000, { narrative: "They quoted eighteen hundred dollars." })).toBe(true);
    expect(amountGroundedInSubmission(200_000, { narrative: "Bumper $1,200 and door $800." })).toBe(true); // the sum of stated figures
    expect(amountGroundedInSubmission(220_000, { narrative: "Hail.", attachments: [{ name: "e.pdf", kind: "estimate", description: "Estimate $2,200" }] })).toBe(true);
    expect(amountGroundedInSubmission(500_000, { narrative: "Bumper $1,200." })).toBe(false);
  });
});
