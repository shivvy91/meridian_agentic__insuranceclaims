/**
 * Demo FNOL scenarios. Each exercises a different path through the Process Charter.
 * The CLI demo (`npm run demo`) and the e2e suite play each scenario on a clock: `preliminaryReviews` are applied
 * at their day offsets (e.g. a document request on day 0), then `scriptedReview` — the decision at the human-in-the-
 * loop gate — at `scriptedReviewAfterDays` (default 0), with the daily MDL-902 SLA sweep running in between.
 * The web UI leaves those claims in the review queue for a person to decide.
 */
import type { FnolSubmission, HumanReviewInput } from "@/core/types";
import { daysFromNow } from "./policies";

export interface ScheduledReview {
  /** Whole days after notification of claim (the scenario's submission time). */
  afterDays: number;
  review: HumanReviewInput;
}

export interface DemoScenario {
  id: string;
  title: string;
  description: string;
  /** Expected path, for docs/tests: which gate the claim should hit. */
  expectedPath: "straight_through" | "human_approve" | "human_adjust" | "human_deny" | "info_request";
  buildSubmission(base?: Date): FnolSubmission;
  /** Reviews before the decision (typically request_info), in order. */
  preliminaryReviews?: ScheduledReview[];
  /** The decision (or final request) at the human gate. */
  scriptedReview?: HumanReviewInput;
  /** When `scriptedReview` is applied, in days after notification (default 0). */
  scriptedReviewAfterDays?: number;
}

/** Every scripted review of a scenario in the order the demo applies them (preliminary reviews, then the decision). */
export function reviewSchedule(scenario: DemoScenario): ScheduledReview[] {
  const preliminary = scenario.preliminaryReviews ?? [];
  const decision = scenario.scriptedReview ? [{ afterDays: scenario.scriptedReviewAfterDays ?? 0, review: scenario.scriptedReview }] : [];
  return [...preliminary, ...decision].map((s, i) => ({ s, i })).sort((a, b) => a.s.afterDays - b.s.afterDays || a.i - b.i).map(({ s }) => s);
}

