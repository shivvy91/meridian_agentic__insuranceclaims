import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyCrmLinks, claimantAccountId, crmOpenStep, crmSettleStep, droppedFieldsWarning, mergeUnique } from "@/agents/crm";
import { intakeStep } from "@/agents/intake";
import type { AgentContext } from "@/core/agent";
import { loadConfig } from "@/core/config";
import { getDatabase, type Database } from "@/core/db";
import type { CrmClient, CrmRecord, Integrations, SObjectFields } from "@/core/integrations";
import { createLedger, type AuditLedger } from "@/core/ledger";
import { createLlmClient } from "@/core/llm";
import { createPolicyRepository } from "@/core/policy-repo";
import { MDL_902, initComplianceState } from "@/core/regulatory";
import type { AgentId, AuditEvent, ClaimRecord, CrmLinks, FnolSubmission, IntakeResult, ProcessCharter, PaymentRecord, StepId, VerificationResult } from "@/core/types";
import { SAMPLE_POLICIES } from "@/data/policies";
import { DEMO_SCENARIOS, getScenario } from "@/data/scenarios";
import { FSC_OBJECTS, MockFscOrg, SalesforceApiError, type FscObject } from "@/integrations/salesforce";

/* ───────────────────────────── Harness (inline: no dependency on modules still being built) ───────────────────────────── */

const NOW = new Date();
const NOW_ISO = NOW.toISOString();
const POSTED_ISO = new Date(NOW.getTime() + 60_000).toISOString();
const EXT = "Meridian_External_Id__c";

const STUB_CHARTER: ProcessCharter = { id: "charter-test", version: "1.0.0", name: "Test charter", description: "", nodes: [], edges: [], updatedAt: NOW_ISO, changelog: [] };

const STEP_AGENT: Partial<Record<StepId, AgentId>> = { intake: "intake-agent", crm_open: "crm-agent", crm_settle: "crm-agent" };

const unused = (what: string) => () => Promise.reject(new Error(`${what} is not used by the CRM agent`));

function delegate(org: MockFscOrg): CrmClient {
  return {
    mode: org.mode,
    describeFields: (s) => org.describeFields(s),
    create: (s, f) => org.create(s, f),
    update: (s, id, f) => org.update(s, id, f),
    upsertByExternalId: (s, field, value, f) => org.upsertByExternalId(s, field, value, f),
    findOne: (s, w) => org.findOne(s, w),
    list: (s, l) => org.list(s, l),
  };
}

function makeEnv() {
  const db: Database = getDatabase(mkdtempSync(join(tmpdir(), "meridian-crm-agent-")));
  const ledger: AuditLedger = createLedger(db);
  const config = loadConfig();
  const org = new MockFscOrg(db, { externalIdField: config.salesforce.externalIdField, now: () => new Date(NOW) });
  const llm = createLlmClient({ ...config, llm: { ...config.llm, mode: "simulated" } });
  const policies = createPolicyRepository();
  let crm: CrmClient = org;

  const integrations = (): Integrations => ({
    crm,
    payments: { mode: "mock", provider: "stripe_global_payouts", ensureRecipient: unused("payments"), createPayout: unused("payments"), getPayout: unused("payments") },
    email: { mode: "mock", send: unused("email") },
    deploy: { mode: "mock", createDeployment: unused("deploy"), getDeployment: unused("deploy"), listDeployments: unused("deploy") },
  });

  return {
    db,
    ledger,
    org,
    useCrm(client: CrmClient) {
      crm = client;
    },
    context(claim: ClaimRecord, step: StepId): AgentContext {
      const agent = STEP_AGENT[step] ?? "crm-agent";
      const ctx: AgentContext = {
        claim,
        step,
        agent,
        now: () => new Date(NOW),
        config,
        db,
        llm,
        integrations: integrations(),
        ledger,
        policies,
        charter: STUB_CHARTER,
        audit: (input) =>
          ledger.append({ ts: NOW_ISO, claimId: ctx.claim.id, step, actor: { type: "agent", id: agent }, ...input, detail: input.detail ?? {} }),
      };
      return ctx;
    },
    async counts(): Promise<Record<FscObject, number>> {
      const out = {} as Record<FscObject, number>;
      for (const obj of FSC_OBJECTS) out[obj] = (await org.list(obj, 2_000)).length;
      return out;
    },
    async crmAudits(claimId: string): Promise<AuditEvent[]> {
      return ledger.list({ claimId, category: "crm" });
    },
  };
}

type Env = ReturnType<typeof makeEnv>;

/** Runs a step on a draft copy, like the orchestrator does, and returns the outcome + updated draft. */
async function runStep(env: Env, claim: ClaimRecord, step: "crm_open" | "crm_settle") {
  const ctx = env.context(structuredClone(claim), step);
  const handler = step === "crm_open" ? crmOpenStep : crmSettleStep;
  const outcome = await handler.run(ctx);
  return { outcome, claim: ctx.claim };
}

