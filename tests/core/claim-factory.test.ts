import { describe, expect, it, vi } from "vitest";

vi.mock("@/agents/registry", async () => {
  const { ALL_STEPS, NODE_AGENTS } = await import("./fakes");
  return {
    STEP_ORDER: ALL_STEPS,
    STEP_HANDLERS: Object.fromEntries(ALL_STEPS.map((id) => [id, { step: id, agent: NODE_AGENTS[id], run: async () => ({ status: "completed", summary: "", mode: "system" }) }])),
    AGENT_ROSTER: [],
  };
});

import { CLAIM_ID_PATTERN, createClaimRecord, formatClaimId, parseFnolSubmission } from "@/core/claim-factory";
import { getDatabase } from "@/core/db";
import { regulatoryDueAt } from "@/core/regulatory";
import { ValidationError } from "@/core/errors";
import type { FnolSubmission } from "@/core/types";
import { DEMO_SCENARIOS, getScenario } from "@/data/scenarios";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stubCharter } from "./fakes";

const NOW = new Date();
const freshDb = () => getDatabase(mkdtempSync(join(tmpdir(), "meridian-factory-")));
const submissionFor = (id: string): FnolSubmission => {
  const s = getScenario(id);
  if (!s) throw new Error(id);
  return s.buildSubmission(NOW);
};

function validationIssues(fn: () => unknown): string[] {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ValidationError);
    return (err as ValidationError).issues.map((i) => i.path);
  }
  throw new Error("expected a ValidationError");
}

describe("parseFnolSubmission", () => {
  it("accepts every demo scenario and normalizes timestamps to canonical UTC ISO", () => {
    for (const scenario of DEMO_SCENARIOS) {
      const parsed = parseFnolSubmission(scenario.buildSubmission(NOW), NOW);
      expect(parsed.narrative.length).toBeGreaterThan(0);
      expect(parsed.receivedAt).toBe(new Date(parsed.receivedAt).toISOString());
    }
    const parsed = parseFnolSubmission({ ...submissionFor("clean-auto"), receivedAt: "2026-03-01", lossDate: "2026-02-27T10:00:00-06:00" }, NOW);
    expect(parsed.receivedAt).toBe("2026-03-01T00:00:00.000Z");
    expect(parsed.lossDate).toBe("2026-02-27T16:00:00.000Z");
  });

  it("trims strings and treats blank optional fields as not provided", () => {
    const parsed = parseFnolSubmission({ ...submissionFor("clean-auto"), narrative: "  Hit a deer.  ", policyNumber: "   ", claimantEmail: "", lossLocation: "" }, NOW);
    expect(parsed.narrative).toBe("Hit a deer.");
    expect(parsed).not.toHaveProperty("policyNumber");
    expect(parsed).not.toHaveProperty("claimantEmail");
    expect(parsed).not.toHaveProperty("lossLocation");
  });

  it("rejects an empty or oversized narrative", () => {
    expect(validationIssues(() => parseFnolSubmission({ ...submissionFor("clean-auto"), narrative: "   " }, NOW))).toContain("narrative");
    expect(validationIssues(() => parseFnolSubmission({ ...submissionFor("clean-auto"), narrative: "x".repeat(20_001) }, NOW))).toContain("narrative");
    expect(() => parseFnolSubmission({ ...submissionFor("clean-auto"), narrative: "x".repeat(20_000) }, NOW)).not.toThrow();
  });

  it("rejects invalid timestamps, a future notification, and bad field types", () => {
    const base = submissionFor("clean-auto");
    expect(validationIssues(() => parseFnolSubmission({ ...base, receivedAt: "yesterday" }, NOW))).toContain("receivedAt");
    expect(validationIssues(() => parseFnolSubmission({ ...base, receivedAt: "2026-02-30T10:00:00" }, NOW))).toContain("receivedAt");
    expect(validationIssues(() => parseFnolSubmission({ ...base, receivedAt: new Date(NOW.getTime() + 3 * 86_400_000).toISOString() }, NOW))).toContain("receivedAt");
    expect(validationIssues(() => parseFnolSubmission({ ...base, lossDate: "not-a-date" }, NOW))).toContain("lossDate");
    expect(validationIssues(() => parseFnolSubmission({ ...base, claimantEmail: "nope" }, NOW))).toContain("claimantEmail");
    expect(validationIssues(() => parseFnolSubmission({ ...base, estimatedLossCents: -1 }, NOW))).toContain("estimatedLossCents");
    expect(validationIssues(() => parseFnolSubmission({ ...base, estimatedLossCents: 12.5 }, NOW))).toContain("estimatedLossCents");
    expect(validationIssues(() => parseFnolSubmission({ ...base, channel: "fax" }, NOW))).toContain("channel");
    expect(validationIssues(() => parseFnolSubmission({ ...base, attachments: [{ name: "x.pdf", kind: "selfie" }] }, NOW))).toContain("attachments.0.kind");
  });

  it("reports every problem at once with a readable message", () => {
    try {
      parseFnolSubmission({ channel: "web" }, NOW);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError);
      const e = err as ValidationError;
      expect(e.issues.map((i) => i.path).sort()).toEqual(["narrative", "receivedAt"]);
      expect(e.message).toMatch(/^Invalid FNOL submission: /);
      expect(e.httpStatus).toBe(400);
    }
  });
});

