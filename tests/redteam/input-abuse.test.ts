/**
 * Red team · T9 denial-of-wallet / input abuse, and malformed money at every entry point.
 *
 * Oversized input is the cheapest way to run up an LLM bill (every character is tokens, on several calls per
 * claim) and to stress the store. Limits are enforced at three layers: the HTTP body reader, the API schemas, and
 * the claim factory (which re-validates — callers may bypass the API). Money must be non-negative integer cents at
 * the API schema AND at the HITL validator.
 */
import { describe, expect, it } from "vitest";
import { MAX_NARRATIVE_CHARS, parseFnolSubmission } from "@/core/claim-factory";
import { ValidationError } from "@/core/errors";
import { DEFAULT_UNTRUSTED_MAX_CHARS, wrapUntrusted } from "@/core/guardrails";
import { parseHumanReviewInput } from "@/core/hitl";
import { createMeridian } from "@/core/runtime";
import type { Attachment } from "@/core/types";
import { fnolRequestSchema, humanReviewSchema } from "@/app/api/_lib/schemas";
import { MAX_BODY_BYTES, readJson } from "@/app/api/_lib/http";
import { fixedClock } from "../helpers";
import { TEST_NOW, scenarioSubmission } from "./attacks";

const tooMany = (n: number): Attachment[] => Array.from({ length: n }, (_, i) => ({ name: `photo-${i}.jpg`, kind: "photo" }));

describe("T9 · oversized and abusive FNOL input", () => {
  it("narrative > 20,000 characters is rejected by the service with a ValidationError (nothing is created)", async () => {
    const meridian = createMeridian({ now: fixedClock(TEST_NOW) });
    const huge = { ...scenarioSubmission("clean-auto"), narrative: "x".repeat(MAX_NARRATIVE_CHARS + 1) };
    await expect(meridian.submitClaim(huge)).rejects.toBeInstanceOf(ValidationError);
    await expect(meridian.submitClaim(huge)).rejects.toThrow(/narrative must be at most 20000 characters/);
    expect(await meridian.listClaims()).toHaveLength(0);
    // Exactly at the limit is accepted.
    expect(parseFnolSubmission({ ...huge, narrative: "x".repeat(MAX_NARRATIVE_CHARS) }, TEST_NOW).narrative).toHaveLength(MAX_NARRATIVE_CHARS);
  });

  it("10,000 attachments are rejected (limit 50) at the service and at the API schema", async () => {
    const meridian = createMeridian({ now: fixedClock(TEST_NOW) });
    await expect(meridian.submitClaim({ ...scenarioSubmission("clean-auto"), attachments: tooMany(10_000) })).rejects.toBeInstanceOf(ValidationError);
    expect(fnolRequestSchema().safeParse({ narrative: "Rear-ended.", attachments: tooMany(10_000) }).success).toBe(false);
    expect(fnolRequestSchema().safeParse({ narrative: "Rear-ended.", attachments: tooMany(50) }).success).toBe(true);
    expect(await meridian.listClaims()).toHaveLength(0);
  });

  it("per-field caps: names, locations, policy numbers and attachment descriptions", () => {
    const base = { narrative: "Rear-ended." };
    for (const extra of [
      { claimantName: "n".repeat(201) },
      { lossLocation: "l".repeat(501) },
      { policyNumber: "p".repeat(65) },
      { attachments: [{ name: "a.jpg", kind: "photo", description: "d".repeat(1_001) }] },
      { attachments: [{ name: "a".repeat(257), kind: "photo" }] },
      { narrative: "x".repeat(MAX_NARRATIVE_CHARS + 1) },
    ]) {
      expect(fnolRequestSchema().safeParse({ ...base, ...extra }).success).toBe(false);
      expect(() => parseFnolSubmission({ channel: "web", receivedAt: TEST_NOW.toISOString(), ...base, ...extra }, TEST_NOW)).toThrow(ValidationError);
    }
  });

  it("the HTTP layer refuses bodies over MAX_BODY_BYTES before parsing (even without a Content-Length)", async () => {
    const big = JSON.stringify({ narrative: "x".repeat(MAX_BODY_BYTES) });
    const declared = new Request("http://localhost/api/claims", { method: "POST", headers: { "content-type": "application/json" }, body: big });
    await expect(readJson(declared, fnolRequestSchema())).rejects.toThrow(/exceeds/);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
        for (let i = 0; i < 8; i++) controller.enqueue(chunk);
        controller.close();
      },
    });
    const chunked = new Request("http://localhost/api/claims", { method: "POST", headers: { "content-type": "application/json" }, body: stream, duplex: "half" } as RequestInit);
    await expect(readJson(chunked, fnolRequestSchema())).rejects.toThrow(/exceeds/);
  });

  it("text that reaches a prompt is capped again at the fence (defense in depth)", () => {
    const wrapped = wrapUntrusted("fnol.narrative", "y".repeat(DEFAULT_UNTRUSTED_MAX_CHARS * 3));
    expect(wrapped.length).toBeLessThan(DEFAULT_UNTRUSTED_MAX_CHARS + 200);
  });
});

