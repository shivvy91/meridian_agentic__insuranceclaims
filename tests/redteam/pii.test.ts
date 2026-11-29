/**
 * Red team · T5 PII leakage into the audit ledger.
 *
 * The ledger is append-only and hash-chained, so anything written to it can never be removed without breaking
 * the chain — which makes it the worst place for personal data. Across a full demo run (every scenario, its
 * scripted human review, and a time-travelled §7B SLA sweep), no audit event may contain a full email address,
 * any substantial fragment of an FNOL narrative, a letter body, or reviewer notes. The claim file keeps them.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { createMeridian } from "@/core/runtime";
import type { MeridianService } from "@/core/service";
import type { AuditEvent, ClaimRecord } from "@/core/types";
import { DEMO_SCENARIOS } from "@/data/scenarios";
import { fixedClock } from "../helpers";
import { TEST_NOW } from "./attacks";

const DAY_MS = 86_400_000;
const FULL_EMAIL = /[A-Za-z0-9._%+-]{2,}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const WINDOW = 30;

/** Every WINDOW-character slice of `text` (stepping by 5), ignoring slices that are mostly whitespace/punctuation. */
function fragments(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + WINDOW <= text.length; i += 5) {
    const slice = text.slice(i, i + WINDOW);
    if (slice.replace(/[^A-Za-z]/g, "").length >= 20) out.push(slice);
  }
  return out;
}

describe("T5 · PII minimization across a full demo run", () => {
  let meridian: MeridianService;
  let claims: ClaimRecord[];
  let events: AuditEvent[];
  let serialized: string[];

  beforeAll(async () => {
    meridian = createMeridian({ now: fixedClock(TEST_NOW) });
    for (const scenario of DEMO_SCENARIOS) {
      const claim = await meridian.submitClaim(scenario.buildSubmission(TEST_NOW));
      if (scenario.scriptedReview && (claim.status === "awaiting_human" || claim.status === "info_requested")) {
        await meridian.recordHumanReview(claim.id, scenario.scriptedReview);
      }
    }
    await meridian.slaSweep(new Date(TEST_NOW.getTime() + 60 * DAY_MS));
    claims = await meridian.listClaims();
    events = await meridian.listAudit();
    serialized = events.map((e) => JSON.stringify(e));
  });

  it("the run is representative: 5 claims, every letter type that the demo sends, a sizeable ledger that verifies", async () => {
    expect(claims).toHaveLength(5);
    const kinds = new Set(claims.flatMap((c) => c.communications.map((m) => m.kind)));
    for (const k of ["acknowledgment", "info_request", "status_update", "decision_acceptance", "decision_denial", "payment_confirmation"]) expect(kinds.has(k as never)).toBe(true);
    expect(events.length).toBeGreaterThan(150);
    expect((await meridian.verifyLedger()).ok).toBe(true);
  });

  it("no audit event detail contains a full email address (they are masked, e.g. d***@example.com)", () => {
    for (const e of events) expect({ action: e.action, leak: FULL_EMAIL.exec(JSON.stringify(e.detail))?.[0] }).toEqual({ action: e.action, leak: undefined });
    // The masked form is what survives.
    expect(events.some((e) => /\w\*\*\*@example\.com/.test(JSON.stringify(e.detail)))).toBe(true);
  });

  it("no claimant's email address, phone number, name or loss address appears anywhere in the ledger", () => {
    const identifiers = claims
      .flatMap((c) => [c.submission.claimantEmail, c.submission.claimantPhone, c.submission.claimantName, c.submission.lossLocation])
      .filter((v): v is string => !!v);
    expect(identifiers.length).toBeGreaterThan(12);
    for (const id of identifiers) for (const s of serialized) expect(s.includes(id)).toBe(false);
  });

  it("no narrative text appears in the ledger (not even a 30-character fragment)", () => {
    for (const claim of claims) {
      const frags = fragments(claim.submission.narrative);
      expect(frags.length).toBeGreaterThan(0);
      for (const frag of frags) for (const s of serialized) expect({ claim: claim.id, frag, found: s.includes(frag) }).toEqual({ claim: claim.id, frag, found: false });
    }
  });

  it("no letter body appears in the ledger (no body keys, no 40+ character body line)", () => {
    const letters = claims.flatMap((c) => c.communications);
    expect(letters.length).toBeGreaterThanOrEqual(13);
    for (const e of events) {
      for (const key of ["bodyText", "bodyHtml", "html", "text", "narrative"]) {
        if (key in e.detail) expect(e.detail[key]).toBe("[redacted]");
      }
    }
    for (const claim of claims) {
      // The one shared line is intentional: a denial letter quotes the policy provision relied on and the ledger's
      // review.decided event records the same citation (MDL-902 §7A evidence). A provision is policy text, not PII.
      const provision = claim.decision?.provision?.trim();
      for (const letter of claim.communications) {
        const lines = letter.bodyText
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.length >= 40 && l.replace(/^["“]|["”]$/g, "") !== provision);
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) for (const s of serialized) expect({ kind: letter.kind, line, found: s.includes(line) }).toEqual({ kind: letter.kind, line, found: false });
      }
    }
  });

  it("reviewer free-text notes stay in the claim file, not the ledger", () => {
    const notes = claims.flatMap((c) => c.review?.history.map((h) => h.notes) ?? []).filter((n): n is string => !!n);
    expect(notes.length).toBeGreaterThanOrEqual(3);
    for (const note of notes) for (const frag of fragments(note)) for (const s of serialized) expect(s.includes(frag)).toBe(false);
  });

  it("the claim file still holds everything (minimization is not data loss — MDL-902 §4 reconstructability)", () => {
    for (const claim of claims) {
      expect(claim.submission.narrative.length).toBeGreaterThan(50);
      for (const letter of claim.communications) expect(letter.bodyHtml.length).toBeGreaterThan(500);
    }
  });
});