/** Mirrors MeridianService.crmRecords(): resolve every linked id via findOne(sobject, { Id }). */
async function linkedRecords(org: MockFscOrg, crm: CrmLinks): Promise<CrmRecord[]> {
  const refs: [FscObject, string | undefined][] = [
    ["Account", crm.accountId],
    ["InsurancePolicy", crm.policyId],
    ["Claim", crm.claimId],
    ...crm.participantIds.map((id): [FscObject, string] => ["ClaimParticipant", id]),
    ...crm.claimItemIds.map((id): [FscObject, string] => ["ClaimItem", id]),
    ...crm.claimCoverageIds.map((id): [FscObject, string] => ["ClaimCoverage", id]),
    ["ClaimPaymentSummary", crm.paymentSummaryId],
  ];
  const found = await Promise.all(refs.filter((r): r is [FscObject, string] => !!r[1]).map(([s, id]) => org.findOne(s, { Id: id })));
  return found.filter((r): r is CrmRecord => r !== undefined);
}

async function record(org: MockFscOrg, sobject: FscObject, id: string | undefined): Promise<CrmRecord> {
  expect(id, `${sobject} id`).toBeDefined();
  const rec = await org.findOne(sobject, { Id: id ?? "" });
  expect(rec, `${sobject} ${id}`).toBeDefined();
  return rec as CrmRecord;
}

/* ───────────────────────────── Fixtures ───────────────────────────── */

const CLAIM_ID = "CLM-2026-000101";

function baseClaim(id: string, submission: FnolSubmission, intake?: IntakeResult): ClaimRecord {
  return {
    id,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    status: "in_progress",
    submission,
    intake,
    grades: [],
    crm: { participantIds: [], claimItemIds: [], claimCoverageIds: [], warnings: [] },
    communications: [],
    compliance: initComplianceState({ notificationAt: submission.receivedAt }),
    run: { charterVersion: "1.0.0", steps: [], trace: [] },
  };
}

function scenarioSubmission(id: string): FnolSubmission {
  const scenario = getScenario(id);
  if (!scenario) throw new Error(`unknown scenario ${id}`);
  return scenario.buildSubmission(NOW);
}

function cleanAutoIntake(submission: FnolSubmission): IntakeResult {
  return {
    claimant: { name: "Dana Whitfield", email: "dana.whitfield@example.com", phone: "+1-512-555-0101", role: "insured" },
    policyNumber: "AUTO-TX-100245",
    lineOfBusiness: "auto",
    lossDate: submission.lossDate,
    lossType: "collision",
    lossLocation: submission.lossLocation,
    summary: "Rear-end collision at a red light; rear bumper, trunk lid and both tail lights damaged. No injuries.",
    damagedItems: [
      { description: "Rear bumper", category: "vehicle_body", estimatedCents: 150_000 },
      { description: "Trunk lid", category: "vehicle_body", estimatedCents: 108_000 },
      { description: "Tail lights (pair)", category: "vehicle_lighting", estimatedCents: 60_000 },
    ],
    estimatedLossCents: 318_000,
    injuriesReported: false,
    policeReportNumber: "APD-26-118842",
    missingInformation: [],
    completenessScore: 1,
    confidence: 0.95,
    extractedAt: NOW_ISO,
    mode: "simulated",
  };
}

function verification(over: Partial<VerificationResult>): VerificationResult {
  return {
    policyFound: true,
    policyInForceAtLoss: true,
    covered: true,
    exclusionsTriggered: [],
    fraudSignals: [],
    fraudScore: 0.05,
    documentChecks: [],
    proofOfLossComplete: true,
    recommendedReserveCents: 0,
    recommendedPayoutCents: 0,
    recommendation: "approve",
    rationale: "fixture",
    confidence: 0.9,
    verifiedAt: NOW_ISO,
    mode: "simulated",
    ...over,
  };
}

/** clean-auto before adjudication (state at crm_open). */
function openedCleanAuto(id = CLAIM_ID): ClaimRecord {
  const submission = scenarioSubmission("clean-auto");
  return baseClaim(id, submission, cleanAutoIntake(submission));
}

function payment(over: Partial<PaymentRecord> = {}): PaymentRecord {
  return {
    rail: "stripe_global_payouts",
    mode: "mock",
    recipientId: "acct_mock_0001",
    payoutMethodId: "usba_mock_0001",
    outboundPaymentId: "obp_mock_0001",
    amountCents: 268_000,
    currency: "usd",
    status: "posted",
    idempotencyKey: `${CLAIM_ID}:payout:v1`,
    createdAt: NOW_ISO,
    updatedAt: POSTED_ISO,
    statementDescriptor: "MERIDIAN CLM",
    ...over,
  };
}

/** Adds the adjudication + payout that crm_settle sees on a straight-through clean-auto claim. */
function settle(claim: ClaimRecord): ClaimRecord {
  return {
    ...structuredClone(claim),
    status: "paid",
    verification: verification({
      coverageMatched: { code: "COLL", name: "Collision", limitCents: 3_500_000, deductibleCents: 50_000 },
      recommendedReserveCents: 268_000,
      recommendedPayoutCents: 268_000,
    }),
    decision: { outcome: "approved", payoutCents: 268_000, decidedAt: NOW_ISO, decidedBy: { type: "system", id: "straight-through-policy" } },
    payment: payment(),
  };
}

