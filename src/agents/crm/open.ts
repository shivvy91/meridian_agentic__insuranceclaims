/**
 * crm_open — opens the claim in the Salesforce FSC system of record right after intake:
 * Account (policyholder, else claimant) → InsurancePolicy (find by Name, else upsert) → Claim →
 * ClaimParticipant (claimant) → one ClaimItem per damaged item.
 * Every write is an upsert on an external id (BUILD_SPEC §3.2), so re-running the step never duplicates records.
 */
import type { AgentContext, StepOutcome } from "@/core/agent";
import type { IntakeResult, Policy } from "@/core/types";
import {
  ACCOUNT_FIELDS,
  CLAIM_FIELDS,
  CLAIM_ITEM_FIELDS,
  CLAIM_PARTICIPANT_FIELDS,
  FSC_EXTERNAL_IDS,
  INSURANCE_POLICY_FIELDS,
  buildFields,
  fscClaimStatus,
  type AccountInput,
} from "@/integrations/salesforce";
import { FscSession, claimantAccountId, resolveClaimPolicy, type SyncedRecord } from "./sync";

/** The Account is the policyholder when the policy resolved; otherwise the claimant as reported. */
export function accountHolder(policy: Policy | undefined, intake: IntakeResult): AccountInput {
  if (policy) return { name: policy.holderName, email: policy.holderEmail, phone: policy.holderPhone, state: policy.state };
  return { name: intake.claimant.name, email: intake.claimant.email, phone: intake.claimant.phone };
}

interface PolicyLink {
  record: SyncedRecord;
  matchedBy: "name" | "external_id_upsert";
  namedInsuredLinked: boolean;
}

/**
 * Finds the policy by Name (= policy number, the FSC convention) and fills an EMPTY named-insured lookup —
 * an existing policy is never re-pointed at another Account. A policy missing from the org is upserted.
 */
async function linkInsurancePolicy(fsc: FscSession, policy: Policy, accountId: string): Promise<PolicyLink> {
  const existing = await fsc.client.findOne("InsurancePolicy", { Name: policy.policyNumber });
  if (existing) {
    const namedInsured = existing.fields.NameInsuredId;
    if (namedInsured) {
      if (namedInsured !== accountId) fsc.warn(`InsurancePolicy ${existing.id}: named insured is Account ${String(namedInsured)}, not the holder Account ${accountId} synced for this claim — review the policyholder match`);
      return { record: { sobject: "InsurancePolicy", id: existing.id, droppedFields: [] }, matchedBy: "name", namedInsuredLinked: namedInsured === accountId };
    }
    const updated = await fsc.update("InsurancePolicy", existing.id, { NameInsuredId: accountId });
    return { record: updated, matchedBy: "name", namedInsuredLinked: !updated.droppedFields.includes("NameInsuredId") };
  }
  const upserted = await fsc.upsert("InsurancePolicy", FSC_EXTERNAL_IDS.policy(policy.policyNumber), buildFields(INSURANCE_POLICY_FIELDS, { policy, accountId }));
  return { record: upserted, matchedBy: "external_id_upsert", namedInsuredLinked: !upserted.droppedFields.includes("NameInsuredId") };
}

export async function runCrmOpen(ctx: AgentContext): Promise<StepOutcome> {
  const fsc = new FscSession(ctx);
  const claim = ctx.claim;
  const intake = claim.intake;
  if (!intake) {
    return { status: "failed", mode: fsc.mode, summary: "Cannot open FSC records before intake", error: "crm_open requires the intake result (run the intake step first)" };
  }
  const resync = Boolean(claim.crm?.claimId);
  const policy = await resolveClaimPolicy(ctx);

  const holder = accountHolder(policy, intake);
  const account = await fsc.upsert("Account", FSC_EXTERNAL_IDS.account(holder.email, claim.id), buildFields(ACCOUNT_FIELDS, holder));
  fsc.link({ accountId: account.id });
  await fsc.audit("crm.account.upserted", account, { resync, source: policy ? "policyholder" : "claimant" }, { exposeExternalId: false });

  let policyId: string | undefined;
  if (policy) {
    const linked = await linkInsurancePolicy(fsc, policy, account.id);
    policyId = linked.record.id;
    fsc.link({ policyId });
    await fsc.audit("crm.policy.linked", linked.record, { resync, policyNumber: policy.policyNumber, matchedBy: linked.matchedBy, namedInsuredLinked: linked.namedInsuredLinked });
  } else {
    fsc.warn(`InsurancePolicy: no policy resolved at intake — Claim ${claim.id} is not linked to a policy record`);
  }

  const claimRecord = await fsc.upsert("Claim", FSC_EXTERNAL_IDS.claim(claim.id), buildFields(CLAIM_FIELDS, { claim, accountId: account.id, policyId }));
  fsc.link({ claimId: claimRecord.id });
  await fsc.audit("crm.claim.created", claimRecord, { resync, status: fscClaimStatus(claim) });

  const participant = await fsc.upsert(
    "ClaimParticipant",
    FSC_EXTERNAL_IDS.participant(claim.id),
    buildFields(CLAIM_PARTICIPANT_FIELDS, { claimId: claimRecord.id, claimant: intake.claimant, accountId: claimantAccountId(policy, intake, account.id) }),
  );
  fsc.link({ participantIds: [participant.id] });
  await fsc.audit("crm.participant.created", participant, { resync, role: "Claimant", relationship: intake.claimant.role });

  const items: SyncedRecord[] = [];
  for (const [index, item] of intake.damagedItems.entries()) {
    const lineNumber = index + 1;
    const record = await fsc.upsert(
      "ClaimItem",
      FSC_EXTERNAL_IDS.item(claim.id, lineNumber),
      buildFields(CLAIM_ITEM_FIELDS, { claimId: claimRecord.id, participantId: participant.id, item, lineNumber }),
    );
    items.push(record);
    fsc.link({ claimItemIds: [record.id] });
  }
  if (items.length > 0) await fsc.auditBatch("crm.items.created", "ClaimItem", items, { resync });

  fsc.link({ lastSyncAt: ctx.now().toISOString() });
  const warnings = ctx.claim.crm.warnings.length;
  const parts = [
    `Account ${account.id}`,
    policyId ? `InsurancePolicy ${policyId}` : "no InsurancePolicy (policy unresolved)",
    `Claim ${claimRecord.id}`,
    "1 participant",
    `${items.length} item${items.length === 1 ? "" : "s"}`,
  ];
  return {
    status: "completed",
    mode: fsc.mode,
    summary: `${resync ? "Re-synced" : "Opened"} FSC records (${fsc.mode}): ${parts.join(", ")}${warnings > 0 ? `; ${warnings} CRM warning${warnings === 1 ? "" : "s"}` : ""}`,
  };
}
