/**
 * Agent roster + step-handler registry. The import names below are the cross-module contract:
 * each agent module MUST export exactly these StepHandlers.
 */
import type { AgentDescriptor, StepHandler } from "@/core/agent";
import { humanReviewStep } from "@/core/hitl";
import type { StepId } from "@/core/types";
import { gradeStep } from "./assayer";
import { acknowledgeStep, decisionNoticeStep } from "./comms";
import { complianceCloseStep } from "./compliance";
import { crmOpenStep, crmSettleStep } from "./crm";
import { intakeStep } from "./intake";
import { paymentStep } from "./payment";
import { verifyStep } from "./verification";

/** Execution order of the default Process Charter. Steps decide for themselves whether they apply (skip). */
export const STEP_ORDER: StepId[] = [
  "intake",
  "crm_open",
  "acknowledge",
  "verify",
  "grade",
  "human_review",
  "decision_notice",
  "payment",
  "crm_settle",
  "compliance_close",
];

export const STEP_HANDLERS: Record<StepId, StepHandler> = {
  intake: intakeStep,
  crm_open: crmOpenStep,
  acknowledge: acknowledgeStep,
  verify: verifyStep,
  grade: gradeStep,
  human_review: humanReviewStep,
  decision_notice: decisionNoticeStep,
  payment: paymentStep,
  crm_settle: crmSettleStep,
  compliance_close: complianceCloseStep,
};

export const AGENT_ROSTER: AgentDescriptor[] = [
  {
    id: "intake-agent",
    name: "Submission Agent",
    kind: "ai",
    role: "FNOL intake & claim submission",
    description:
      "Reads the first notice of loss from any channel, extracts a structured claim (claimant, loss, damaged items, estimates), flags missing information, and submits it into the workflow.",
    steps: ["intake"],
    tools: ["Claude (structured outputs)", "Policy book lookup"],
    liveEnv: ["ANTHROPIC_API_KEY"],
  },
  {
    id: "verification-agent",
    name: "Verification Agent",
    kind: "ai",
    role: "Coverage, document & fraud verification",
    description:
      "Independently checks the submission against the policy: in force at date of loss, matching coverage, limits and deductible, exclusions, documents, duplicate and fraud signals — and recommends approve / deny / investigate with a payable amount.",
    steps: ["verify"],
    tools: ["Claude (structured outputs)", "Policy book", "Claims history"],
    liveEnv: ["ANTHROPIC_API_KEY"],
  },
  {
    id: "assayer-agent",
    name: "Assayer Agent",
    kind: "governance",
    role: "Process Charter conformance & grading",
    description:
      "Holds the governed Process Charter for claims adjudication, replays each claim's execution trace against it, grades every agent's work across six dimensions, routes the claim (straight-through vs human review), and turns human corrections into proposed charter changes via the Calibration Log.",
    steps: ["grade", "compliance_close"],
    tools: ["Process Charter", "Calibration Log", "Claude (structured outputs)"],
    liveEnv: ["ANTHROPIC_API_KEY"],
  },
  {
    id: "crm-agent",
    name: "Salesforce FSC Agent",
    kind: "integration",
    role: "System-of-record orchestration",
    description:
      "Creates and maintains the Financial Services Cloud insurance records for each claim — Account, InsurancePolicy, Claim, ClaimParticipant, ClaimItem, ClaimCoverage, ClaimPaymentSummary — using describe-driven field mapping and idempotent external-id upserts.",
    steps: ["crm_open", "crm_settle"],
    tools: ["Salesforce REST API (sObjects, describe, SOQL)"],
    liveEnv: ["SALESFORCE_INSTANCE_URL", "SALESFORCE_CLIENT_ID", "SALESFORCE_CLIENT_SECRET", "MERIDIAN_LIVE_INTEGRATIONS=salesforce"],
  },
  {
    id: "comms-agent",
    name: "Communications Agent",
    kind: "ai",
    role: "Regulatory correspondence",
    description:
      "Drafts and sends claimant correspondence that satisfies NAIC MDL-902: acknowledgment with forms and instructions (§6A/§6D), information requests, 45-day status letters (§7B), and written acceptance/denial citing the specific policy provision (§7A).",
    steps: ["acknowledge", "decision_notice"],
    tools: ["Claude (structured outputs)", "Letter templates", "Resend email API"],
    liveEnv: ["ANTHROPIC_API_KEY", "RESEND_API_KEY", "MERIDIAN_LIVE_INTEGRATIONS=email"],
  },
  {
    id: "payment-agent",
    name: "Stripe Payment Agent",
    kind: "integration",
    role: "Claim disbursement on the payment rail",
    description:
      "Disburses approved claim payments through Stripe Global Payouts (v2 Outbound Payments) with idempotency keys, tracks payout status via webhooks, and confirms payment to the claimant.",
    steps: ["payment"],
    tools: ["Stripe v2 Money Management API", "Stripe webhooks"],
    liveEnv: ["STRIPE_SECRET_KEY", "STRIPE_FINANCIAL_ACCOUNT_ID", "STRIPE_API_VERSION", "MERIDIAN_LIVE_INTEGRATIONS=stripe"],
  },
  {
    id: "compliance-agent",
    name: "Compliance Agent",
    kind: "governance",
    role: "Audit trail & regulatory attestation",
    description:
      "Owns the hash-chained audit ledger and MDL-902 timeliness clocks, sweeps open claims for due status letters and breaches, and attests each closed claim file is complete and tamper-evident (§4).",
    steps: ["compliance_close"],
    tools: ["Audit ledger (SHA-256 chain)", "SLA clocks", "Vercel Cron"],
    liveEnv: ["CRON_SECRET"],
  },
  {
    id: "ops-agent",
    name: "Vercel Ops Agent",
    kind: "integration",
    role: "Deployment & platform health",
    description:
      "Runs platform health checks (ledger integrity, integration modes, SLA backlog), triggers and monitors Vercel deployments, and operates the scheduled compliance sweep.",
    steps: [],
    tools: ["Vercel REST API (deployments)", "Vercel Cron"],
    liveEnv: ["VERCEL_TOKEN", "VERCEL_PROJECT_ID", "MERIDIAN_LIVE_INTEGRATIONS=vercel"],
  },
];