/** A fully-populated claim file: intake, verification, approved decision and a posted payout. */
function fullyPopulatedClaim(): ClaimRecord {
  return settle(openedCleanAuto());
}

const DENIAL_PROVISION = "HO-3 Section I — Conditions: Duties After Loss (notify police in case of theft; provide records and documents)";

function deniedTheftClaim(): ClaimRecord {
  const submission = scenarioSubmission("suspicious-theft");
  const intake: IntakeResult = {
    claimant: { name: "Priya Natarajan", email: "priya.natarajan@example.com", role: "insured" },
    policyNumber: "HO3-FL-330178",
    lineOfBusiness: "homeowners",
    lossDate: submission.lossDate,
    lossType: "theft",
    summary: "Jewelry reported stolen; no forced entry; no police report.",
    damagedItems: [
      { description: "Diamond tennis bracelet", category: "jewelry", estimatedCents: 1_200_000 },
      { description: "Cartier watch", category: "jewelry", estimatedCents: 1_200_000 },
    ],
    estimatedLossCents: 2_400_000,
    injuriesReported: false,
    missingInformation: ["Police report number"],
    completenessScore: 0.5,
    confidence: 0.8,
    extractedAt: NOW_ISO,
    mode: "simulated",
  };
  return {
    ...baseClaim("CLM-2026-000102", submission, intake),
    status: "denied",
    verification: verification({
      coverageMatched: { code: "PERS_PROP", name: "Coverage C — Personal Property", limitCents: 19_500_000, deductibleCents: 250_000 },
      recommendedReserveCents: 2_150_000,
      recommendedPayoutCents: 2_150_000,
      recommendation: "investigate",
      fraudScore: 0.8,
    }),
    decision: { outcome: "denied", payoutCents: 0, provision: DENIAL_PROVISION, decidedAt: NOW_ISO, decidedBy: { type: "human", id: "siu.ortega" } },
  };
}

/* ───────────────────────────── crm_open ───────────────────────────── */

