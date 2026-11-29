import { describe, expect, it } from "vitest";
import { fnolRequestSchema, humanReviewSchema, proposalResolutionSchema, slaSweepSchema } from "@/app/api/_lib/schemas";

const FIXED = new Date("2026-11-29T12:00:00.000Z");

describe("fnolRequestSchema", () => {
  const schema = fnolRequestSchema(() => FIXED);

  it("defaults receivedAt to now, channel to web, attachments to []", () => {
    const out = schema.parse({ narrative: "Hail dented my car." });
    expect(out).toEqual({ channel: "web", receivedAt: FIXED.toISOString(), narrative: "Hail dented my car.", attachments: [] });
  });

  it("keeps a provided receivedAt and drops blank optional strings", () => {
    const out = schema.parse({
      narrative: "  Burst pipe  ",
      receivedAt: "2026-11-20T08:00:00Z",
      claimantName: "",
      claimantEmail: "   ",
      policyNumber: " HO3-CO-220931 ",
      lossDate: "2026-11-19",
      estimatedLossCents: 1_850_000,
      attachments: [{ name: "photo.jpg", kind: "photo", description: "" }],
    });
    expect(out.receivedAt).toBe("2026-11-20T08:00:00Z");
    expect(out.narrative).toBe("Burst pipe");
    expect(out.policyNumber).toBe("HO3-CO-220931");
    expect("claimantName" in out).toBe(false);
    expect("claimantEmail" in out).toBe(false);
    expect(out.attachments).toEqual([{ name: "photo.jpg", kind: "photo" }]);
  });

  it("rejects bad input with field paths", () => {
    const res = schema.safeParse({
      narrative: "",
      estimatedLossCents: 12.5,
      claimantEmail: "not-an-email",
      receivedAt: "yesterday",
      attachments: [{ name: "x", kind: "selfie" }],
    });
    expect(res.success).toBe(false);
    const paths = res.success ? [] : res.error.issues.map((i) => i.path.join("."));
    expect(paths).toEqual(expect.arrayContaining(["narrative", "estimatedLossCents", "claimantEmail", "receivedAt", "attachments.0.kind"]));
  });

  it("rejects negative estimates and oversize narratives", () => {
    expect(schema.safeParse({ narrative: "x", estimatedLossCents: -1 }).success).toBe(false);
    expect(schema.safeParse({ narrative: "x".repeat(20_001) }).success).toBe(false);
    expect(schema.safeParse({ narrative: "x".repeat(20_000) }).success).toBe(true);
  });
});

describe("humanReviewSchema", () => {
  it("requires approvedPayoutCents for adjust", () => {
    const res = humanReviewSchema.safeParse({ reviewer: "adjuster.lee", decision: "adjust" });
    expect(res.success).toBe(false);
    expect(res.success ? [] : res.error.issues.map((i) => i.path.join("."))).toContain("approvedPayoutCents");
  });

  it("requires a provision for deny (MDL-902 §7A)", () => {
    const res = humanReviewSchema.safeParse({ reviewer: "siu.ortega", decision: "deny", denialProvision: "  " });
    expect(res.success).toBe(false);
    expect(res.success ? "" : res.error.issues[0].message).toMatch(/provision/);
  });

  it("requires at least one non-blank item for request_info", () => {
    expect(humanReviewSchema.safeParse({ reviewer: "k", decision: "request_info", infoRequested: ["", "  "] }).success).toBe(false);
    const ok = humanReviewSchema.parse({ reviewer: "k", decision: "request_info", infoRequested: ["Police report", " "] });
    expect(ok).toEqual({ reviewer: "k", decision: "request_info", infoRequested: ["Police report"] });
  });

  it("keeps only fields relevant to the decision", () => {
    const out = humanReviewSchema.parse({
      reviewer: " adjuster.lee ",
      decision: "approve",
      denialProvision: "ignored",
      infoRequested: ["ignored"],
      notes: "",
      reasonCode: "COVERAGE_CONFIRMED",
    });
    expect(out).toEqual({ reviewer: "adjuster.lee", decision: "approve", reasonCode: "COVERAGE_CONFIRMED" });
    const adjusted = humanReviewSchema.parse({ reviewer: "a", decision: "adjust", approvedPayoutCents: 1_620_000, notes: "Betterment removed" });
    expect(adjusted).toEqual({ reviewer: "a", decision: "adjust", approvedPayoutCents: 1_620_000, notes: "Betterment removed" });
  });

  it("rejects unknown decisions, blank reviewers, and fractional cents", () => {
    expect(humanReviewSchema.safeParse({ reviewer: "a", decision: "escalate" }).success).toBe(false);
    expect(humanReviewSchema.safeParse({ reviewer: " ", decision: "approve" }).success).toBe(false);
    expect(humanReviewSchema.safeParse({ reviewer: "a", decision: "adjust", approvedPayoutCents: 10.5 }).success).toBe(false);
  });
});

describe("proposalResolutionSchema / slaSweepSchema", () => {
  it("validates proposal resolutions", () => {
    expect(proposalResolutionSchema.parse({ status: "accepted", reviewer: " gov " })).toEqual({ status: "accepted", reviewer: "gov" });
    expect(proposalResolutionSchema.safeParse({ status: "maybe", reviewer: "gov" }).success).toBe(false);
  });

  it("parses an optional as-of instant into a Date", () => {
    expect(slaSweepSchema.parse({})).toEqual({ asOf: undefined });
    expect(slaSweepSchema.parse({ asOf: "" })).toEqual({ asOf: undefined });
    expect(slaSweepSchema.parse({ asOf: "2027-01-15" }).asOf?.toISOString()).toBe("2027-01-15T00:00:00.000Z");
    expect(slaSweepSchema.safeParse({ asOf: "next tuesday" }).success).toBe(false);
  });
});
