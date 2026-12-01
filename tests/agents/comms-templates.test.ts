import { describe, expect, it } from "vitest";
import {
  COMMUNICATION_KINDS,
  acceptanceBreakdown,
  buildLetter,
  denialFacts,
  smoothLocationPhrase,
  escapeHtml,
  maskPolicyNumber,
  nextStatusLetterDue,
  safeHttpUrl,
  whyNeeded,
  type LetterContext,
} from "@/agents/comms/templates";
import { loadConfig } from "@/core/config";
import { MDL_902, extendDecisionClock, initComplianceState, markProofOfLoss, profileForState, regulatoryDueAt } from "@/core/regulatory";
import type { ClaimRecord, CommunicationKind, IntakeResult, PaymentRecord, Policy, VerificationResult } from "@/core/types";
import { SAMPLE_POLICIES } from "@/data/policies";
import { getScenario } from "@/data/scenarios";

const NOW = new Date("2026-11-29T15:00:00.000Z");
const insurer = loadConfig().insurer;

const LOSS_TYPES: Record<string, string> = {
  "clean-auto": "collision",
  "water-damage-home": "water_damage",
  "suspicious-theft": "theft",
  "lapsed-policy": "wind_hail",
  "incomplete-renters": "theft",
};

function policyFor(number: string | undefined): Policy | undefined {
  return SAMPLE_POLICIES.find((p) => p.policyNumber === number);
}

function claimFor(scenarioId: string, patch: { intake?: Partial<IntakeResult>; verification?: Partial<VerificationResult>; decision?: ClaimRecord["decision"] } = {}): ClaimRecord {
  const s = getScenario(scenarioId)?.buildSubmission(NOW);
  if (!s) throw new Error(scenarioId);
  const policy = policyFor(s.policyNumber) ?? (scenarioId === "incomplete-renters" ? policyFor("REN-DE-510066") : undefined);
  const intake: IntakeResult = {
    claimant: { name: s.claimantName ?? "Unknown claimant", email: s.claimantEmail, role: "insured" },
    policyNumber: policy?.policyNumber,
    lineOfBusiness: policy?.lineOfBusiness,
    lossDate: s.lossDate,
    lossType: LOSS_TYPES[scenarioId] ?? "other",
    lossLocation: s.lossLocation,
    summary: `Summary for ${scenarioId}.`,
    damagedItems: [],
    estimatedLossCents: s.estimatedLossCents ?? 0,
    injuriesReported: false,
    missingInformation: [],
    completenessScore: 1,
    confidence: 0.9,
    extractedAt: NOW.toISOString(),
    mode: "simulated",
    ...patch.intake,
  };
  const claim: ClaimRecord = {
    id: "CLM-2026-000042",
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    status: "in_progress",
    submission: s,
    intake,
    grades: [],
    crm: { participantIds: [], claimItemIds: [], claimCoverageIds: [], warnings: [] },
    communications: [],
    compliance: initComplianceState({ notificationAt: s.receivedAt, jurisdiction: policy?.state }),
    run: { charterVersion: "1.0.0", steps: [], trace: [] },
  };
  if (patch.verification) {
    claim.verification = {
      policyFound: !!policy,
      policyInForceAtLoss: true,
      covered: true,
      exclusionsTriggered: [],
      fraudSignals: [],
      fraudScore: 0,
      documentChecks: [],
      proofOfLossComplete: false,
      recommendedReserveCents: 0,
      recommendedPayoutCents: 0,
      recommendation: "approve",
      rationale: "",
      confidence: 0.9,
      verifiedAt: NOW.toISOString(),
      mode: "simulated",
      ...patch.verification,
    };
  }
  if (patch.decision) claim.decision = patch.decision;
  return claim;
}

function ctxFor(claim: ClaimRecord, extra: Partial<LetterContext> = {}): LetterContext {
  return {
    claim,
    insurer,
    date: NOW.toISOString(),
    recipientName: claim.intake?.claimant.name ?? "Policyholder",
    delivery: "email",
    policy: policyFor(claim.intake?.policyNumber),
    ...extra,
  };
}

/** Text with any whitespace run collapsed (assertions should not depend on line layout). */
const flat = (s: string) => s.replace(/\s+/g, " ");

describe("escapeHtml", () => {
  it("escapes every HTML-significant character", () => {
    expect(escapeHtml(`<script>alert("x") & 'y' \`z\`</script>`)).toBe("&lt;script&gt;alert(&quot;x&quot;) &amp; &#39;y&#39; &#96;z&#96;&lt;/script&gt;");
  });

  it("escapes already-escaped text again (no entity pass-through) and stringifies non-strings", () => {
    expect(escapeHtml("&amp;")).toBe("&amp;amp;");
    expect(escapeHtml(42)).toBe("42");
    expect(escapeHtml(undefined)).toBe("");
  });

  it("only links http(s) URLs", () => {
    expect(safeHttpUrl("https://meridian-mutual.example")).toBe("https://meridian-mutual.example/");
    expect(safeHttpUrl("javascript:alert(1)")).toBeUndefined();
    expect(safeHttpUrl("not a url")).toBeUndefined();
  });
});