export const DEMO_SCENARIOS: DemoScenario[] = [
  {
    id: "clean-auto",
    title: "Rear-end collision, clean file",
    description: "In-force auto policy, police report, repair estimate under the straight-through limit.",
    expectedPath: "straight_through",
    buildSubmission: (base = new Date()) => ({
      channel: "web",
      receivedAt: daysFromNow(0, base),
      scenario: "clean-auto",
      claimantName: "Dana Whitfield",
      claimantEmail: "dana.whitfield@example.com",
      claimantPhone: "+1-512-555-0101",
      policyNumber: "AUTO-TX-100245",
      lossDate: daysFromNow(-2, base),
      lossLocation: "S Lamar Blvd & W Riverside Dr, Austin, TX",
      estimatedLossCents: 318_000,
      narrative:
        "I was stopped at the red light on S Lamar at Riverside when a pickup truck rear-ended my 2022 Honda Accord. Rear bumper, trunk lid and both tail lights are damaged. No injuries. APD officer took a report, number APD-26-118842. Body shop estimate from Lamar Collision is $3,180.",
      attachments: [
        { name: "rear-damage-1.jpg", kind: "photo", description: "Rear bumper crushed" },
        { name: "lamar-collision-estimate.pdf", kind: "estimate", description: "Repair estimate $3,180.00" },
        { name: "APD-26-118842.pdf", kind: "police_report" },
        { name: "proof-of-loss-signed.pdf", kind: "proof_of_loss" },
      ],
    }),
  },
  {
    id: "water-damage-home",
    title: "Burst supply line, kitchen and basement",
    description: "Covered sudden water discharge above the straight-through limit — routed to a human adjuster.",
    expectedPath: "human_adjust",
    buildSubmission: (base = new Date()) => ({
      channel: "phone",
      receivedAt: daysFromNow(0, base),
      scenario: "water-damage-home",
      claimantName: "Marcus Ellery",
      claimantEmail: "marcus.ellery@example.com",
      policyNumber: "HO3-CO-220931",
      lossDate: daysFromNow(-1, base),
      lossLocation: "1418 Juniper Ct, Boulder, CO",
      estimatedLossCents: 1_850_000,
      narrative:
        "A braided supply line under the kitchen sink burst overnight. Water ran for several hours before we found it this morning — kitchen cabinets, hardwood floor and the finished basement ceiling below are soaked. Mitigation company (Boulder Dry-Out) has fans running. Their preliminary estimate for mitigation and rebuild is about $18,500.",
      attachments: [
        { name: "kitchen-floor.jpg", kind: "photo" },
        { name: "basement-ceiling.jpg", kind: "photo" },
        { name: "boulder-dryout-prelim.pdf", kind: "estimate", description: "Mitigation + rebuild preliminary $18,500" },
        { name: "proof-of-loss-signed.pdf", kind: "proof_of_loss" },
      ],
    }),
    scriptedReview: {
      reviewer: "adjuster.lee",
      decision: "adjust",
      approvedPayoutCents: 1_620_000,
      notes: "Approved after desk review. Removed $1,300 for upgraded cabinet hardware (betterment) from the estimate.",
      reasonCode: "BETTERMENT_REMOVED",
    },
  },
  {
    id: "suspicious-theft",
    title: "Jewelry theft eight days after policy inception",
    description:
      "Loss eight days after policy start, no police report, prior theft claims — fraud signals route it to SIU-style review. The reviewer requests the police report number, proof of ownership and a sworn proof of loss; 60 days pass with nothing received, and the claim is denied under the Duties After Loss condition.",
    expectedPath: "human_deny",
    buildSubmission: (base = new Date()) => ({
      channel: "email",
      receivedAt: daysFromNow(0, base),
      scenario: "suspicious-theft",
      claimantName: "Priya Natarajan",
      claimantEmail: "priya.natarajan@example.com",
      policyNumber: "HO3-FL-330178",
      lossDate: daysFromNow(-1, base),
      lossLocation: "77 Heron Bay Dr, Orlando, FL",
      estimatedLossCents: 2_400_000,
      narrative:
        "Someone came into the house while we were out and took jewelry from the bedroom — a diamond tennis bracelet, two rings, and a Cartier watch. I think it's worth around $24,000. There was no sign of forced entry. I haven't called the police yet. I don't have receipts for most of it.",
      attachments: [],
    }),
    preliminaryReviews: [
      {
        afterDays: 0,
        review: {
          reviewer: "siu.ortega",
          decision: "request_info",
          infoRequested: [
            "Police report number (if you have not yet reported the theft to the police, please do so now)",
            "Proof of ownership for the bracelet, rings and watch — receipts, appraisals or photos",
            "A signed, sworn proof of loss within 60 days of our request",
          ],
          notes: "Theft with no police report and no ownership documentation. Requested under the Duties After Loss condition.",
          reasonCode: "DUTIES_AFTER_LOSS_REQUEST",
        },
      },
    ],
    scriptedReviewAfterDays: 61,
    scriptedReview: {
      reviewer: "siu.ortega",
      decision: "deny",
      denialProvision:
        "HO-3 Section I — Conditions: Duties After Loss (notify the police in case of theft; provide records and documents we request; submit a signed, sworn proof of loss within 60 days after our request)",
      notes:
        "Requested in writing on the day the claim was reported: the police report number; receipts, appraisals or photos showing ownership of the bracelet, rings and watch; and a sworn, signed proof of loss, due 60 days after the request. 61 days on, none of it has been received and no police report is on file. Denied under the Duties After Loss condition.",
      reasonCode: "DUTIES_AFTER_LOSS",
    },
  },
  {
    id: "lapsed-policy",
    title: "Hail damage on a lapsed auto policy",
    description: "Policy lapsed before the date of loss — verification recommends denial; human confirms citing the policy period.",
    expectedPath: "human_deny",
    buildSubmission: (base = new Date()) => ({
      channel: "agent",
      receivedAt: daysFromNow(0, base),
      scenario: "lapsed-policy",
      claimantName: "Ruth Calloway",
      claimantEmail: "ruth.calloway@example.com",
      policyNumber: "AUTO-KY-410552",
      lossDate: daysFromNow(-3, base),
      lossLocation: "Lexington, KY",
      estimatedLossCents: 640_000,
      narrative:
        "Hailstorm on Tuesday dented the hood, roof and tailgate of my F-150 and cracked the windshield. Dealer estimate is $6,400. My agent filed this for me.",
      attachments: [
        { name: "hail-roof.jpg", kind: "photo" },
        { name: "dealer-estimate.pdf", kind: "estimate", description: "$6,400.00" },
      ],
    }),
    scriptedReview: {
      reviewer: "adjuster.lee",
      decision: "deny",
      denialProvision: "Personal Auto Policy — Policy Period and Territory (loss occurred after the policy expired/lapsed)",
      notes: "Policy lapsed for non-payment 62 days before loss; no reinstatement on file.",
      reasonCode: "NO_COVERAGE_IN_FORCE",
    },
  },
  {
    id: "incomplete-renters",
    title: "Laptop stolen — FNOL missing policy number and loss date",
    description: "Incomplete FNOL: intake flags missing information; human requests info (MDL-902 §6D forms/instructions) before deciding.",
    expectedPath: "info_request",
    buildSubmission: (base = new Date()) => ({
      channel: "web",
      receivedAt: daysFromNow(0, base),
      scenario: "incomplete-renters",
      claimantName: "Tomás Okafor",
      claimantEmail: "tomas.okafor@example.com",
      narrative: "My laptop bag was stolen from my car outside my apartment sometime last week. MacBook Pro and headphones. Not sure what my policy number is.",
      attachments: [],
    }),
    scriptedReview: {
      reviewer: "adjuster.kim",
      decision: "request_info",
      infoRequested: ["Policy number or the address on the policy", "Date and approximate time of the theft", "Police report number", "Proof of ownership (receipt or serial number) for the laptop and headphones", "Signed proof of loss form (link provided in this letter)"],
      notes: "Cannot adjudicate without loss date and proof of ownership.",
      reasonCode: "INCOMPLETE_FNOL",
    },
  },
];

export function getScenario(id: string): DemoScenario | undefined {
  return DEMO_SCENARIOS.find((s) => s.id === id);
}
