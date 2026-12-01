/**
 * The full Proving Cohort (seed 7, two waves, every builder) through the real pipeline: its counts, and the letters its
 * scripted information requests send.
 *
 * Regressions pinned here: claimants who sent a signed proof of loss with their FNOL were asked for "A signed, sworn
 * proof of loss" again, so the information request contradicted the acknowledgment and promised a decision "within 21
 * days after we receive your properly completed proof of loss" while the §7A clock was already running; a third-party
 * claimant was asked for a sworn proof of loss under the insured's Duties After Loss condition; amount documents on a
 * collision or water claim were explained as proof that "you owned the items"; and the planted-effects line said all
 * 18 waiting referrals were inside the 60 days an insured has to send a proof of loss.
 *
 * Seeding the full cohort takes about a minute (every ledger append rewrites the audit file).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { makeInsightDeps } from "../helpers";
import { DEFAULT_ROUTING } from "@/agents/assayer/charter";
import { proofOfLossComplete } from "@/agents/verification/rules";
import type { ClaimRecord, CohortResult, CommunicationRecord } from "@/core/types";
import { PROOF_OF_LOSS_WINDOW_DAYS, REASON_CODES, SUPPORTING_DOCUMENTS_ITEM, infoRequestItems, proofOfLossOnFile } from "@/insights/cohort/reviewers";

const FULL_COHORT_TIMEOUT_MS = 600_000;

const flat = (s: string) => s.replace(/\s+/g, " ");
const requests = (c: ClaimRecord) => (c.review?.history ?? []).filter((h) => h.decision === "request_info");
const letters = (c: ClaimRecord, kind: CommunicationRecord["kind"]) => c.communications.filter((m) => m.kind === kind).sort((a, b) => a.sentAt.localeCompare(b.sentAt));

describe("the full Proving Cohort: counts and information-request letters", () => {
  let result: CohortResult;
  let claims: ClaimRecord[];

  beforeAll(async () => {
    const { meridian } = makeInsightDeps({ config: { routing: { ...DEFAULT_ROUTING } } });
    result = await meridian.seedCohort({ seed: 7, waves: 2 });
    claims = (await meridian.listClaims()).sort((a, b) => a.id.localeCompare(b.id));
  }, FULL_COHORT_TIMEOUT_MS);

  it("keeps its counts: 70 claims, 49 scripted reviews (28 decisions, 21 information requests), 47 closed, 23 open, 11 denials", () => {
    // Updated (third-party fix): CLM-2026-000018 is no longer approved and paid; its held review is an information
    // request (was 29 decisions, 20 requests, 48 closed, 22 open, 18 waiting on information).
    expect(result.claims).toBe(70);
    expect(claims).toHaveLength(70);
    expect(result.reviews).toBe(49);
    const history = claims.flatMap((c) => c.review?.history ?? []);
    expect(history).toHaveLength(49);
    expect(history.filter((h) => h.decision === "request_info")).toHaveLength(21);
    expect(history.filter((h) => h.decision !== "request_info")).toHaveLength(28);
    const status = (s: ClaimRecord["status"]) => claims.filter((c) => c.status === s);
    expect(status("closed")).toHaveLength(47);
    expect(status("info_requested")).toHaveLength(19);
    expect(status("awaiting_human")).toHaveLength(4);
    for (const c of status("awaiting_human")) expect(c.review?.history ?? [], c.id).toEqual([]);
    expect(claims.filter((c) => c.decision?.outcome === "denied")).toHaveLength(11);
    expect(claims.filter((c) => c.decision?.outcome === "approved")).toHaveLength(36);
  });

  it("never approves, pays or writes an acceptance to a third-party claimant; the held third-party review stays an open, breached clock", () => {
    const thirdParty = claims.filter((c) => c.intake?.claimant.role === "third_party");
    expect(thirdParty.map((c) => [c.id, c.submission.scenario])).toEqual([
      ["CLM-2026-000018", "cohort:A:auto-third-party-claimant"],
      ["CLM-2026-000036", "cohort:B:auto-third-party-claimant"],
    ]);
    for (const c of thirdParty) {
      expect(c.verification, c.id).toMatchObject({ recommendation: "investigate", covered: true, recommendedPayoutCents: 0, recommendedReserveCents: 0 });
      expect(c.verification?.rationale, c.id).toContain("No first-party amount is payable to a third-party claimant");
      expect(c.status, c.id).toBe("info_requested");
      expect(c.decision, c.id).toBeUndefined();
      expect(c.payment, c.id).toBeUndefined();
      expect(c.review?.history.map((h) => h.decision), c.id).toEqual(["request_info"]);
      expect(letters(c, "decision_acceptance"), c.id).toEqual([]);
      expect(letters(c, "payment_confirmation"), c.id).toEqual([]);
      for (const m of c.communications) expect(flat(m.bodyText), `${c.id} ${m.kind}`).not.toMatch(/your deductible|your Collision limit|your coverage limit|paying up to/i);
    }

    // CLM-2026-000018 is still one of the three planted late reviews: its late action was the information request,
    // after the decision due date, so the decision clock stays breached (never met) and the breach is still recorded.
    const held = result.status.plantedEffects?.find((l) => /held until after the decision due date/.test(l)) ?? "";
    expect(held.match(/CLM-\d{4}-\d{6}/g)).toEqual(["CLM-2026-000018", "CLM-2026-000019", "CLM-2026-000057", "CLM-2026-000018"]);
    expect(held).toContain(
      "The held action on CLM-2026-000018 was an information request, not a decision: a referral the script does not clear (a third-party claimant's). Its decision clock is recorded as breached and the claim is still waiting (status info_requested), with no decision on file.",
    );
    const clm18 = claims.find((c) => c.id === "CLM-2026-000018");
    const clock = clm18?.compliance.clocks.find((k) => k.key === "decision_21d");
    expect(clock).toMatchObject({ status: "breached" });
    expect(clock?.satisfiedAt).toBeUndefined();
    expect(clock?.extendedAt).toBeUndefined();
    expect(Date.parse(clm18?.review?.history[0]?.decidedAt ?? "")).toBeGreaterThan(Date.parse(clock?.dueAt ?? ""));
    expect(clm18?.review?.history[0]?.reasonCode).toBe(REASON_CODES.thirdPartyRequest);
    // The three planted breaches are still the only breached decision clocks in the cohort.
    const breached = claims.filter((c) => c.compliance.clocks.some((k) => k.key === "decision_21d" && k.status === "breached")).map((c) => c.id);
    expect(breached).toEqual(["CLM-2026-000018", "CLM-2026-000019", "CLM-2026-000057"]);
    for (const id of ["CLM-2026-000019", "CLM-2026-000057"]) expect(claims.find((c) => c.id === id)?.status, id).toBe("closed");
  });

  it("never asks for a proof of loss that is on file, and the request never contradicts the acknowledgment", () => {
    const asked = claims.filter((c) => requests(c).length > 0);
    expect(asked).toHaveLength(21);
    let onFileCount = 0;
    for (const c of asked) {
      const items = requests(c).flatMap((h) => h.infoRequested ?? []);
      const [request] = letters(c, "info_request");
      expect(request, c.id).toBeDefined();
      const text = flat(request.bodyText);
      if (proofOfLossOnFile(c)) {
        onFileCount += 1;
        expect(items.filter((i) => /proof of loss/i.test(i)), c.id).toEqual([]);
        expect(text, c.id).not.toContain("Complete, sign and return");
        expect(text, c.id).not.toContain("after we receive your properly completed proof of loss");
        expect(text, c.id).toContain("We will tell you in writing whether we accept or deny your claim as soon as our review is complete.");
      }
      // Whatever the acknowledgment said is on file is not asked for again in the same words.
      const [ack] = letters(c, "acknowledgment");
      const ackText = ack ? flat(ack.bodyText) : "";
      if (ackText.includes("We have your signed proof of loss on file.") || ackText.includes("serve as your proof of loss")) {
        expect(text, c.id).not.toMatch(/proof of loss/i);
      }
    }
    // The six claimants who sent a signed form, and the auto claims whose estimate and photos count as proofs of loss.
    expect(onFileCount).toBeGreaterThanOrEqual(12);
  });

  it("every acknowledgment reads the proof of loss as verification then did, and promises the §7A clock that then ran", () => {
    let documents = 0;
    for (const c of claims) {
      const [ack] = letters(c, "acknowledgment");
      if (!ack || !c.intake) continue;
      const text = flat(ack.bodyText);
      const thirdParty = c.intake.claimant.role === "third_party";
      const complete = proofOfLossComplete(c.submission, c.intake);
      if (c.verification) expect(c.verification.proofOfLossComplete, c.id).toBe(complete);
      const clock = c.compliance.clocks.find((k) => k.key === "decision_21d");
      if (complete) {
        // Verification started the 21 days at the notice of loss, and the acknowledgment said so before it ran.
        expect(clock?.startedAt, c.id).toBe(c.submission.receivedAt);
        expect(text, c.id).toMatch(/we will tell you in writing within 21 (?:business )?days of receiving (?:it|them) whether we accept or deny your claim/);
        expect(text, c.id).not.toContain("Complete, sign and return");
        expect(text, c.id).not.toContain("Once we receive your properly completed");
        if (!c.submission.attachments?.some((a) => a.kind === "proof_of_loss")) {
          documents += 1;
          if (!thirdParty) expect(text, c.id).toContain("serve as your proof of loss, so you do not need to complete this form unless we ask you for it.");
        }
      } else {
        // No proofs of loss with the notice: no §7A clock until a decision letter opens it, and no 21 days promised from the notice.
        if (clock) expect(clock.startedAt, c.id).toBe([...letters(c, "decision_acceptance"), ...letters(c, "decision_denial")][0]?.sentAt);
        expect(text, c.id).not.toMatch(/within 21 (?:business )?days of receiving/);
        if (!thirdParty) expect(text, c.id).toContain("Once we receive your properly completed and signed proof of loss");
      }
    }
    // The auto and property claims whose repair estimate and photos count as proofs of loss (about 30 in the cohort).
    expect(documents).toBeGreaterThanOrEqual(20);
  });

  it("never puts the insured's proof of loss or policy duties to a third-party claimant, in any letter", () => {
    const thirdParty = claims.filter((c) => c.intake?.claimant.role === "third_party");
    expect(thirdParty.length).toBeGreaterThan(0);
    for (const c of thirdParty) {
      const sent = [...letters(c, "acknowledgment"), ...letters(c, "info_request"), ...letters(c, "status_update")];
      expect(sent.length, c.id).toBeGreaterThan(0);
      for (const m of sent) {
        const text = flat(m.bodyText);
        expect(text, `${c.id} ${m.kind}`).not.toMatch(/proof of loss|Duties After Loss|Complete, sign and return|\byour policy\b/i);
      }
      const ack = flat(letters(c, "acknowledgment")[0]?.bodyText ?? "");
      expect(ack, c.id).toContain("WHAT A CLAIM AGAINST OUR INSURED NEEDS");
    }
  });

  it("gives the Duties After Loss 60 days only to homeowners and renters insureds asked for a sworn proof of loss, with one date per claim", () => {
    const sentence = /Your policy's Duties After Loss condition gives you (\d+) days after our request to send us your signed, sworn proof of loss/;
    const dateOf = (text: string) => /please send it by ([A-Z][a-z]+ \d{1,2}, \d{4})\./.exec(text)?.[1];
    let told = 0;
    for (const c of claims) {
      const property = c.intake?.claimant.role !== "third_party" && (c.intake?.lineOfBusiness === "homeowners" || c.intake?.lineOfBusiness === "renters");
      const signed = c.submission.attachments?.some((a) => a.kind === "proof_of_loss") ?? false;
      const dates = new Set<string>();
      for (const m of [...letters(c, "acknowledgment"), ...letters(c, "info_request")]) {
        const text = flat(m.bodyText);
        const asked = m.kind === "info_request" ? requests(c).some((h) => (h.infoRequested ?? []).some((i) => /proof of loss/i.test(i))) : (c.intake?.missingInformation ?? []).some((i) => /proof of loss/i.test(i));
        const match = sentence.exec(text);
        if (!property || signed) {
          expect(match, `${c.id} ${m.kind}`).toBeNull();
          continue;
        }
        if (asked) {
          expect(match?.[1], `${c.id} ${m.kind}`).toBe(String(PROOF_OF_LOSS_WINDOW_DAYS));
          told += 1;
        }
        const date = dateOf(text);
        if (match && date) dates.add(date);
      }
      // The days run from the first request, so the acknowledgment and the request give the same date.
      expect(dates.size, c.id).toBeLessThanOrEqual(1);
    }
    expect(told).toBeGreaterThanOrEqual(6);
  });

  it("explains a request for amount documents as an amount request, except on a theft", () => {
    const item = "Documents that support the amount claimed (estimates, receipts or photos)";
    expect(SUPPORTING_DOCUMENTS_ITEM).toBe(item);
    const seen = new Set<string>();
    for (const c of claims) {
      for (const m of [...letters(c, "info_request"), ...letters(c, "status_update")]) {
        const text = flat(m.bodyText);
        if (!text.includes(item)) continue;
        const theft = c.intake?.lossType === "theft";
        seen.add(theft ? "theft" : (c.intake?.lossType ?? "unknown"));
        const why = theft ? "This lets us confirm that you owned the items and what they were worth." : "This lets us confirm the cost to repair or replace what was damaged.";
        expect(text, `${c.id} ${m.kind}`).toContain(`${item} Why we need it: ${why}`);
      }
    }
    // The cohort asks for them on collision, water-damage and theft claims alike.
    expect([...seen].sort()).toEqual(["collision", "theft", "water_damage"]);
  });

  it("asks the third-party claimant for what a liability claim needs, under its own reason code, with no proof of loss", () => {
    const thirdParty = claims.filter((c) => c.intake?.claimant.role === "third_party" && requests(c).length > 0);
    expect(thirdParty.map((c) => c.submission.scenario)).toEqual(["cohort:A:auto-third-party-claimant", "cohort:B:auto-third-party-claimant"]);
    for (const c of thirdParty) {
      expect(requests(c).map((h) => h.reasonCode)).toEqual([REASON_CODES.thirdPartyRequest]);
      expect(requests(c)[0]?.infoRequested).toEqual(infoRequestItems(c));
      expect(requests(c)[0]?.infoRequested).toEqual(["A written statement of how the accident happened and who was involved"]);
      const text = flat(letters(c, "info_request")[0]?.bodyText ?? "");
      expect(text).toContain("Our insured's liability coverage pays for damage our insured is legally responsible for");
      expect(text).not.toMatch(/proof of loss/i);
    }
    // Every insured's request stays under the policy's duties condition.
    for (const c of claims.filter((x) => x.intake?.claimant.role !== "third_party")) {
      for (const h of requests(c)) expect(h.reasonCode, c.id).toBe(REASON_CODES.dutiesRequest);
    }
  });

  it("describes the 19 waiting referrals by what binds each claimant, counted from the claim files", () => {
    const waiting = claims.filter((c) => c.status === "info_requested");
    expect(waiting).toHaveLength(19);
    const insureds = waiting.filter((c) => c.intake?.claimant.role !== "third_party");
    const property = insureds.filter((c) => c.intake?.lineOfBusiness === "homeowners" || c.intake?.lineOfBusiness === "renters");
    const auto = insureds.filter((c) => c.intake?.lineOfBusiness === "auto");
    const thirdParty = waiting.length - insureds.length;
    const proofOfLoss = property.filter((c) => requests(c).some((h) => (h.infoRequested ?? []).some((i) => /proof of loss/i.test(i))));
    expect([property.length, proofOfLoss.length, auto.length, thirdParty]).toEqual([15, 6, 2, 2]);
    // A sworn proof of loss is asked only of insureds who have not sent one.
    for (const c of proofOfLoss) expect(proofOfLossOnFile(c), c.id).toBe(false);

    const line = result.status.plantedEffects?.find((l) => /did not clear/.test(l)) ?? "";
    expect(line.match(/CLM-\d{4}-\d{6}/g)).toEqual(waiting.map((c) => c.id));
    expect(line).toContain(
      `Of these, 15 are homeowners or renters insureds asked for information under the policy's Duties After Loss condition, 6 of them for a signed, sworn proof of loss, which that condition allows ${PROOF_OF_LOSS_WINDOW_DAYS} days after the request to send; 2 are Personal Auto Policy insureds, whose duties condition sets no fixed period to answer; 2 are third-party claimants asked for what a liability claim needs (the insured's duties condition does not bind a third party).`,
    );
    expect(line).toContain("No claim was denied for unmet duties: the scripted reviewers never deny a referral they do not clear;");
    expect(line).not.toContain("the insured has to send a signed, sworn proof of loss");
    const oldest = Number(/the oldest request was (\d+) days? old on the last simulated day/.exec(line)?.[1]);
    expect(oldest).toBeLessThan(PROOF_OF_LOSS_WINDOW_DAYS);
  });
});