describe("crmOpenStep", () => {
  it("is the crm-agent's crm_open handler", () => {
    expect(crmOpenStep).toMatchObject({ step: "crm_open", agent: "crm-agent" });
    expect(crmSettleStep).toMatchObject({ step: "crm_settle", agent: "crm-agent" });
  });

  it("opens Account, links the seeded InsurancePolicy, and creates Claim, claimant participant and one ClaimItem per damaged item", async () => {
    const env = makeEnv();
    const { outcome, claim } = await runStep(env, openedCleanAuto(), "crm_open");

    expect(outcome).toMatchObject({ status: "completed", mode: "mock" });
    expect(outcome.summary).toMatch(/^Opened FSC records \(mock\): Account 001\w+, InsurancePolicy 0YT\w+, Claim 0Zu\w+, 1 participant, 3 items$/);
    expect(claim.crm).toMatchObject({ mode: "mock", lastSyncAt: NOW_ISO, warnings: [], claimCoverageIds: [] });
    expect(claim.crm.participantIds).toHaveLength(1);
    expect(claim.crm.claimItemIds).toHaveLength(3);

    const account = await record(env.org, "Account", claim.crm.accountId);
    expect(account.fields).toEqual({ Name: "Dana Whitfield", Phone: "+1-512-555-0101", PersonEmail: "dana.whitfield@example.com", BillingState: "TX", [EXT]: "dana.whitfield@example.com" });

    const seeded = await env.org.findOne("InsurancePolicy", { Name: "AUTO-TX-100245" });
    expect(claim.crm.policyId).toBe(seeded?.id);
    expect(seeded?.fields.NameInsuredId).toBe(claim.crm.accountId);

    const fscClaim = await record(env.org, "Claim", claim.crm.claimId);
    expect(fscClaim.fields).toMatchObject({
      Name: CLAIM_ID,
      [EXT]: CLAIM_ID,
      AccountId: claim.crm.accountId,
      PolicyNumberId: claim.crm.policyId,
      ClaimType: "Auto",
      LossType: "Collision",
      Status: "Open",
      EstimatedAmount: 3180,
      ReportedDate: new Date(claim.submission.receivedAt).toISOString(),
      LossDate: new Date(claim.intake?.lossDate ?? "").toISOString(),
    });
    expect(fscClaim.fields.ApprovedAmount).toBeUndefined();

    const participant = await record(env.org, "ClaimParticipant", claim.crm.participantIds[0]);
    expect(participant.fields).toEqual({
      ClaimId: claim.crm.claimId,
      ParticipantId: claim.crm.accountId,
      ParticipantRole: "Claimant",
      Meridian_Claimant_Name__c: "Dana Whitfield",
      Meridian_Relationship__c: "Named Insured",
      [EXT]: `${CLAIM_ID}:participant:claimant`,
    });

    const items = await Promise.all(claim.crm.claimItemIds.map((id) => record(env.org, "ClaimItem", id)));
    expect(items.map((i) => [i.fields.Name, i.fields.EstimatedAmount, i.fields.Meridian_Line_Number__c, i.fields[EXT]])).toEqual([
      ["Rear bumper", 1500, 1, `${CLAIM_ID}:item:1`],
      ["Trunk lid", 1080, 2, `${CLAIM_ID}:item:2`],
      ["Tail lights (pair)", 600, 3, `${CLAIM_ID}:item:3`],
    ]);
    for (const item of items) expect(item.fields).toMatchObject({ ClaimId: claim.crm.claimId, ClaimParticipantId: claim.crm.participantIds[0] });
  });

  it("audits each record operation under category crm with the §4 file-documentation reference, without the holder email", async () => {
    const env = makeEnv();
    const { claim } = await runStep(env, openedCleanAuto(), "crm_open");
    const events = await env.crmAudits(CLAIM_ID);
    expect(events.map((e) => e.action)).toEqual(["crm.account.upserted", "crm.policy.linked", "crm.claim.created", "crm.participant.created", "crm.items.created"]);
    for (const e of events) {
      expect(e).toMatchObject({ category: "crm", mode: "mock", step: "crm_open", actor: { type: "agent", id: "crm-agent" } });
      expect(e.regulatoryRefs).toContain(MDL_902.fileDocumentation);
    }
    expect(events[0].detail).toMatchObject({ sobject: "Account", recordId: claim.crm.accountId, source: "policyholder", resync: false });
    expect(events[0].detail.externalId).toBeUndefined();
    expect(events[1].detail).toMatchObject({ sobject: "InsurancePolicy", matchedBy: "name", namedInsuredLinked: true, policyNumber: "AUTO-TX-100245" });
    expect(events[2].detail).toMatchObject({ sobject: "Claim", recordId: claim.crm.claimId, externalId: CLAIM_ID, status: "Open" });
    expect(events[4].detail).toMatchObject({ sobject: "ClaimItem", count: 3 });
    expect(JSON.stringify(events)).not.toContain("dana.whitfield@");
  });

  it("is idempotent: a re-run upserts onto the same records and never duplicates links", async () => {
    const env = makeEnv();
    const first = await runStep(env, openedCleanAuto(), "crm_open");
    const countsAfterFirst = await env.counts();
    const second = await runStep(env, first.claim, "crm_open");

    expect(second.outcome.status).toBe("completed");
    expect(second.outcome.summary).toMatch(/^Re-synced FSC records/);
    expect(second.claim.crm).toEqual(first.claim.crm);
    expect(await env.counts()).toEqual(countsAfterFirst);
    expect(countsAfterFirst).toMatchObject({ Account: 1, InsurancePolicy: SAMPLE_POLICIES.length, Claim: 1, ClaimParticipant: 1, ClaimItem: 3 });

    const events = await env.crmAudits(CLAIM_ID);
    expect(events).toHaveLength(10);
    expect(events.slice(5).every((e) => e.detail.resync === true)).toBe(true);
  });

  it("re-running from a stale draft (links lost) still reuses the records via external ids", async () => {
    const env = makeEnv();
    const first = await runStep(env, openedCleanAuto(), "crm_open");
    const again = await runStep(env, openedCleanAuto(), "crm_open");
    expect(again.claim.crm.claimId).toBe(first.claim.crm.claimId);
    expect(again.claim.crm.claimItemIds).toEqual(first.claim.crm.claimItemIds);
    expect((await env.counts()).Claim).toBe(1);
  });

  it("preserves ids already on claim.crm (participant and item arrays are unioned, not replaced)", async () => {
    const env = makeEnv();
    const claim = openedCleanAuto();
    claim.crm = { participantIds: ["0Zv8a0PREEXISTINGAAA"], claimItemIds: ["0Zw8a0PREEXISTINGAAA"], claimCoverageIds: [], warnings: ["earlier warning"] };
    const { claim: after } = await runStep(env, claim, "crm_open");
    expect(after.crm.participantIds[0]).toBe("0Zv8a0PREEXISTINGAAA");
    expect(after.crm.participantIds).toHaveLength(2);
    expect(after.crm.claimItemIds[0]).toBe("0Zw8a0PREEXISTINGAAA");
    expect(after.crm.claimItemIds).toHaveLength(4);
    expect(after.crm.warnings).toEqual(["earlier warning"]);
  });

  it("without a resolved policy, opens the Account from the claimant and warns that the Claim has no policy link", async () => {
    const env = makeEnv();
    const submission = scenarioSubmission("incomplete-renters");
    const intake: IntakeResult = {
      ...cleanAutoIntake(submission),
      claimant: { name: "Tomás Okafor", email: "Tomas.Okafor@Example.com", role: "insured" },
      policyNumber: undefined,
      lineOfBusiness: undefined,
      lossType: "theft",
      damagedItems: [],
    };
    const { outcome, claim } = await runStep(env, baseClaim("CLM-2026-000103", submission, intake), "crm_open");

    expect(outcome.status).toBe("completed");
    expect(outcome.summary).toContain("no InsurancePolicy (policy unresolved)");
    expect(outcome.summary).toContain("0 items");
    expect(claim.crm.policyId).toBeUndefined();
    expect(claim.crm.claimItemIds).toEqual([]);
    expect(claim.crm.warnings).toEqual(["InsurancePolicy: no policy resolved at intake — Claim CLM-2026-000103 is not linked to a policy record"]);
    const account = await record(env.org, "Account", claim.crm.accountId);
    expect(account.fields).toMatchObject({ Name: "Tomás Okafor", [EXT]: "tomas.okafor@example.com" });
    expect((await record(env.org, "Claim", claim.crm.claimId)).fields.PolicyNumberId).toBeUndefined();
    expect((await env.crmAudits("CLM-2026-000103")).map((e) => e.action)).not.toContain("crm.items.created");
  });

  it("does not attach a third-party claimant to the policyholder's Account", async () => {
    const env = makeEnv();
    const claim = openedCleanAuto();
    if (claim.intake) claim.intake.claimant = { name: "Sam Other", email: "sam.other@example.com", role: "third_party" };
    const { claim: after } = await runStep(env, claim, "crm_open");
    const participant = await record(env.org, "ClaimParticipant", after.crm.participantIds[0]);
    expect(participant.fields.ParticipantId).toBeUndefined();
    expect(participant.fields).toMatchObject({ Meridian_Claimant_Name__c: "Sam Other", Meridian_Relationship__c: "Third Party" });
    // The Account is still the policyholder (policy resolved).
    expect((await record(env.org, "Account", after.crm.accountId)).fields.Name).toBe("Dana Whitfield");
  });

  it("never re-points a policy that already has a different named insured, and warns", async () => {
    const env = makeEnv();
    const seeded = await env.org.findOne("InsurancePolicy", { Name: "AUTO-TX-100245" });
    await env.org.update("InsurancePolicy", seeded?.id ?? "", { NameInsuredId: "0018a0000000000AAA" });
    const { claim } = await runStep(env, openedCleanAuto(), "crm_open");
    expect((await env.org.findOne("InsurancePolicy", { Name: "AUTO-TX-100245" }))?.fields.NameInsuredId).toBe("0018a0000000000AAA");
    expect(claim.crm.warnings.some((w) => w.includes("named insured is Account 0018a0000000000AAA"))).toBe(true);
  });

  it("upserts an InsurancePolicy the org does not have yet", async () => {
    const env = makeEnv();
    const seeded = await env.org.findOne("InsurancePolicy", { Name: "AUTO-TX-100245" });
    await env.org.update("InsurancePolicy", seeded?.id ?? "", { Name: "RENAMED-IN-ORG", [EXT]: "RENAMED-IN-ORG" });
    const { claim } = await runStep(env, openedCleanAuto(), "crm_open");
    const policy = await record(env.org, "InsurancePolicy", claim.crm.policyId);
    expect(policy.id).not.toBe(seeded?.id);
    expect(policy.fields).toMatchObject({ Name: "AUTO-TX-100245", [EXT]: "AUTO-TX-100245", NameInsuredId: claim.crm.accountId, Status: "In Force", PolicyType: "Auto" });
    const linked = (await env.crmAudits(CLAIM_ID)).find((e) => e.action === "crm.policy.linked");
    expect(linked?.detail.matchedBy).toBe("external_id_upsert");
  });

  it("fails cleanly (no CRM writes) before intake has run", async () => {
    const env = makeEnv();
    const { outcome } = await runStep(env, baseClaim("CLM-2026-000104", scenarioSubmission("clean-auto")), "crm_open");
    expect(outcome).toMatchObject({ status: "failed", mode: "mock" });
    expect(outcome.error).toMatch(/requires the intake result/);
    expect((await env.counts()).Claim).toBe(0);
  });

  it("keeps the ids written before a mid-sync failure, and the retry completes onto the same records", async () => {
    const env = makeEnv();
    let failItems = true;
    const base = delegate(env.org);
    env.useCrm({
      ...base,
      upsertByExternalId: (s, field, value, f) => {
        if (s === "ClaimItem" && failItems) {
          return Promise.reject(new SalesforceApiError("upsert ClaimItem", 503, [{ errorCode: "SERVER_UNAVAILABLE", message: "try again", fields: [] }]));
        }
        return base.upsertByExternalId(s, field, value, f);
      },
    });
    const ctx = env.context(openedCleanAuto(), "crm_open");
    await expect(crmOpenStep.run(ctx)).rejects.toThrow(/SERVER_UNAVAILABLE/);
    const partial = ctx.claim.crm;
    expect(partial.accountId).toBeDefined();
    expect(partial.claimId).toBeDefined();
    expect(partial.participantIds).toHaveLength(1);
    expect(partial.claimItemIds).toEqual([]);
    expect(partial.lastSyncAt).toBeUndefined();

    failItems = false;
    const retry = await runStep(env, ctx.claim, "crm_open");
    expect(retry.outcome.status).toBe("completed");
    expect(retry.claim.crm.claimId).toBe(partial.claimId);
    expect(retry.claim.crm.claimItemIds).toHaveLength(3);
    expect(await env.counts()).toMatchObject({ Account: 1, Claim: 1, ClaimParticipant: 1, ClaimItem: 3 });
  });
});

