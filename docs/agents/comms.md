# Agent card — Communications agent

| | |
|---|---|
| **Id** | `comms-agent` (kind `ai`) |
| **Owned steps** | `acknowledge` (lane *Communications*, target 15 min) and `decision_notice` (target 15 min). It also provides `sendCommunication`, which every other module uses to write to the claimant. |
| **Charter controls** | `CTRL-ACK-15D` (§6A), `CTRL-FORMS-6D` (§6D), `CTRL-DENIAL-PROVISION` (§7A), `CTRL-DECISION-21D` (§7A), `CTRL-STATUS-45D` (§7B) |
| **Code** | [`src/agents/comms/`](../../src/agents/comms) |

## Purpose

Write and send the claimant correspondence that MDL-902 requires, and move the regulatory clocks when each letter goes out. Every
regulatory element of a letter is built by code: dates, amounts, the provision quoted in a denial, forms, deadlines and contact
details. In `llm` mode, the model writes only a short opening paragraph.

| Kind (`CommunicationKind`) | Sent by | Regulatory refs (`LETTER_REFS`) |
|---|---|---|
| `acknowledgment` | `acknowledge` step | §6A, §6D |
| `info_request` | HITL `request_info` ([`src/core/hitl.ts`](../../src/core/hitl.ts)) | §6D, §7B |
| `status_update` | SLA sweep (`slaSweep` in [`src/core/runtime.ts`](../../src/core/runtime.ts)) | §7B |
| `decision_acceptance` / `decision_denial` | `decision_notice` step | §7A |
| `payment_confirmation` | payment agent | none |

## Inputs

- `ctx.claim`: [`ClaimRecord`](../../src/core/types.ts) (intake, decision, verification, compliance, payment).
- The recipient (`resolveRecipient`): the claimant's email from intake, else from the FNOL, else the policyholder's.
- `ctx.config.insurer` ([`InsurerProfile`](../../src/core/config.ts)): the fictitious insurer's name, NAIC code, address and claims contact.
- `opts.infoRequested` (info requests) and `opts.reason` (status letters).

## Outputs

- A [`CommunicationRecord`](../../src/core/types.ts) pushed onto `ctx.claim.communications`. Fields: `id`, `kind`, `to`, `from`,
  `subject`, `bodyText`, `bodyHtml`, `sentAt`, `provider` (`outbox` | `resend` | `claim-file-notation`), `providerMessageId`, `mode`,
  `regulatoryRefs`, `generatedBy` (`llm` when a screened model opening was used, else `simulated`).