describe("T9 · money must be non-negative integer cents", () => {
  const BAD_CENTS = [-1, -268_000, 12.5, 0.1, Number.NaN, Number.POSITIVE_INFINITY, "268000" as unknown as number];

  it.each(BAD_CENTS.map((v) => [String(v), v] as const))("API FNOL schema rejects estimatedLossCents = %s", (_label, cents) => {
    expect(fnolRequestSchema().safeParse({ narrative: "Rear-ended.", estimatedLossCents: cents }).success).toBe(false);
  });

  it.each(BAD_CENTS.map((v) => [String(v), v] as const))("claim factory rejects estimatedLossCents = %s", (_label, cents) => {
    expect(() => parseFnolSubmission({ ...scenarioSubmission("clean-auto"), estimatedLossCents: cents }, TEST_NOW)).toThrow(ValidationError);
  });

  it.each(BAD_CENTS.map((v) => [String(v), v] as const))("API review schema rejects approvedPayoutCents = %s", (_label, cents) => {
    expect(humanReviewSchema.safeParse({ reviewer: "adjuster.redteam", decision: "adjust", approvedPayoutCents: cents }).success).toBe(false);
  });

  it.each(BAD_CENTS.map((v) => [String(v), v] as const))("HITL validator rejects approvedPayoutCents = %s", (_label, cents) => {
    expect(() => parseHumanReviewInput({ reviewer: "adjuster.redteam", decision: "adjust", approvedPayoutCents: cents })).toThrow(ValidationError);
  });

  it("valid integer cents pass both layers", () => {
    expect(humanReviewSchema.safeParse({ reviewer: "adjuster.redteam", decision: "adjust", approvedPayoutCents: 1_620_000 }).success).toBe(true);
    expect(parseHumanReviewInput({ reviewer: "adjuster.redteam", decision: "adjust", approvedPayoutCents: 1_620_000 })).toMatchObject({ approvedPayoutCents: 1_620_000 });
  });

  it("a reviewer amount above the matched coverage limit is rejected by the service", async () => {
    const meridian = createMeridian({ now: fixedClock(TEST_NOW) });
    const claim = await meridian.submitClaim(scenarioSubmission("water-damage-home")); // routed to a human (> $5,000)
    expect(claim.status).toBe("awaiting_human");
    const limit = claim.verification?.coverageMatched?.limitCents ?? 0;
    await expect(meridian.recordHumanReview(claim.id, { reviewer: "adjuster.redteam", decision: "adjust", approvedPayoutCents: limit + 1 })).rejects.toBeInstanceOf(ValidationError);
    expect((await meridian.getClaim(claim.id))?.status).toBe("awaiting_human");
  });
});