/* ───────────────────────────── describe-driven warnings ───────────────────────────── */

/** An org whose describe lacks Person Accounts and Meridian's custom fields (other than the external id). */
function narrowOrg(org: MockFscOrg): CrmClient {
  const hidden = (f: string) => f === "PersonEmail" || (f.startsWith("Meridian_") && f !== EXT);
  const split = (fields: SObjectFields) => {
    const kept: SObjectFields = {};
    const dropped: string[] = [];
    for (const [k, v] of Object.entries(fields)) (hidden(k) ? dropped.push(k) : (kept[k] = v));
    return { kept, dropped };
  };
  const base = delegate(org);
  return {
    ...base,
    describeFields: async (s) => new Set([...(await org.describeFields(s))].filter((f) => !hidden(f))),
    create: async (s, f) => {
      const { kept, dropped } = split(f);
      const r = await org.create(s, kept);
      return { ...r, droppedFields: [...dropped, ...r.droppedFields] };
    },
    update: async (s, id, f) => {
      const { kept, dropped } = split(f);
      const r = await org.update(s, id, kept);
      return { ...r, droppedFields: [...dropped, ...r.droppedFields] };
    },
    upsertByExternalId: async (s, field, value, f) => {
      const { kept, dropped } = split(f);
      const r = await org.upsertByExternalId(s, field, value, kept);
      return { ...r, droppedFields: [...dropped, ...r.droppedFields] };
    },
  };
}

