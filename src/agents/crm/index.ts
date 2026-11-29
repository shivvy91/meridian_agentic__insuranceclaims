/**
 * Salesforce FSC agent (crm-agent): keeps the insurance system of record in step with the claim run.
 *   crm_open   — Account, InsurancePolicy link, Claim, ClaimParticipant, ClaimItems (after intake)
 *   crm_settle — Claim status/amounts, ClaimCoverage, ClaimPaymentSummary (after decision / payment)
 * Record ids land in `claim.crm`; describe-dropped fields become `claim.crm.warnings`.
 */
import type { StepHandler } from "@/core/agent";
import { runCrmOpen } from "./open";
import { runCrmSettle } from "./settle";

export const crmOpenStep: StepHandler = {
  step: "crm_open",
  agent: "crm-agent",
  run: runCrmOpen,
};

export const crmSettleStep: StepHandler = {
  step: "crm_settle",
  agent: "crm-agent",
  run: runCrmSettle,
};

export { accountHolder, runCrmOpen } from "./open";
export { runCrmSettle } from "./settle";
export { FscSession, applyCrmLinks, claimantAccountId, droppedFieldsWarning, mergeUnique, type CrmLinksPatch, type SyncedRecord } from "./sync";
