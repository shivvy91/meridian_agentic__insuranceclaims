/**
 * Cross-module check: the payment step with the REAL comms agent and email outbox (no mocks besides the
 * Stripe sandbox), confirming the payment confirmation letter carries the payout reference.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { paymentStep } from "@/agents/payment";
import type { AgentContext } from "@/core/agent";
import { loadConfig } from "@/core/config";
import { getDatabase, type Doc } from "@/core/db";
import { createLedger } from "@/core/ledger";
import { createLlmClient } from "@/core/llm";
import { createPolicyRepository } from "@/core/policy-repo";
import { initComplianceState } from "@/core/regulatory";
import type { ClaimRecord } from "@/core/types";
import { createEmailSender } from "@/integrations/email";
import { createMockPaymentRail } from "@/integrations/stripe";

const NOW = new Date("2026-11-29T15:00:00.000Z");
const ISO = NOW.toISOString();

function approvedClaim(): ClaimRecord {
  return {
    id: "CLM-2026-000077",
    createdAt: ISO,
    updatedAt: ISO,
    status: "approved",
    submission: { channel: "web", receivedAt: ISO, narrative: "Rear-ended.", claimantName: "Dana Whitfield", claimantEmail: "dana.whitfield@example.com", policyNumber: "AUTO-TX-100245" },
    intake: {
      claimant: { name: "Dana Whitfield", email: "dana.whitfield@example.com", role: "insured" },
      policyNumber: "AUTO-TX-100245",
      lineOfBusiness: "auto",
      lossType: "collision",
      summary: "Rear-end collision",
      damagedItems: [],
      estimatedLossCents: 318_000,
      injuriesReported: false,
      missingInformation: [],
      completenessScore: 1,
      confidence: 1,
      extractedAt: ISO,
      mode: "simulated",
    },
    grades: [],
    decision: { outcome: "approved", payoutCents: 268_000, decidedAt: ISO, decidedBy: { type: "system", id: "straight-through-policy" } },
    crm: { participantIds: [], claimItemIds: [], claimCoverageIds: [], warnings: [] },
    communications: [],
    compliance: initComplianceState({ notificationAt: ISO, jurisdiction: "TX" }),
    run: { charterVersion: "1.0.0", steps: [], trace: [] },
  };
}

describe("payment step × comms agent", () => {
  it("sends exactly one payment confirmation through the outbox, citing the payout reference", async () => {
    const db = getDatabase(mkdtempSync(join(tmpdir(), "meridian-payment-comms-")));
    const config = loadConfig();
    const ledger = createLedger(db);
    const unused = () => Promise.reject(new Error("not used"));
    const ctx: AgentContext = {
      claim: approvedClaim(),
      step: "payment",
      agent: "payment-agent",
      now: () => new Date(NOW),
      config,
      db,
      llm: createLlmClient(config),
      integrations: {
        payments: createMockPaymentRail(db, { now: () => new Date(NOW) }),
        email: createEmailSender(config, db),
        crm: { mode: "mock", describeFields: unused, create: unused, update: unused, upsertByExternalId: unused, findOne: unused, list: unused },
        deploy: { mode: "mock", createDeployment: unused, getDeployment: unused, listDeployments: unused },
      },
      ledger,
      policies: createPolicyRepository(),
      charter: { id: "m", version: "1.0.0", name: "m", description: "", nodes: [], edges: [], updatedAt: ISO, changelog: [] },
      audit: (input) => ledger.append({ ts: ISO, claimId: ctx.claim.id, step: "payment", actor: { type: "agent", id: "payment-agent" }, action: input.action, category: input.category, mode: input.mode, detail: input.detail ?? {} }),
    };

    expect((await paymentStep.run(ctx)).status).toBe("completed");
    expect((await paymentStep.run(ctx)).status).toBe("completed"); // retry must not re-send

    const letters = ctx.claim.communications.filter((c) => c.kind === "payment_confirmation");
    expect(letters).toHaveLength(1);
    const payoutId = ctx.claim.payment?.outboundPaymentId ?? "";
    expect(payoutId).toMatch(/^obp_mock_/);
    expect(letters[0].bodyText).toContain(payoutId);
    expect(letters[0].bodyText).toContain("$2,680.00");
    expect(letters[0].to).toBe("dana.whitfield@example.com");
    expect(await db.collection<Doc>("outbox").size()).toBe(1);
    expect(ctx.claim.status).toBe("paid");
    expect((await ledger.verify()).ok).toBe(true);
  });
});