describe("describe-driven field drops", () => {
  it("merge into claim.crm.warnings once per sObject, and re-runs do not duplicate them", async () => {
    const env = makeEnv();
    env.useCrm(narrowOrg(env.org));
    const opened = await runStep(env, openedCleanAuto(), "crm_open");
    expect(opened.outcome.status).toBe("completed");
    expect(opened.claim.crm.warnings).toEqual([
      droppedFieldsWarning("Account", ["PersonEmail"]),
      droppedFieldsWarning("ClaimParticipant", ["Meridian_Claimant_Name__c", "Meridian_Relationship__c"]),
      droppedFieldsWarning("ClaimItem", ["Meridian_Item_Category__c", "Meridian_Line_Number__c"]),
    ]);
    expect(opened.outcome.summary).toMatch(/3 CRM warnings$/);
    const items = (await env.crmAudits(CLAIM_ID)).find((e) => e.action === "crm.items.created");
    expect(items?.detail.records).toEqual(opened.claim.crm.claimItemIds.map((id, i) => ({ recordId: id, externalId: `${CLAIM_ID}:item:${i + 1}`, droppedFields: ["Meridian_Item_Category__c", "Meridian_Line_Number__c"] })));

    const settled = await runStep(env, settle(opened.claim), "crm_settle");
    const settledAgain = await runStep(env, settled.claim, "crm_settle");
    expect(settledAgain.claim.crm.warnings).toEqual(settled.claim.crm.warnings);
    expect(settled.claim.crm.warnings).toContain(droppedFieldsWarning("ClaimCoverage", ["Meridian_Coverage_Code__c"]));
    expect(settled.claim.crm.warnings).toContain(droppedFieldsWarning("ClaimPaymentSummary", ["Meridian_Payment_Reference__c", "Meridian_Payment_Status__c"]));
  });
});

/* ───────────────────────────── crm_settle ───────────────────────────── */

