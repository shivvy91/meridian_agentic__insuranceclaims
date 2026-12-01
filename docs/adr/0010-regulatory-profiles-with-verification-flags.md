# ADR 0010 — Regulatory profiles with verification flags (model text vs `needs_legal_review`)

- **Status:** Accepted
- **Applies to:** Meridian v0.1.0 (proof of concept)
- **Related:** [ADR 0004](0004-hash-chained-audit-ledger.md) · [ADR 0006](0006-human-in-the-loop-gate.md) · [DATA_MODEL.md § SLA clocks](../DATA_MODEL.md#6-sla-clock-lifecycle)

## Context

Meridian's timeliness controls follow the **NAIC Unfair Property/Casualty Claims Settlement Practices Model Regulation (MDL-902)**.
The sections it relies on are summarized in the header of [`src/core/regulatory.ts`](../../src/core/regulatory.ts), with the NAIC
publication as `source`:

- §3: "Days" means calendar days
- §4: the claim file must be reconstructable
- §6A: acknowledge within 15 days
- §6C: reply to pertinent communications within 15 days
- §6D: forms and instructions
- §7A: accept or deny within 21 days of proofs of loss, with a written denial citing the provision
- §7B: if more time is needed, a letter with reasons 45 days after notification and every 45 days thereafter

MDL-902 is a *model*. Each state adopts its own version, with its own day-counting, deadlines and notice rules. This project is
neither a law firm nor a compliance product, so it must not present an approximation of a state rule as if it had been checked.

## Decision

1. **Deadlines come from data, not code.** A `RegulatoryProfile` holds:
   - `id`, `label`, `states` (or `"*"`);
   - the day counts `ackDays`, `pertinentReplyDays`, `decisionDays` and `statusIntervalDays`;
   - how days are counted;
   - `source`, `notes`, and a **`verification` flag**.

   Day counting (`"calendar"` or `"business"`) is a property **of each clock**, not of the whole profile. A state can count the §6A
   acknowledgment in working days while keeping calendar days for the §7A decision period or the §7B status cycle. The profile in
   [`src/core/regulatory.ts`](../../src/core/regulatory.ts) is the source of truth for which clock counts which way.
2. **Deadlines are whole days.** A clock's `dueAt` is the **end of the due day (UTC)**, not the exact instant N×24 h after the start.
   An act on the last allowed day is therefore on time, whatever time of day the claim was reported.
3. **A timely "more time needed" notice extends the decision clock rather than breaching it.** Under §7B, when the insurer cannot
   decide within 21 days of proofs of loss, it must tell the claimant within that period that more time is needed, and why.
   - A §7B notice with reasons, sent inside the 21-day window, stamps `extendedAt` on the `decision_21d` clock (`isExtended`).
   - An extended clock is not breached by its due day, and it is met when the written decision goes out.
   - The 45-day status-letter cycle then carries the timeliness obligation. Whether the extension held is judged by
     `extensionLapse` in [`src/core/regulatory.ts`](../../src/core/regulatory.ts): a status letter missed or sent late voids it,
     and the 21-day date binds again (`DECISION_OVERDUE` / `DECISION_LATE`). The stored clock does not record a lapse
     (`satisfyClock` marks an extended clock met), so the compliance evaluation, the Assayer's grading and every display of the
     clock (the claim clock list and, through `runningClocks`, the review queue, the next deadline on the home page and
     `/claims`, and the ops SLA check) call the same helpers.
   - With no such notice by the due day, the clock is breached.
4. **Every profile carries an explicit verification status.**

| Profile `id` | States | `verification` | Notes |
|---|---|---|---|
| `NAIC-MDL-902` | `*` (default) | `model_text` | Calendar days for every clock, per the model's definition of "Days" (§3) |
| `DE-18-902` | DE | `needs_legal_review` | Illustrative Delaware adoption; working-day counting where its notes say so |
| `KY-806-KAR-12-095` | KY | `needs_legal_review` | Illustrative Kentucky adoption; working-day counting where its notes say so |

   - `model_text` means the numbers mirror the model regulation as published.
   - `needs_legal_review` means the profile is an *illustrative extension point*. Its notes say which parts were copied from the
     model pending review. Business days skip Saturday and Sunday only; state holidays are not modeled.
5. **The jurisdiction follows the risk, not the claimant.**
   - `initComplianceState` opens the clocks at notification under the profile for the policy's state. If no policy resolves from the
     FNOL, the jurisdiction is `UNKNOWN` and the NAIC model profile applies.
   - When intake resolves the policy, `rebaseJurisdiction` recomputes the open, unsatisfied clocks from their original start under the
     new profile. Satisfied clocks are left alone.
6. **The uncertainty is visible downstream.**
   - The compliance agent adds `PROFILE_NEEDS_LEGAL_REVIEW` (info) for a flagged profile, and `JURISDICTION_UNRESOLVED` (warning)
     when the state is unknown ([`src/agents/compliance/evaluate.ts`](../../src/agents/compliance/evaluate.ts)).
   - The assayer's compliance dimension deducts 10 points for an unresolved jurisdiction.
   - The audit pack exports the profile's `verification` and `source` ([`audit-pack.ts`](../../src/agents/compliance/audit-pack.ts)).
   - The `/regulatory` page lists every profile with its flag and a not-legal-advice disclaimer ([`src/app/regulatory/page.tsx`](../../src/app/regulatory/page.tsx)).
7. **Regulatory references are constants.** Agents cite sections through `MDL_902.*` (for example `"NAIC MDL-902 §7A"`), never
   free-typed strings. That keeps letters, audit events, clocks and findings consistent and searchable.

## Consequences

**Positive**

- Adding a state is a data change that is reviewable on its own. The flag stops an unreviewed profile from passing as verified.
- The demo exercises the rebase. The incomplete-renters FNOL carries no policy number, so its clocks open under the NAIC model
  profile. Intake then resolves a Delaware policy by holder email and audits `compliance.jurisdiction.resolved`, and the open clocks
  are recomputed under `DE-18-902`. The claim file records the profile used, so every due date can be explained.
- End-of-day deadlines avoid a whole class of off-by-hours disputes. A letter sent on the due date is on time.
- Clocks, letters, findings and the audit pack all cite the same section constants.

**Negative**

- **Not legal advice, and incomplete.** Only §6A, §7A and §7B have clocks. §6C (`pertinentReplyDays`) is in the profile but has no
  clock, because inbound communications are not modeled. State holidays, tolling, and line-specific rules (for example auto
  total-loss rules) are absent.
- The two state profiles are explicitly placeholders. Their `source` URLs point to the Cornell LII republication
  (`law.cornell.edu`), not to each state's official register, and the regulation text has not been reviewed for this project.
- Day boundaries are UTC. A notice received late in the evening in a US time zone falls on the next UTC day, so the count can differ
  by one day from a state's local-time reading.
- "Extended" is a reasoned simplification. The model text requires the more-time notice to give reasons, and Meridian's status
  letters do. Whether a given state's adoption treats such a notice as satisfying its decision deadline is exactly the kind of
  question the `needs_legal_review` flag exists for.

## Alternatives considered

| Option | Why not |
|---|---|
| Hard-code 15/21/45 calendar days | Simple, but wrong for states that count working days, with no route to state variants. |
| A commercial regulatory-content feed | The right production dependency, but out of POC scope and not available offline. |
| Model profiles without a verification flag | Invites over-trust. A reader cannot tell model text from an illustration. |

## Code references

- [`src/core/regulatory.ts`](../../src/core/regulatory.ts): `RegulatoryProfile`, `MDL_902`, `NAIC_MODEL_PROFILE`, `REGULATORY_PROFILES`, `profileForState`, `addRegulatoryDays`, `regulatoryDueAt`, `makeClock`, `isExtended`, `missedStatusCycles`, `extensionLapse`, `extensionHolds`, `runningClocks`, `daysRemaining`, `initComplianceState`, `rebaseJurisdiction`, `markProofOfLoss`, `rearmStatusClock`, `refreshClockStatuses`, `satisfyClock`, `closeClock`
- [`src/agents/compliance/evaluate.ts`](../../src/agents/compliance/evaluate.ts): jurisdiction and profile findings
- [`src/app/regulatory/page.tsx`](../../src/app/regulatory/page.tsx)
- Tests: [`tests/agents/compliance.test.ts`](../../tests/agents/compliance.test.ts), [`tests/e2e/scenarios.test.ts`](../../tests/e2e/scenarios.test.ts) (the §7B time-travel sweep)