describe("maskPolicyNumber", () => {
  it("keeps only the last four alphanumerics", () => {
    expect(maskPolicyNumber("AUTO-TX-100245")).toBe("••••0245");
    expect(maskPolicyNumber("ab12")).toBe("••••");
    expect(maskPolicyNumber(undefined)).toBe("Not yet confirmed");
  });
});

describe("every letter", () => {
  const claim = claimFor("clean-auto", {
    verification: { coverageMatched: { code: "COLL", name: "Collision", limitCents: 3_500_000, deductibleCents: 50_000 }, recommendedPayoutCents: 268_000 },
    decision: { outcome: "approved", payoutCents: 268_000, decidedAt: NOW.toISOString(), decidedBy: { type: "system", id: "straight-through-policy" } },
  });
  const denied: ClaimRecord = { ...claimFor("lapsed-policy"), decision: { outcome: "denied", payoutCents: 0, provision: "Personal Auto Policy — Policy Period and Territory", decidedAt: NOW.toISOString(), decidedBy: { type: "human", id: "adjuster.lee" } } };

  it.each(COMMUNICATION_KINDS.map((k) => [k]))("%s has the claim number, masked policy, insurer header, contact block and footer — in text and HTML", (kind) => {
    const c = kind === "decision_denial" ? denied : claim;
    const letter = buildLetter(kind as CommunicationKind, ctxFor(c, { infoRequested: ["Police report number"], reason: "We are reviewing the estimate." }));
    const full = c.intake?.policyNumber ?? "";
    for (const body of [letter.text, letter.html]) {
      expect(body).toContain(c.id);
      expect(body).toContain(maskPolicyNumber(full));
      expect(body).not.toContain(full);
      expect(body).toContain(escapeHtml(insurer.name));
      expect(body).toContain(`NAIC Company Code ${insurer.naicCompanyCode}`);
      expect(body).toContain(insurer.claimsPhone);
      expect(body).toContain(insurer.claimsEmail);
      expect(body).toContain(escapeHtml(insurer.claimsHours));
      expect(body).toContain("This letter is not legal advice.");
    }
    expect(letter.subject).toContain(c.id);
  });

  it.each(COMMUNICATION_KINDS.map((k) => [k]))("%s HTML is a self-contained, accessible document", (kind) => {
    const { html } = buildLetter(kind as CommunicationKind, ctxFor(kind === "decision_denial" ? denied : claim));
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<html lang="en">');
    expect(html).toContain("<title>");
    expect(html).toMatch(/<h1[^>]*>/);
    expect(html).toMatch(/<table aria-label="Claim reference"[^>]*><tbody><tr><th scope="row"/);
    // Row headers must live in a data table, never inside a presentational one.
    expect(html).not.toMatch(/<table role="presentation"[^>]*><tbody><tr><th/);
    expect(html).not.toMatch(/<script|<link|<img|<iframe|url\(|\bsrc=/i);
  });

  it("is deterministic", () => {
    expect(buildLetter("acknowledgment", ctxFor(claim))).toEqual(buildLetter("acknowledgment", ctxFor(claim)));
  });

  it("uses a supplied personalized opening in both renderings", () => {
    const opening = "Thanks for telling us about the accident on Lamar — we know a rear-end collision is stressful.";
    const letter = buildLetter("acknowledgment", ctxFor(claim, { opening }));
    expect(letter.text).toContain(opening);
    expect(letter.html).toContain(escapeHtml(opening));
  });
});

describe("acknowledgment (§6A, §6D)", () => {
  const missing = ["Police report number (theft and vandalism losses must be reported to the police)", "Proof of ownership for the stolen items (receipts, photos, serial numbers, or appraisals)", "Signed proof of loss form"];
  const claim = claimFor("incomplete-renters", { intake: { missingInformation: missing, lossDate: undefined } });
  const letter = buildLetter("acknowledgment", ctxFor(claim));

  it("cites §6A and §6D", () => {
    expect(letter.regulatoryRefs).toEqual([MDL_902.ack, MDL_902.forms]);
  });

  it("confirms the notice date, links the proof of loss form and gives instructions for every missing item", () => {
    const text = flat(letter.text);
    expect(text).toContain("Notice of claim received: November 29, 2026");
    expect(text).toContain("Proof of Loss (sworn statement of your claim)");
    expect(text).toContain(`The forms are online — download them at ${insurer.website}/claims/forms`);
    expect(text).not.toMatch(/enclos|attached/i);
    for (const item of missing) expect(text).toContain(item);
    expect(text).toContain("Reply to this email and attach your documents");
    expect(text).toContain("Date of loss: Not yet confirmed");
  });

  it("states the 21-day decision standard and the 45-day status cadence in each clock's day counting", () => {
    // Tomás's renters policy is in Delaware, whose illustrative profile counts only the acknowledgment in
    // business days — the decision and status windows are calendar days (regression: all were "business").
    const text = flat(letter.text);
    expect(text).toContain("within 21 days whether we accept or deny your claim");
    expect(text).toContain("at least every 45 days");
    expect(text).not.toContain("business days");
    const tx = flat(buildLetter("acknowledgment", ctxFor(claimFor("clean-auto"))).text);
    expect(tx).toContain("within 21 days of receiving it whether we accept or deny");
    expect(tx).toContain("at least every 45 days");
    // Kentucky counts every clock in business days.
    const ky = flat(buildLetter("acknowledgment", ctxFor(claimFor("lapsed-policy"))).text);
    expect(ky).toContain("in writing within 21 business days");
    expect(ky).toContain("at least every 45 business days");
  });

  it("uses wording that is true for straight-through claims, and offers help only when items are listed", () => {
    const clean = flat(buildLetter("acknowledgment", ctxFor(claimFor("clean-auto"))).text);
    expect(clean).toContain("We will review your claim and let you know if we need anything else.");
    expect(clean).not.toMatch(/claims professional will review/i);
    expect(clean).not.toContain("If you have trouble getting any of these");
    expect(flat(letter.text)).toContain("If you have trouble getting any of these");
  });

  it("reads naturally when the summary embeds a premises location", () => {
    expect(smoothLocationPhrase("Theft loss reported on an unconfirmed date at Near the insured premises (Apt 4B).")).toBe(
      "Theft loss reported on an unconfirmed date near the insured premises (Apt 4B).",
    );
    expect(smoothLocationPhrase("Fire loss reported at Insured premises (12 Elm St).")).toBe("Fire loss reported at the insured premises (12 Elm St).");
    const c = claimFor("incomplete-renters", { intake: { summary: "Theft loss reported on an unconfirmed date at Near the insured premises (Apt 4B, 210 Market St)." } });
    const text = flat(buildLetter("acknowledgment", ctxFor(c)).text);
    expect(text).toContain("reported on an unconfirmed date near the insured premises");
    expect(text).not.toContain("at Near");
  });

  it("acknowledges that a signed proof of loss is already on file", () => {
    const text = flat(buildLetter("acknowledgment", ctxFor(claimFor("clean-auto"))).text);
    expect(text).toContain("We have your signed proof of loss on file.");
    expect(text).toContain("We have what we need to begin.");
  });

  it("notes that notice to an agent is notice to the insurer", () => {
    expect(flat(buildLetter("acknowledgment", ctxFor(claimFor("lapsed-policy"))).text)).toContain("Notice to your agent counts as notice to us");
  });

  it("switches the instructions to mail/phone when no email is on file", () => {
    const text = flat(buildLetter("acknowledgment", ctxFor(claim, { delivery: "claim_file_notation" })).text);
    expect(text).not.toContain("Reply to this email");
    expect(text).toContain(`Mail copies to ${insurer.mailingAddress}`);
  });
});

describe("info_request (§6D, §7B)", () => {
  const items = getScenario("incomplete-renters")?.scriptedReview?.infoRequested ?? [];
  const letter = buildLetter("info_request", ctxFor(claimFor("incomplete-renters"), { infoRequested: items }));

  it("itemizes exactly what is needed, each with a reason", () => {
    expect(items.length).toBeGreaterThan(3);
    for (const item of items) expect(letter.text).toContain(item);
    expect(letter.text).toContain("Why we need it: This lets us confirm your policy was in force when the loss happened.");
    expect(letter.text).toContain("Why we need it: A police report lets us confirm the details");
    expect(letter.regulatoryRefs).toEqual([MDL_902.forms, MDL_902.moreTime]);
  });

  it("explains how to submit and what happens next", () => {
    const text = flat(letter.text);
    expect(text).toContain("HOW TO SEND IT");
    expect(text).toContain("Please include your claim number, CLM-2026-000042.");
    expect(text).toContain("we will write to you at least every 45 days");
  });

  it("falls back to the intake gaps when no items are given", () => {
    const fallback = buildLetter("info_request", ctxFor(claimFor("incomplete-renters", { intake: { missingInformation: ["Photos of the damage"] } })));
    expect(flat(fallback.text)).toContain("Photos of the damage Why we need it: Photos show us the extent of the damage.");
  });

  it("asks for the sworn proof of loss it lists even when one is already on file, and never says no action is needed", () => {
    const onFile = claimFor("incomplete-renters", { verification: { proofOfLossComplete: true } });
    markProofOfLoss(onFile.compliance, NOW.toISOString());
    const asked = flat(buildLetter("info_request", ctxFor(onFile, { infoRequested: ["A signed, sworn proof of loss", "Photos of the damage"] })).text);
    expect(asked).toContain("FORMS");
    // Says when the first one arrived and that a new or corrected one is wanted, rather than "complete" as if none had come.
    expect(asked).toContain("Proof of Loss (sworn statement of your claim) We received your proof of loss on November 29, 2026; we have asked for a new or corrected one: complete, sign and return it.");
    expect(asked).toContain("A signed, sworn proof of loss Why we need it: Your signed proof of loss is your formal statement of the claim. We need a new or corrected one to finish reviewing your claim.");
    expect(asked).not.toContain("no action needed");
    // The §7A clock already runs from the first one's receipt (and this letter extends it): no fresh 21 days are promised.
    expect(asked).not.toMatch(/within 21 days/);
    expect(asked).toContain("We will tell you in writing whether we accept or deny your claim as soon as our review is complete. Until we decide, we will write to you at least every 45 days");

    // Not asked for, and on file: no Forms section at all, and no promise tied to receiving a proof of loss.
    const notAsked = flat(buildLetter("info_request", ctxFor(onFile, { infoRequested: ["Photos of the damage"] })).text);
    expect(notAsked).not.toContain("FORMS");
    expect(notAsked).not.toContain("no action needed");
    expect(notAsked).not.toMatch(/proof of loss/i);
    expect(notAsked).toContain("as soon as our review is complete");

    // None on file: the form is wanted and the §7A window runs from its receipt.
    const none = flat(buildLetter("info_request", ctxFor(claimFor("incomplete-renters"), { infoRequested: ["Signed proof of loss form"] })).text);
    expect(none).toContain("Complete, sign and return it. Once we have it, we will give you our decision in writing within 21 days.");
    expect(none).toContain("within 21 days after we receive your properly completed proof of loss");
  });

  it("asks a third-party claimant for no proof of loss and promises no window tied to one", () => {
    const thirdParty = claimFor("clean-auto", { intake: { claimant: { name: "Kevin Brandt", email: "kevin.brandt@example.com", role: "third_party" }, lossType: "collision" } });
    thirdParty.submission = { ...thirdParty.submission, attachments: [] };
    const text = flat(
      buildLetter("info_request", ctxFor(thirdParty, { infoRequested: ["A written statement of how the accident happened and who was involved", "A repair estimate or invoice and photos of the damage"] })).text,
    );
    expect(text).toContain(
      "A written statement of how the accident happened and who was involved Why we need it: Our insured's liability coverage pays for damage our insured is legally responsible for, so we need to understand how it happened.",
    );
    expect(text).toContain("A repair estimate or invoice and photos of the damage Why we need it: This lets us confirm the cost to repair or replace what was damaged.");
    expect(text).not.toContain("FORMS");
    expect(text).not.toMatch(/proof of loss/i);
    expect(text).toContain("as soon as our review is complete");
  });
});

describe("whyNeeded", () => {
  const profile = profileForState("TX");
  const amount = "This lets us confirm the cost to repair or replace what was damaged.";
  const owned = "This lets us confirm that you owned the items and what they were worth.";
  const supporting = "Documents that support the amount claimed (estimates, receipts or photos)";

  it("explains amount documents as the amount on a collision or water claim, and as ownership only on a theft", () => {
    expect(whyNeeded(supporting, profile, { lossType: "collision" })).toBe(amount);
    expect(whyNeeded(supporting, profile, { lossType: "water_damage" })).toBe(amount);
    expect(whyNeeded(supporting, profile)).toBe(amount);
    expect(whyNeeded("Receipts for the replacement carpet", profile, { lossType: "water_damage" })).toBe(amount);
    expect(whyNeeded(supporting, profile, { lossType: "theft" })).toBe(owned);
    expect(whyNeeded("Receipts for the stolen laptop", profile, { lossType: "theft" })).toBe(owned);
  });

  it("keeps ownership wording for ownership, serial-number and appraisal requests on any loss", () => {
    for (const lossType of ["theft", "water_damage", "fire", undefined]) {
      expect(whyNeeded("Proof of ownership for the stolen items (receipts, photos, serial numbers, or appraisals)", profile, { lossType })).toBe(owned);
      expect(whyNeeded("Serial number of the television", profile, { lossType })).toBe(owned);
      expect(whyNeeded("An appraisal for the ring", profile, { lossType })).toBe(owned);
    }
  });

  it("leaves the other reasons as they were", () => {
    expect(whyNeeded("Photos of the damage", profile)).toBe("Photos show us the extent of the damage.");
    expect(whyNeeded("A written repair estimate or invoice", profile)).toBe(amount);
    expect(whyNeeded("Estimated amount of the loss (repair estimate, invoice, or replacement cost)", profile)).toBe(amount);
    expect(whyNeeded("Police report number", profile)).toBe("A police report lets us confirm the details of a theft or vandalism loss.");
    expect(whyNeeded("Date and approximate time of the theft", profile)).toBe("This lets us confirm your policy was in force when the loss happened.");
    expect(whyNeeded("Policy number or the address on the policy", profile)).toBe("This lets us confirm which policy covers the loss.");
    expect(whyNeeded("A phone number or email address where we can reach you", profile)).toBe("This lets us reach you quickly about your claim.");
    expect(whyNeeded("Signed proof of loss form", profile)).toBe("Your signed proof of loss is your formal statement of the claim. Once we have it, we will give you our decision in writing within 21 days.");
  });
});

describe("status_update (§7B)", () => {
  it("gives the reasons and promises the next letter within 45 days", () => {
    const claim = claimFor("clean-auto");
    const reason = "We are still waiting for the repair shop's supplemental estimate.";
    const letter = buildLetter("status_update", ctxFor(claim, { reason }));
    const text = flat(letter.text);
    expect(text).toContain(reason);
    expect(letter.regulatoryRefs).toEqual([MDL_902.moreTime]);
    // Cycle 1 is due at notification + 45 days, so the next (cycle 2) is due at notification + 90 days.
    expect(text).toContain("no later than February 27, 2027, and at least every 45 days after that");
  });

  it("lists items still outstanding from an information request", () => {
    const claim = claimFor("incomplete-renters");
    claim.status = "info_requested";
    claim.review = { requestedAt: NOW.toISOString(), reasons: [], history: [{ reviewer: "adjuster.kim", decision: "request_info", infoRequested: ["Police report number"], decidedAt: NOW.toISOString() }] };
    const text = flat(buildLetter("status_update", ctxFor(claim, { reason: "Waiting on documents." })).text);
    expect(text).toContain("WHAT WE STILL NEED FROM YOU");
    expect(text).toContain("Police report number");
  });

  it("computes the next status letter from the claim's 45-day cycle", () => {
    const claim = claimFor("clean-auto");
    const due = nextStatusLetterDue(claim, NOW.toISOString());
    expect(due).toBe(regulatoryDueAt(NOW, 90, "calendar").toISOString());
  });

  it("promises the 45-day letter, not the 90-day one, when this letter is an early more-time notice", () => {
    const claim = claimFor("water-damage-home");
    markProofOfLoss(claim.compliance, NOW.toISOString());
    const day18 = new Date(NOW.getTime() + 18 * 86_400_000).toISOString();
    expect(nextStatusLetterDue(claim, day18)).toBe(regulatoryDueAt(NOW, 45, "calendar").toISOString());
    // Once the decision clock is extended, the next status letter is an ordinary 45-day letter.
    extendDecisionClock(claim.compliance.clocks, day18);
    expect(nextStatusLetterDue(claim, new Date(NOW.getTime() + 43 * 86_400_000).toISOString())).toBe(regulatoryDueAt(NOW, 90, "calendar").toISOString());
  });
});

describe("decision_acceptance (§7A)", () => {
  it("shows the approved amount and the loss → deductible → limit breakdown", () => {
    const claim = claimFor("clean-auto", {
      verification: { coverageMatched: { code: "COLL", name: "Collision", limitCents: 3_500_000, deductibleCents: 50_000 }, recommendedPayoutCents: 268_000 },
      decision: { outcome: "approved", payoutCents: 268_000, decidedAt: NOW.toISOString(), decidedBy: { type: "system", id: "straight-through-policy" } },
    });
    const letter = buildLetter("decision_acceptance", ctxFor(claim));
    const text = flat(letter.text);
    expect(letter.subject).toContain("$2,680.00");
    expect(text).toContain("Amount of loss claimed: $3,180.00");
    expect(text).toContain("Less your deductible: −$500.00");
    expect(text).toContain("Amount after your deductible: $2,680.00");
    expect(text).toContain("Coverage limit: $35,000.00");
    expect(text).toContain("Approved payment: $2,680.00");
    expect(text.indexOf("Less your deductible")).toBeLessThan(text.indexOf("Coverage limit"));
    expect(text).toContain("by subtracting your $500.00 deductible from the amount of your loss and paying up to your Collision limit of $35,000.00");
    expect(text).toContain("electronically");
    expect(text).not.toContain("does not exceed your");
    expect(letter.regulatoryRefs).toEqual([MDL_902.decision]);
  });

  it("shows a reviewer adjustment explicitly", () => {
    const claim = claimFor("water-damage-home", {
      verification: { coverageMatched: { code: "DWELL", name: "Coverage A — Dwelling", limitCents: 48_000_000, deductibleCents: 100_000 }, recommendedPayoutCents: 1_750_000 },
      decision: { outcome: "approved", payoutCents: 1_620_000, decidedAt: NOW.toISOString(), decidedBy: { type: "human", id: "adjuster.lee" } },
    });
    const b = acceptanceBreakdown(claim);
    expect(b).toMatchObject({ calculatedCents: 1_750_000, adjustmentCents: -130_000, payoutCents: 1_620_000 });
    const text = flat(buildLetter("decision_acceptance", ctxFor(claim)).text);
    expect(text).toContain("Calculated amount: $17,500.00");
    expect(text).toContain("Adjustment after review: −$1,300.00");
    expect(text).toContain("we reduced the calculated amount by $1,300.00");
  });

  it("explains a downward adjustment (partial denial): plain-language basis by reason code, and the provision the reviewer cited", () => {
    const provision = "HO-3 Section I — Conditions: Loss Settlement (like kind and quality)";
    const claim = claimFor("water-damage-home", {
      verification: { coverageMatched: { code: "DWELL", name: "Coverage A — Dwelling", limitCents: 48_000_000, deductibleCents: 100_000 }, recommendedPayoutCents: 1_750_000 },
      decision: { outcome: "approved", payoutCents: 1_620_000, decidedAt: NOW.toISOString(), decidedBy: { type: "human", id: "adjuster.lee" } },
    });
    claim.review = {
      requestedAt: NOW.toISOString(),
      reasons: [],
      history: [],
      final: { reviewer: "adjuster.lee", decision: "adjust", approvedPayoutCents: 1_620_000, reasonCode: "BETTERMENT_REMOVED", notes: "internal note: cabinet hardware", denialProvision: provision, decidedAt: NOW.toISOString() },
    };
    const letter = buildLetter("decision_acceptance", ctxFor(claim));
    const text = flat(letter.text);
    expect(text).toContain("WHY THE AMOUNT WAS REDUCED");
    expect(text).toContain("The estimate included upgrades beyond like kind and quality (betterment).");
    expect(text).toContain("loss settlement terms");
    expect(text).toContain(`"${provision}"`);
    expect(letter.html).toContain(escapeHtml(provision));
    // Reviewer notes are internal and never quoted to the claimant.
    expect(text).not.toContain("internal note");

    // Without a reason code or provision, the letter still explains how to get the detail.
    delete claim.review.final?.reasonCode;
    delete claim.review.final?.denialProvision;
    const bare = flat(buildLetter("decision_acceptance", ctxFor(claim)).text);
    expect(bare).toContain("we reduced the calculated amount by $1,300.00.");
    expect(bare).toContain("call or write to us for a detailed explanation");
    expect(bare).not.toContain("based on the following provision");
  });

  it("applies the deductible before the limit (regression: the limit was applied first)", () => {
    const claim = claimFor("clean-auto", {
      intake: { estimatedLossCents: 5_000_000 },
      verification: { coverageMatched: { code: "COLL", name: "Collision", limitCents: 3_500_000, deductibleCents: 50_000 } },
      decision: { outcome: "approved", payoutCents: 3_500_000, decidedAt: NOW.toISOString(), decidedBy: { type: "human", id: "a" } },
    });
    const text = flat(buildLetter("decision_acceptance", ctxFor(claim)).text);
    expect(text).toContain("Amount after your deductible: $49,500.00");
    expect(text).toContain("Capped at your coverage limit: $35,000.00");
    expect(acceptanceBreakdown(claim)).toMatchObject({ calculatedCents: 3_500_000, adjustmentCents: 0, limitApplied: true });
  });

  it("shows special limits from verification after the deductible", () => {
    const description = "Special limit — theft of jewelry, watches, furs, precious and semiprecious stones ($1,500)";
    const claim = claimFor("suspicious-theft", {
      intake: { estimatedLossCents: 2_400_000 },
      verification: {
        coverageMatched: { code: "PERS_PROP", name: "Coverage C — Personal Property", limitCents: 10_000_000, deductibleCents: 250_000 },
        specialLimitsApplied: [{ category: "jewelry_watches_furs", description, limitCents: 150_000, subjectLossCents: 2_400_000 }],
        recommendedPayoutCents: 150_000,
      },
      decision: { outcome: "approved", payoutCents: 150_000, decidedAt: NOW.toISOString(), decidedBy: { type: "human", id: "a" } },
    });
    expect(acceptanceBreakdown(claim)).toMatchObject({ calculatedCents: 150_000, adjustmentCents: 0, limitApplied: false });
    const text = flat(buildLetter("decision_acceptance", ctxFor(claim)).text);
    expect(text).toContain("Amount after your deductible: $21,500.00");
    expect(text).toContain(`${description}: Limited to $1,500.00 (applies to $24,000.00 of the loss)`);
    expect(text).toContain("Amount after special limits: $1,500.00");
    expect(text).toContain("Approved payment: $1,500.00");
    expect(text).not.toContain("Adjustment after review");
    expect(text.indexOf("Less your deductible")).toBeLessThan(text.indexOf(description));
    expect(text).toContain("applying the special limit your policy sets for some kinds of property");
  });

  it("says the deductible explains a $0 approval only when 0 < loss ≤ deductible", () => {
    const coverage = { code: "COLL", name: "Collision", limitCents: 3_500_000, deductibleCents: 50_000 };
    const zero = { outcome: "approved" as const, payoutCents: 0, decidedAt: NOW.toISOString(), decidedBy: { type: "human" as const, id: "a" } };
    const small = flat(buildLetter("decision_acceptance", ctxFor(claimFor("clean-auto", { intake: { estimatedLossCents: 40_000 }, verification: { coverageMatched: coverage }, decision: zero }))).text);
    expect(small).toContain("Because the amount of your loss does not exceed your $500.00 deductible, no payment is due on this claim.");
    for (const loss of [0, 318_000]) {
      const other = flat(buildLetter("decision_acceptance", ctxFor(claimFor("clean-auto", { intake: { estimatedLossCents: loss }, verification: { coverageMatched: coverage }, decision: zero }))).text);
      expect(other).not.toContain("does not exceed your");
      expect(other).toContain("Based on our review, no payment is due on this claim.");
    }
  });
});

describe("decision_denial (§7A)", () => {
  const provision = getScenario("suspicious-theft")?.scriptedReview?.denialProvision ?? "";
  const claim = claimFor("suspicious-theft", {
    verification: {
      recommendation: "investigate",
      documentChecks: [
        { check: "Police report", passed: false, detail: "No police report on file" },
        { check: "Proof of ownership", passed: false, detail: "No receipts, appraisals or other proof of ownership" },
        { check: "Date of loss established", passed: true, detail: "ok" },
      ],
      fraudSignals: [{ code: "EARLY_LOSS_AFTER_INCEPTION", severity: "high", detail: "Loss 8 days after inception" }],
    },
    decision: { outcome: "denied", payoutCents: 0, provision, decidedAt: NOW.toISOString(), decidedBy: { type: "human", id: "siu.ortega" } },
  });
  const letter = buildLetter("decision_denial", ctxFor(claim));
  const text = flat(letter.text);

  it("quotes the specific provision relied on (text and escaped HTML)", () => {
    expect(provision).toContain("Duties After Loss");
    expect(text).toContain(`"${provision}"`);
    expect(letter.html).toContain(escapeHtml(provision));
    expect(letter.regulatoryRefs).toEqual([MDL_902.decision]);
  });

  it("states the facts relied on without internal fraud-scoring language", () => {
    expect(text).toContain("No police report on file.");
    expect(text).toContain("No receipts, appraisals or other proof of ownership.");
    expect(text).not.toMatch(/fraud|EARLY_LOSS|score/i);
  });

  it("does not list the internal proofs-of-loss status as a fact relied on", () => {
    const c = structuredClone(claim);
    c.verification?.documentChecks.push({ check: "Proofs of loss (MDL-902 §7A)", passed: false, detail: "Proofs of loss not yet received" });
    const facts = denialFacts(c, policyFor(c.intake?.policyNumber), provision);
    expect(facts).toContain("No police report on file.");
    expect(facts.join(" ")).not.toMatch(/proofs? of loss/i);
  });

  it("explains the right to submit more information and the state insurance department", () => {
    expect(text).toContain("please send it to us. We will review it and tell you in writing whether it changes our decision");
    expect(text).toContain("you may contact your state's insurance department");
    const rights = text.slice(text.indexOf("YOUR RIGHTS"), text.indexOf("Sincerely,"));
    expect(rights).not.toMatch(/\d{3}-\d{4}/);
  });

  it("explains a policy-period denial with the policy dates", () => {
    const lapsed = claimFor("lapsed-policy", {
      verification: { policyInForceAtLoss: false, covered: false },
      decision: { outcome: "denied", payoutCents: 0, provision: "Personal Auto Policy — Policy Period and Territory (loss occurred after the policy expired/lapsed)", decidedAt: NOW.toISOString(), decidedBy: { type: "human", id: "adjuster.lee" } },
    });
    const facts = denialFacts(lapsed, policyFor("AUTO-KY-410552"), lapsed.decision?.provision ?? "");
    expect(facts).toHaveLength(1);
    expect(facts[0]).toContain("after the policy period ended");
    expect(facts[0]).toContain("policy status as lapsed");
  });

  it("adds the exclusion's plain-language description when the provision is a policy exclusion", () => {
    const flood = policyFor("HO3-CO-220931")?.exclusions.find((e) => /flood/i.test(e.provision))?.provision ?? "";
    expect(flood).not.toBe("");
    const c = claimFor("water-damage-home", {
      verification: { covered: false, exclusionsTriggered: [{ provision: flood, reason: "The report describes surface water entering the basement." }] },
      decision: { outcome: "denied", payoutCents: 0, provision: flood, decidedAt: NOW.toISOString(), decidedBy: { type: "human", id: "a" } },
    });
    const t = flat(buildLetter("decision_denial", ctxFor(c)).text);
    expect(t).toContain("In plain terms, this provision excludes: Flood, surface water");
    expect(t).toContain("The report describes surface water entering the basement.");
  });
});

describe("payment_confirmation", () => {
  function paidClaim(status: "processing" | "posted", mode: "mock" | "live" = "mock"): ClaimRecord {
    const claim = claimFor("clean-auto", { decision: { outcome: "approved", payoutCents: 268_000, decidedAt: NOW.toISOString(), decidedBy: { type: "system", id: "x" } } });
    claim.payment = {
      rail: "stripe_global_payouts",
      mode,
      recipientId: "acct_mock_1",
      outboundPaymentId: "obp_mock_123",
      amountCents: 268_000,
      currency: "usd",
      status,
      idempotencyKey: `${claim.id}:payout:v1`,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
      statementDescriptor: "MERIDIAN CLM",
    };
    return claim;
  }

  it("a posted payout reads as sent: amount, payout reference and when to call if it hasn't arrived", () => {
    const letter = buildLetter("payment_confirmation", ctxFor(paidClaim("posted")));
    const text = flat(letter.text);
    expect(letter.subject).toBe("Payment sent for claim CLM-2026-000042: $2,680.00");
    expect(text).toContain("YOUR PAYMENT HAS BEEN SENT");
    expect(text).toContain("Amount paid: $2,680.00");
    expect(text).toContain("Payment reference: obp_mock_123");
    expect(text).toContain("Status: Sent to your bank");
    expect(text).not.toMatch(/on its way|Delivered/i);
    // Sunday Nov 29 + 3 business days → Wednesday Dec 2.
    expect(text).toContain("If yours hasn't arrived by December 2, 2026");
    expect(text).toContain("On your bank statement: MERIDIAN CLM");
  });

  it("a processing payout reads as on its way, with the expected arrival date", () => {
    const letter = buildLetter("payment_confirmation", ctxFor(paidClaim("processing")));
    const text = flat(letter.text);
    expect(letter.subject).toBe("Payment on its way for claim CLM-2026-000042: $2,680.00");
    expect(text).toContain("YOUR PAYMENT IS ON ITS WAY");
    expect(text).toContain("Your claim payment is on its way.");
    expect(text).toContain("Status: On its way to your bank");
    expect(text).toContain("Expected to arrive: By December 2, 2026");
    expect(text).not.toMatch(/We've sent|has been sent|Amount paid/);
  });

  it("omits the bank-statement descriptor for live payouts (the live adapter does not send one)", () => {
    const text = flat(buildLetter("payment_confirmation", ctxFor(paidClaim("posted", "live"))).text);
    expect(text).not.toContain("On your bank statement");
    expect(text).toContain("Payment reference: obp_mock_123");
  });

  type EarlierAttempt = NonNullable<PaymentRecord["previousAttempts"]>[number];
  const earlier = (outboundPaymentId: string, status: EarlierAttempt["status"], updatedAt: string, v = 1): EarlierAttempt => ({
    outboundPaymentId,
    status,
    failureReason: "Returned by the receiving bank (scripted cohort reversal)",
    idempotencyKey: `CLM-2026-000042:payout:v${v}`,
    updatedAt,
  });
  function reissuedClaim(status: PaymentRecord["status"], previousAttempts: EarlierAttempt[]): ClaimRecord {
    const claim = paidClaim(status === "processing" ? "processing" : "posted");
    const attempt = previousAttempts.length + 1;
    claim.payment = { ...claim.payment!, status, outboundPaymentId: "obp_mock_456", idempotencyKey: `${claim.id}:payout:v${attempt}`, attempt, previousAttempts };
    return claim;
  }

  it("a payout re-issued after the bank returned the first one is titled as re-sent and names the returned payment (regression: an identical second 'Payment sent' letter)", () => {
    const letter = buildLetter("payment_confirmation", ctxFor(reissuedClaim("posted", [earlier("obp_mock_123", "returned", "2026-11-28T18:00:00.000Z")])));
    const text = flat(letter.text);
    expect(letter.subject).toBe("Payment re-sent for claim CLM-2026-000042: $2,680.00");
    expect(text).toContain("YOUR PAYMENT HAS BEEN RE-SENT");
    const notice = "Your earlier payment (reference obp_mock_123) was returned by your bank on November 28, 2026. This payment replaces it; you have not been paid twice.";
    expect(text).toContain(notice);
    expect(letter.html).toContain(notice);
    // The notice comes before the payment details, which show this payment, not the returned one.
    expect(text.indexOf(notice)).toBeLessThan(text.indexOf("Amount paid: $2,680.00"));
    expect(text).toContain("Payment reference: obp_mock_456");
    expect(text).toContain("Status: Sent to your bank");
    // The provider's internal reason stays in the claim file.
    expect(text).not.toContain("scripted cohort reversal");
  });

  it("earlier attempts that failed or were canceled never reached the claimant, so the letter is the first-payment letter, byte for byte", () => {
    const first = paidClaim("posted");
    first.payment = { ...first.payment!, outboundPaymentId: "obp_mock_456" };
    const reissued = reissuedClaim("posted", [earlier("obp_mock_100", "failed", "2026-11-27T18:00:00.000Z"), earlier("obp_mock_123", "canceled", "2026-11-28T18:00:00.000Z", 2)]);
    expect(buildLetter("payment_confirmation", ctxFor(reissued))).toEqual(buildLetter("payment_confirmation", ctxFor(first)));
  });

  it("names every returned payout; a replacement in transit reads as on its way; a replacement that failed again does not claim to replace anything", () => {
    const returnedTwice = [earlier("obp_mock_100", "returned", "2026-11-25T18:00:00.000Z"), earlier("obp_mock_123", "returned", "2026-11-28T18:00:00.000Z", 2)];
    const inTransit = buildLetter("payment_confirmation", ctxFor(reissuedClaim("processing", returnedTwice)));
    const text = flat(inTransit.text);
    expect(inTransit.subject).toBe("Replacement payment on its way for claim CLM-2026-000042: $2,680.00");
    expect(text).toContain("YOUR REPLACEMENT PAYMENT IS ON ITS WAY");
    expect(text).toContain(
      "Your earlier payments (references obp_mock_100, obp_mock_123) were returned by your bank, most recently on November 28, 2026. This payment replaces them; you have not been paid twice.",
    );
    expect(text).toContain("Expected to arrive: By December 2, 2026");

    const failedAgain = buildLetter("payment_confirmation", ctxFor(reissuedClaim("failed", returnedTwice.slice(1))));
    expect(failedAgain.subject).toBe("Payment update for claim CLM-2026-000042: $2,680.00");
    expect(failedAgain.text).not.toMatch(/re-sent|replaces|paid twice/);
  });
});

describe("untrusted claimant text", () => {
  it("is escaped in HTML everywhere it is interpolated", () => {
    const evil = `<img src=x onerror="alert(1)"><script>steal()</script>`;
    const claim = claimFor("incomplete-renters", { intake: { summary: evil, lossLocation: evil, missingInformation: [evil] } });
    claim.intake = { ...(claim.intake as IntakeResult), claimant: { name: `Eve ${evil}`, role: "insured" } };
    for (const kind of ["acknowledgment", "info_request"] as const) {
      const { html, text } = buildLetter(kind, ctxFor(claim, { recipientName: `Eve ${evil}`, infoRequested: [evil], opening: evil }));
      expect(html).not.toContain("<script>");
      expect(html).not.toMatch(/<img/i);
      expect(html).toContain("&lt;script&gt;steal()&lt;/script&gt;");
      expect(text).toContain("<script>steal()</script>");
    }
  });

  it("handles a claim with no intake yet", () => {
    const claim = claimFor("clean-auto");
    delete claim.intake;
    claim.compliance = initComplianceState({ notificationAt: claim.submission.receivedAt });
    markProofOfLoss(claim.compliance, NOW.toISOString());
    const letter = buildLetter("acknowledgment", ctxFor(claim, { recipientName: "Unknown claimant" }));
    expect(letter.text).toContain("Dear Policyholder,");
    expect(letter.text).toContain("Policy number: ••••0245");
  });
});