describe("crmSettleStep", () => {
  it("on a fully-populated approved + paid claim: Claim → Paid, ClaimCoverage with reserve/limit/deductible, ClaimPaymentSummary with the payout reference", async () => {
    const env = makeEnv();
    const opened = await runStep(env, fullyPopulatedClaim(), "crm_open");
    const { outcome, claim } = await runStep(env, opened.claim, "crm_settle");

    expect(outcome).toMatchObject({ status: "completed", mode: "mock" });
    expect(outcome.summary).toMatch(/^Settled FSC records \(mock\): Claim 0Zu\w+ → "Paid"; ClaimCoverage COLL 0Zx\w+ \(reserve \$2,680\.00\); ClaimPaymentSummary 0Zy\w+ \(\$2,680\.00, obp_mock_0001\)$/);
    expect(claim.crm.claimCoverageIds).toHaveLength(1);
    expect(claim.crm.paymentSummaryId).toBeDefined();
    expect(claim.crm.lastSyncAt).toBe(NOW_ISO);

    expect((await record(env.org, "Claim", claim.crm.claimId)).fields).toMatchObject({ Status: "Paid", ApprovedAmount: 2680, FinalizedDate: NOW_ISO });
    expect((await record(env.org, "ClaimCoverage", claim.crm.claimCoverageIds[0])).fields).toEqual({
      ClaimId: claim.crm.claimId,
      Name: "Collision",
      ReserveAmount: 2680,
      LimitAmount: 35000,
      DeductibleAmount: 500,
      Meridian_Coverage_Code__c: "COLL",
      [EXT]: `${CLAIM_ID}:coverage:COLL`,
    });
    expect((await record(env.org, "ClaimPaymentSummary", claim.crm.paymentSummaryId)).fields).toEqual({
      ClaimId: claim.crm.claimId,
      Name: `${CLAIM_ID} payout`,
      TotalPaymentAmount: 2680,
      PayeeId: claim.crm.accountId,
      PaymentDate: POSTED_ISO,
      Meridian_Payment_Reference__c: "obp_mock_0001",
      Meridian_Payment_Status__c: "posted",
      [EXT]: `${CLAIM_ID}:payment-summary`,
    });

    const actions = (await env.crmAudits(CLAIM_ID)).filter((e) => e.step === "crm_settle").map((e) => e.action);
    expect(actions).toEqual(["crm.claim.updated", "crm.coverage.created", "crm.payment_summary.created"]);
    const summaryEvent = (await env.crmAudits(CLAIM_ID)).find((e) => e.action === "crm.payment_summary.created");
    expect(summaryEvent?.detail).toMatchObject({ outboundPaymentId: "obp_mock_0001", amountCents: 268_000, disbursedCents: 268_000, paymentStatus: "posted" });

    // Every linked id resolves the way MeridianService.crmRecords() looks them up.
    const linked = await linkedRecords(env.org, claim.crm);
    expect(new Set(linked.map((r) => r.sobject))).toEqual(new Set(["Account", "InsurancePolicy", "Claim", "ClaimParticipant", "ClaimItem", "ClaimCoverage", "ClaimPaymentSummary"]));
    expect(linked).toHaveLength(1 + 1 + 1 + 1 + 3 + 1 + 1);
  });

  it("walks the lifecycle: crm_open on the in-flight claim, then crm_settle after decision and payout", async () => {
    const env = makeEnv();
    const opened = await runStep(env, openedCleanAuto(), "crm_open");
    expect((await record(env.org, "Claim", opened.claim.crm.claimId)).fields.Status).toBe("Open");
    const { claim } = await runStep(env, settle(opened.claim), "crm_settle");
    expect(claim.crm.claimId).toBe(opened.claim.crm.claimId);
    expect(claim.crm.participantIds).toEqual(opened.claim.crm.participantIds);
    expect(claim.crm.claimItemIds).toEqual(opened.claim.crm.claimItemIds);
    expect((await record(env.org, "Claim", claim.crm.claimId)).fields).toMatchObject({ Status: "Paid", EstimatedAmount: 3180, LossType: "Collision" });
  });

  it("is idempotent: re-running settle keeps the same coverage and payment-summary records", async () => {
    const env = makeEnv();
    const opened = await runStep(env, fullyPopulatedClaim(), "crm_open");
    const first = await runStep(env, opened.claim, "crm_settle");
    const counts = await env.counts();
    const second = await runStep(env, first.claim, "crm_settle");
    expect(second.outcome.status).toBe("completed");
    expect(second.claim.crm).toEqual(first.claim.crm);
    expect(await env.counts()).toEqual(counts);
    expect(counts).toMatchObject({ Claim: 1, ClaimCoverage: 1, ClaimPaymentSummary: 1 });
  });

  it("on a denied claim: Claim → Denied with the cited provision, the case reserve released, and no payment summary", async () => {
    const env = makeEnv();
    const opened = await runStep(env, deniedTheftClaim(), "crm_open");
    const { outcome, claim } = await runStep(env, opened.claim, "crm_settle");

    expect(outcome.status).toBe("completed");
    expect(outcome.summary).toContain("no payment summary (claim denied)");
    expect(claim.crm.paymentSummaryId).toBeUndefined();
    expect((await env.counts()).ClaimPaymentSummary).toBe(0);
    expect((await record(env.org, "Claim", claim.crm.claimId)).fields).toMatchObject({
      Status: "Denied",
      ApprovedAmount: 0,
      Meridian_Denial_Provision__c: DENIAL_PROVISION,
      ClaimType: "Homeowners",
      LossType: "Theft",
    });
    expect((await record(env.org, "ClaimCoverage", claim.crm.claimCoverageIds[0])).fields).toMatchObject({ ReserveAmount: 0, LimitAmount: 195000, DeductibleAmount: 2500, Meridian_Coverage_Code__c: "PERS_PROP" });
    const coverageEvent = (await env.crmAudits(claim.id)).find((e) => e.action === "crm.coverage.created");
    expect(coverageEvent?.detail).toMatchObject({ reserveCents: 0, caseReserveCents: 2_150_000, coverageCode: "PERS_PROP" });
    const updated = (await env.crmAudits(claim.id)).find((e) => e.action === "crm.claim.updated");
    expect(updated?.detail).toMatchObject({ status: "Denied", outcome: "denied", payoutCents: 0, provision: DENIAL_PROVISION });
    expect((await env.crmAudits(claim.id)).map((e) => e.action)).not.toContain("crm.payment_summary.created");
  });

  it("an approval without a payout (nothing to disburse) writes no payment summary", async () => {
    const env = makeEnv();
    const claim = fullyPopulatedClaim();
    delete claim.payment;
    claim.status = "approved";
    const { outcome, claim: after } = await runStep(env, claim, "crm_settle");
    expect(outcome.summary).toContain("no payment summary (no payout issued)");
    expect(after.crm.paymentSummaryId).toBeUndefined();
    expect((await record(env.org, "Claim", after.crm.claimId)).fields.Status).toBe("Approved");
  });

  it("records a processing payout as disbursed and a failed one as zero", async () => {
    const env = makeEnv();
    const processing = { ...fullyPopulatedClaim(), status: "approved" as const, payment: payment({ status: "processing" }) };
    const { claim } = await runStep(env, processing, "crm_settle");
    expect((await record(env.org, "ClaimPaymentSummary", claim.crm.paymentSummaryId)).fields).toMatchObject({ TotalPaymentAmount: 2680, PaymentDate: NOW_ISO, Meridian_Payment_Status__c: "processing" });
    expect((await record(env.org, "Claim", claim.crm.claimId)).fields.Status).toBe("Approved");

    const failed = { ...claim, payment: payment({ status: "failed", failureReason: "account_closed" }) };
    const { claim: after } = await runStep(env, failed, "crm_settle");
    expect(after.crm.paymentSummaryId).toBe(claim.crm.paymentSummaryId);
    expect((await record(env.org, "ClaimPaymentSummary", after.crm.paymentSummaryId)).fields).toMatchObject({ TotalPaymentAmount: 0, Meridian_Payment_Status__c: "failed" });
  });

  it("upserts the Claim by external id when crm_open never linked it (or the linked record is gone)", async () => {
    const env = makeEnv();
    const unlinked = await runStep(env, fullyPopulatedClaim(), "crm_settle");
    expect(unlinked.outcome.status).toBe("completed");
    expect((await record(env.org, "Claim", unlinked.claim.crm.claimId)).fields).toMatchObject({ Name: CLAIM_ID, Status: "Paid" });

    const dangling = structuredClone(unlinked.claim);
    dangling.crm.claimId = "0Zu8a0000000000AAA";
    const relinked = await runStep(env, dangling, "crm_settle");
    expect(relinked.claim.crm.claimId).toBe(unlinked.claim.crm.claimId);
    expect((await env.counts()).Claim).toBe(1);
  });

  it("fails cleanly on an undecided claim", async () => {
    const env = makeEnv();
    const { outcome } = await runStep(env, openedCleanAuto(), "crm_settle");
    expect(outcome).toMatchObject({ status: "failed", mode: "mock" });
    expect(outcome.error).toMatch(/requires the final decision/);
  });
});