describe("createClaimRecord", () => {
  it("assigns sequential CLM-<YYYY>-<6 digit> ids from the db sequence", async () => {
    const db = freshDb();
    const a = await createClaimRecord(db, submissionFor("clean-auto"), stubCharter(), NOW);
    const b = await createClaimRecord(db, submissionFor("water-damage-home"), stubCharter(), () => NOW);
    expect(a.id).toBe(formatClaimId(NOW.getUTCFullYear(), 1));
    expect(b.id).toBe(formatClaimId(NOW.getUTCFullYear(), 2));
    expect(a.id).toMatch(CLAIM_ID_PATTERN);
    expect(formatClaimId(2026, 123)).toBe("CLM-2026-000123");
  });

  it("skips ids that already exist in the store", async () => {
    const db = freshDb();
    const first = await createClaimRecord(db, submissionFor("clean-auto"), stubCharter(), NOW);
    await db.collection("claims").upsert(first);
    await db.collection("claims").upsert({ ...first, id: formatClaimId(NOW.getUTCFullYear(), 2) });
    const next = await createClaimRecord(db, submissionFor("clean-auto"), stubCharter(), NOW);
    expect(next.id).toBe(formatClaimId(NOW.getUTCFullYear(), 3));
  });

  it("builds a pending run over every step with its owning agent and the charter version", async () => {
    const claim = await createClaimRecord(freshDb(), submissionFor("clean-auto"), stubCharter("3.1.0"), NOW);
    expect(claim.status).toBe("received");
    expect(claim.run.charterVersion).toBe("3.1.0");
    expect(claim.run.trace).toEqual([]);
    expect(claim.run.steps.map((s) => s.id)).toEqual([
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
    ]);
    expect(claim.run.steps.every((s) => s.status === "pending" && s.attempts === 0)).toBe(true);
    expect(claim.run.steps.find((s) => s.id === "human_review")?.agent).toBe("human");
    expect(claim.run.steps.find((s) => s.id === "verify")?.agent).toBe("verification-agent");
    expect(claim.crm).toEqual({ participantIds: [], claimItemIds: [], claimCoverageIds: [], warnings: [] });
    expect(claim.communications).toEqual([]);
    expect(claim.grades).toEqual([]);
    expect(claim.createdAt).toBe(NOW.toISOString());
  });

  it("opens MDL-902 clocks at notification, with the policy state's profile when the number resolves", async () => {
    const auto = await createClaimRecord(freshDb(), submissionFor("clean-auto"), stubCharter(), NOW);
    expect(auto.compliance.jurisdiction).toBe("TX");
    expect(auto.compliance.profileId).toBe("NAIC-MDL-902");
    const ack = auto.compliance.clocks.find((c) => c.key === "ack_15d");
    expect(ack?.startedAt).toBe(auto.submission.receivedAt);
    // Due at the end of the 15th calendar day after notification (MDL-902 §3: Days = calendar days).
    expect(ack?.dueAt).toBe(regulatoryDueAt(auto.submission.receivedAt, 15, "calendar").toISOString());
    expect(auto.compliance.clocks.map((c) => c.key).sort()).toEqual(["ack_15d", "status_45d"]);

    const lapsed = await createClaimRecord(freshDb(), submissionFor("lapsed-policy"), stubCharter(), NOW);
    expect(lapsed.compliance.jurisdiction).toBe("KY");
    expect(lapsed.compliance.profileId).toBe("KY-806-KAR-12-095");

    const renters = await createClaimRecord(freshDb(), submissionFor("incomplete-renters"), stubCharter(), NOW);
    expect(renters.compliance.jurisdiction).toBe("UNKNOWN");
    expect(renters.compliance.profileId).toBe("NAIC-MDL-902");
  });

  it("validates at runtime even when called with untyped data", async () => {
    await expect(createClaimRecord(freshDb(), { channel: "web" } as unknown as FnolSubmission, stubCharter(), NOW)).rejects.toBeInstanceOf(ValidationError);
  });
});