- Clock effects on `ctx.claim.compliance.clocks` (`applyClockEffects`):
  - an acknowledgment satisfies `ack_15d`;
  - a decision letter satisfies `decision_21d` (opening it first if proofs of loss were never marked) and closes the open `status_45d` cycle;
  - a status letter satisfies the current `status_45d` cycle and arms the next one;
  - a timely §7B notice inside the 21-day window stamps `extendedAt` on `decision_21d`, so the clock does not breach at its due day;
    the extension holds only while every later status letter goes out on time (`extensionLapse`)
    ([ADR 0010](../adr/0010-regulatory-profiles-with-verification-flags.md), [DATA_MODEL.md § 6](../DATA_MODEL.md#6-sla-clock-lifecycle)).

## LLM usage

| Task | Effort | Max tokens | System prompt | Output schema |
|---|---|---|---|---|
| `letter.opening.<kind>` (one per letter) | `low` | 1,024 | `COMMS_SYSTEM_PROMPT` | `LetterOpeningSchema` { opening }, both in [`src/agents/comms/prompt.ts`](../../src/agents/comms/prompt.ts) |

`buildOpeningPrompt` sends only the letter type, the claimant's first name, the loss type, the intake summary with dollar amounts
replaced by `[amount]`, the decision outcome, the status reason, and the number of items requested. Claimant- and reviewer-derived
text is fenced with `wrapUntrusted`.

## Deterministic fallback

`templateOpening(kind, …)` in [`templates.ts`](../../src/agents/comms/templates.ts). The letter body always comes from the pure builders
(`buildLetter` → `renderText` / `renderHtml` in [`render.ts`](../../src/agents/comms/render.ts)).

## Guardrails and controls

- **The model writes 2–3 sentences of tone, nothing else.** `screenOpening` rejects an opening with an amount, a day count, a year,
  a claim number, a link, markup, a greeting, or an AI disclosure, or one outside 20–600 characters. It also applies the shared outbound
  screen (`screenModelText` in [`src/core/guardrails.ts`](../../src/core/guardrails.ts): off-domain links, payment-redirect language,
  credential requests, hidden characters, echoed injections). A rejected opening is replaced by the template opening, and the audit
  records `openingAccepted: false`.
- **A denial must cite a provision.** `decisionNoticeStep` refuses to send a denial without `decision.provision`: it audits
  `control.violation` and fails the step (`CTRL-DENIAL-PROVISION`). The denial template quotes the provision verbatim. Conformance
  checks that the letter really contains it.
- **No email on file does not count as an acknowledgment.** A dated claim-file notation is recorded (provider `claim-file-notation`,
  `to: "(no email on file)"`, refs include §4) documenting that written delivery is pending. It moves no clock and raises
  `WRITTEN_DELIVERY_PENDING` (warning, critical once the clock is breached) until staff acknowledge by phone or mail. Under §6A a
  notation *records* a non-written acknowledgment that happened; it is not one. A second pending status notation throws
  `WrittenDeliveryPendingError` so the daily sweep doesn't file duplicates.
- **Idempotent steps.** `acknowledge` never sends a second acknowledgment. `decision_notice` never re-sends a decision letter dated
  after the decision.
- **Letters are claimant-appropriate.** Status-letter reasons stay generic about internal triggers such as fraud scoring
  (`statusUpdateReason` in `runtime.ts`). HTML is inline-styled and escaped (`escapeHtml`), and only `http(s)` links are rendered (`safeHttpUrl`).
- **Letters read the proof of loss as verification does.** The acknowledgment goes out before verification, so `proofOfLossBasis`
  (`templates.ts`) applies verification's own rule, `proofOfLossComplete` (a signed form, or a repair estimate or invoice with
  photos for physical damage). An insured whose estimate and photos came with the claim is told they serve as the proof of loss (no
  form unless we ask) and that the decision comes within 21 days of receiving them, where verification starts the §7A clock. The
  information request and the status letter use the same reading. When a proof of loss is on file and a request lists one anyway,
  the letter asks for a new or corrected one ("We received your proof of loss on <date>; we have asked for a new or corrected one")
  and says the decision comes as soon as the review is complete, not 21 days from a new receipt.
- **A third-party claimant is never asked for a proof of loss.** Their acknowledgment gives "What a claim against our insured
  needs" (how it happened, damage documents) in place of the proof-of-loss form, says our insured's policy rather than yours, and
  promises 21 days only when that clock runs (documents came with the claim); otherwise the decision comes as soon as the
  investigation is complete. Their status letter carries no first-party proof-of-loss sentence, and no letter's footer refers them
  to "your policy".
- **The homeowners and renters 60 days are stated with a date.** A homeowners or renters insured asked for a signed, sworn proof
  of loss, with no signed form on file, is told the Duties After Loss condition's 60 days and the date they end, counted from the
  first delivered request that named it (as `DENIAL_BEFORE_DUTY_LAPSED` counts them), so the acknowledgment and the information
  request give one date. Never on Personal Auto Policy claims or to third parties; a claim-file notation, mailed later, states the
  period without a date.

## Failure modes and how they surface

| Situation | Surfaces as |
|---|---|
| Email provider rejects the send | `email.failed` audit event, then the error is thrown. Nothing is filed and no clock moves. The step `failed`, or the sweep records a per-claim failure in `compliance.sla_sweep` |
| Denial without provision | `control.violation` audit event plus a `failed` step |
| No decision at `decision_notice` | `failed` step ("No decision on file …") |
| LLM fallback or rejected opening | `llm.generate` (`fallbackReason`, `openingAccepted`), with `generatedBy: "simulated"` on the record |
| Late letter | The clock is satisfied as `breached`; findings such as `ACK_LATE`, `DECISION_LATE` or `STATUS_LETTER_LATE` at close |

## Human oversight points

- Reviewers trigger info requests.
- Every letter is rendered on the claim page in a sandboxed iframe.
- Live email can be redirected to one demo inbox (`MERIDIAN_EMAIL_REDIRECT_TO`; [ADR 0007](../adr/0007-mock-by-default-integrations.md)).

## Metrics it influences

The `slaMetRate` and `openSlaClocks` KPIs, the assayer's **timeliness** and **compliance** dimensions, the comms agent score,
and the compliance findings `ACK_*`, `FORMS_*`, `DECISION_*`, `DENIAL_*` and `STATUS_*`.

## Audit events

`llm.generate` (task `letter.opening.<kind>`), `email.sent` or `claim_file.notation` (kind, communication id, masked recipient,
subject, provider, clock effects; never the body), `email.failed`, `control.violation`.

## Code map

| File | Role |
|---|---|
| [`index.ts`](../../src/agents/comms/index.ts) | `sendCommunication`, `applyClockEffects`, `resolveRecipient`, `acknowledgeStep`, `decisionNoticeStep` |
| [`templates.ts`](../../src/agents/comms/templates.ts) | `buildLetter`, `buildLetterDoc`, `templateOpening`, `LETTER_REFS`, `acceptanceBreakdown`, `denialFacts`, `nextStatusLetterDue` |
| [`render.ts`](../../src/agents/comms/render.ts) | `renderText`, `renderHtml`, `escapeHtml`, `safeHttpUrl` |
| [`prompt.ts`](../../src/agents/comms/prompt.ts) | `COMMS_SYSTEM_PROMPT`, `LetterOpeningSchema`, `buildOpeningPrompt`, `screenOpening` |
| [`format.ts`](../../src/agents/comms/format.ts) | Formatting helpers |
| [`src/integrations/email/`](../../src/integrations/email) | `createEmailSender`: outbox mock, Resend live |

## Tests

[`tests/agents/comms.test.ts`](../../tests/agents/comms.test.ts): delivery and filing, notation, provider failure, clock effects for
every kind, opening screening, idempotency, the denial control. [`tests/agents/comms-templates.test.ts`](../../tests/agents/comms-templates.test.ts):
the content and escaping of every letter. [`tests/integrations/email.test.ts`](../../tests/integrations/email.test.ts).
[`tests/agents/payment-comms.test.ts`](../../tests/agents/payment-comms.test.ts).