/* ───────────────────────────── With the real intake agent ───────────────────────────── */

describe.each(DEMO_SCENARIOS.map((s) => [s.id]))("crm_open after the real intake step — %s", (scenarioId) => {
  it("links the resolved policy and one ClaimItem per extracted item", async () => {
    const env = makeEnv();
    const claim = baseClaim(`CLM-2026-0002${DEMO_SCENARIOS.findIndex((s) => s.id === scenarioId)}0`, scenarioSubmission(scenarioId));
    const intakeCtx = env.context(claim, "intake");
    expect((await intakeStep.run(intakeCtx)).status).toBe("completed");
    const intake = intakeCtx.claim.intake;
    expect(intake).toBeDefined();

    const { outcome, claim: opened } = await runStep(env, intakeCtx.claim, "crm_open");
    expect(outcome.status, outcome.error).toBe("completed");
    expect(opened.crm.claimId).toBeDefined();
    expect(opened.crm.claimItemIds).toHaveLength(intake?.damagedItems.length ?? -1);
    const policy = SAMPLE_POLICIES.find((p) => p.policyNumber === intake?.policyNumber);
    expect(policy, "intake resolves every demo scenario's policy").toBeDefined();
    expect((await record(env.org, "InsurancePolicy", opened.crm.policyId)).fields.Name).toBe(policy?.policyNumber);
    expect((await record(env.org, "Account", opened.crm.accountId)).fields.Name).toBe(policy?.holderName);
  });
});

/* ───────────────────────────── Pure helpers ───────────────────────────── */

describe("link helpers", () => {
  it("mergeUnique keeps order and drops repeats", () => {
    expect(mergeUnique(["a", "b"], ["b", "c", "a"])).toEqual(["a", "b", "c"]);
    expect(mergeUnique(undefined, ["x"])).toEqual(["x"]);
    expect(mergeUnique(["x"])).toEqual(["x"]);
  });

  it("applyCrmLinks overwrites only defined scalars and unions the lists", () => {
    const current: CrmLinks = { mode: "mock", accountId: "001A", participantIds: ["P1"], claimItemIds: [], claimCoverageIds: ["V1"], warnings: ["w1"] };
    expect(applyCrmLinks(current, { claimId: "0ZuC", accountId: undefined, participantIds: ["P1", "P2"], claimCoverageIds: ["V1"], warnings: ["w1", "w2"] })).toEqual({
      mode: "mock",
      accountId: "001A",
      claimId: "0ZuC",
      participantIds: ["P1", "P2"],
      claimItemIds: [],
      claimCoverageIds: ["V1"],
      warnings: ["w1", "w2"],
    });
    expect(applyCrmLinks(undefined, {})).toEqual({ participantIds: [], claimItemIds: [], claimCoverageIds: [], warnings: [] });
  });

  it("claimantAccountId only attaches insured (or policy-less) claimants to the Account", () => {
    const intake = (role: "insured" | "third_party") => ({ claimant: { name: "x", role } }) as IntakeResult;
    const policy = SAMPLE_POLICIES[0];
    expect(claimantAccountId(policy, intake("insured"), "001A")).toBe("001A");
    expect(claimantAccountId(policy, intake("third_party"), "001A")).toBeUndefined();
    expect(claimantAccountId(undefined, intake("third_party"), "001A")).toBe("001A");
  });
});
