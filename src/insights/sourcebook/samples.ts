/**
 * Sourcebook — the two shipped sample documents (WP7).
 *
 * Both are SYNTHETIC: written for this repository as the practice of a fictional claims desk, stored with
 * `synthetic: true` and shown with a "Synthetic" flag. They are not real procedures and not legal text. The only
 * regulation they cite is NAIC MDL-902, and only sections that are entries of the registry in
 * src/core/regulatory.ts (a test checks every section mention against that registry).
 *
 * They are written so one drafting pass shows each outcome the Sourcebook has:
 *   - a sentence that restates an existing charter control (already covered);
 *   - new company-practice controls, one carrying numbers and one citing a registry section;
 *   - exception paths and open questions (shown, never filed);
 *   - one obligation that belongs to no charter step (rejected as an invalid step).
 */
import type { SourceKind } from "@/core/types";

export interface SampleSource {
  title: string;
  kind: SourceKind;
  text: string;
}

const PROCEDURE_MEMO = `Claims desk procedure memo

This memo describes how the Meridian claims desk handles personal-lines property and auto claims. It is company practice, written by the claims operations lead, and it is reviewed each quarter.

Intake and acknowledgment

Every first notice of loss must be logged at intake on the day it arrives, whatever channel it came through.
We acknowledge notification of claim within 15 days, with a dated claim-file notation when it is not written.
The acknowledgment must name the assigned adjuster and include the proof-of-loss form.
Under NAIC MDL-902 §6C, we acknowledge and reply within 15 days to any other pertinent communication from a claimant that reasonably suggests a response is expected.

Verification

Coverage verification must confirm the policy is in force on the date of loss before any payment is recommended or approved.

Review and decision

A second adjuster must sign off on any payout above $2,500 that follows a prior claim on the same policy within 12 months.
A denial letter must quote the policy provision relied on and must be reviewed by the desk lead before it is sent.

Payment

Payment is released only after the decision letter has been sent to the claimant.
If the payee named on the claim differs from the policyholder, the adjuster must hold the payment and refer the claim to the desk lead.

Records

Adjusters must attach the repair estimate and photographs to the claim file before the claim is closed.
All desk staff must complete the annual privacy training.

Open points

It is unclear who approves a reopened claim when the original adjuster has left the desk.
`;

const INTERVIEW_NOTES = `Adjuster interview notes

Notes from a conversation between the process analyst and a senior property adjuster on the Meridian claims desk. The adjuster has worked property claims on this desk for several years. The notes describe practice as the adjuster explained it. They are not written policy, and nobody else has confirmed them.

How a claim reaches the desk

Most mornings start with the overnight queue. The adjuster said every FNOL is logged the same day and that intake must record every information gap before the claim moves on.

Coverage and fraud checks

She always checks coverage and fraud indicators herself before she recommends a payout.
When a claim looks suspicious she refers it to the special investigations unit, and the same person may not both investigate a claim and approve its payment.

Review

A second reviewer signs off on large payouts, but the adjuster was not sure where the line is drawn for auto claims.
If a claimant disputes the amount, the claim goes back to the reviewer who made the decision unless that reviewer is on leave.

Letters

A denial always goes out with the policy wording attached, and the adjuster keeps a copy with the claim papers.

Payment and closing

The system of record must show the payment reference within 2 business days.
She attests the claim file and closes the claim only after the system of record shows the final decision and payment.

Open questions

Who decides when two adjusters disagree about a denial?
Nobody knows who covers the payments lead during holidays.
`;

/** The shipped samples, in the order they are added. */
export const SAMPLE_SOURCES: readonly SampleSource[] = [
  { title: "Claims desk procedure memo", kind: "procedure", text: PROCEDURE_MEMO },
  { title: "Adjuster interview notes", kind: "interview_notes", text: INTERVIEW_NOTES },
];
