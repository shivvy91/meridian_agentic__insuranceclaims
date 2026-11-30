# Fineness Check, Hallmarks and Step Warrants

Three read-only views of a charter version, all computed in code from the charter, its version snapshots, the
amendment records, the Calibration Log and the audit ledger:

- the **Fineness Check** is a well-formedness checklist. It lists each check with its result and what it points at.
  There is no score. It stamps the [Charter Dossier](charter-dossier.md) draft or final;
- the **Hallmarks** are one provenance line per control: where it came from, since which version, who verified it,
  what authority it cites, how many claims its amendment rested on, and whether any evaluator replays it;
- the **Step Warrants** are a derived label per step saying who is entitled to decide it as the code is wired today.

None of them changes anything, none of them is consulted by the pipeline, and none calls a model.

| | |
|---|---|
| **Code (pure)** | [`src/insights/fineness.ts`](../../src/insights/fineness.ts) (`assessCharter`, `FinenessContext`, `FINENESS_CHECK_IDS`, `FINENESS_QUESTIONS`), [`src/insights/hallmarks.ts`](../../src/insights/hallmarks.ts) (`computeHallmarks`, `hallmarksFor`, `controlAuthority`, `isCataloguedReference`, `verifierLabel`), [`src/insights/warrants.ts`](../../src/insights/warrants.ts) (`stepWarrant`, `stepWarrants`, `STEP_MODEL_USE`, `gateStandsBeforeMoney`), [`src/insights/control-coverage.ts`](../../src/insights/control-coverage.ts) (`REPLAYED_CONTROL_IDS`, `THRESHOLD_CONTROL_IDS`, `GATE_RULES`) |
| **Page** | [`src/app/insights/dossier/page.tsx`](../../src/app/insights/dossier/page.tsx), [`FinenessCard.tsx`](../../src/components/insights/FinenessCard.tsx), [`HallmarkList.tsx`](../../src/components/insights/HallmarkList.tsx) (`HallmarkList`, `StepWarrantsTable`); the hypothetical-charter checklist on `/insights/proving` is rendered by the Proving Run package from `assessCharter` |
| **Routes** | [`charter/fineness`](../../src/app/api/charter/fineness/route.ts), [`charter/hallmarks`](../../src/app/api/charter/hallmarks/route.ts) |
| **Demo** | [`scripts/demo-sections/dossier.ts`](../../scripts/demo-sections/dossier.ts) |
| **Types** | `FinenessCheck`, `FinenessReport`, `Hallmark`, `ControlEnforcement`, `StepWarrant` in [`src/core/types.ts`](../../src/core/types.ts) |
| **Tests** | [`fineness.test.ts`](../../tests/insights/fineness.test.ts), [`hallmarks.test.ts`](../../tests/insights/hallmarks.test.ts), [`warrants.test.ts`](../../tests/insights/warrants.test.ts), [`dossier.routes.test.ts`](../../tests/insights/dossier.routes.test.ts) |

## What it shows

**On `/insights/dossier`:**

- a **Fineness Check** card: fifteen checks in four groups (structure, controls, provenance, integrity). Each row has
  the question the check asks, its id, its result (pass, warn or fail, as a word and a glyph) and the sentence and
  subjects the check produced. The card states the stamp and the rule behind it. It prints no score, no pass rate and
  no percentage;
- a **Hallmarks** table: one row per control with origin (baseline, or the amendment that wrote it, linked), the
  version that first carried the present wording, the verifier, the authority, the evidence-claim count and the
  enforcement label (replayed or declared-only);
- a **Step Warrants** table: one row per step with who performs it, the warrant, the model tasks behind the label and
  what the label means.

**On `/insights/proving`**, the same checklist is run on the *hypothetical* charter (the active charter with a
proposed change applied) beside a proposal, so a reader sees what the change would do to the checks before anyone
accepts it.

**In the generated procedure**, each control carries its hallmark line and enforcement label, the Fineness results
are section 11 and the warrants are section 9.

**The demo** prints every failed and warned check with its subjects, the Hallmarks summary, each amendment-origin
control with its resolver, and the warrants table.

## How it is computed

### Fineness Check

`assessCharter(charter, { snapshots, amendments, events, isActive })` is pure. It returns
`{ charterVersion, checks, failed, warned, stamp }` where `stamp` is `"final"` exactly when `failed` is 0.

| Check | Fires when | Result |
|---|---|---|
| `structure.steps_and_flows` | no steps, a duplicate step id, a flow to an undeclared step, a duplicate flow | fail |
| `structure.reachable` | a step cannot be reached from the first step | fail |
| `structure.single_start_end` | not exactly one step without an incoming flow and one without an outgoing flow | fail |
| `structure.conditional_branches` | a flow carries a condition although its source step has no other way out | warn |
| `structure.unique_control_ids` | two controls share an id | fail |
| `controls.sla_cites_registry` | a deadline (`sla`) control cites no entry of the `MDL_902` registry | fail |
| `controls.references_in_registry` | any control cites a reference the registry does not hold | fail |
| `controls.threshold_controls` | a governed routing threshold has no `CTRL-THRESHOLD-*` control on the charter | fail |
| `controls.declared_only` | lists every control no evaluator replays | warn |
| `controls.undeclared_gate_rules` | lists every rule the review gate enforces that no control on the charter declares | warn |
| `provenance.placeholder_text` | a name, label, description or condition is empty, a placeholder (`TBD`, `TODO`, `lorem ipsum`, …) or a stub under 12 characters | fail |
| `provenance.amendment_resolver` | a version after the baseline does not name an accepted amendment with a resolver | fail; warn for a version that is not published yet |
| `integrity.active_matches_snapshot` | the active document differs from the `version:<v>` snapshot of its version, or that snapshot is missing | fail (active charter only) |
| `integrity.changelog_continuous` | changelog versions are not unique, not consecutive minor versions, or do not end at the charter's version | fail |
| `integrity.bumps_on_ledger` | a published amendment version has no `charter.version.bumped` event for that amendment and version; or, for the active charter, the ledger holds a version bump the changelog does not list (the active document was rolled back at rest to an earlier snapshot) | fail |

The **shipped charter** passes with three warnings and is stamped final:

- `structure.conditional_branches`: `grade → human_review` and `human_review → decision_notice` carry a condition
  on the only way out of the step, so the condition describes what happens inside the step, not a branch;
- `controls.declared_only`: six of the fifteen baseline controls (`CTRL-FNOL-DATED`, `CTRL-SOR-LINKED`,
  `CTRL-PAYOUT-MATH`, `CTRL-RISK-ROUTING`, `CTRL-PAYOUT-IDEMPOTENT`, `CTRL-SOR-SETTLED`);
- `controls.undeclared_gate_rules`: the four payee checks the review gate enforces (third-party claimant, failed
  named-insured check, no policyholder email on file, claimant email differs) that no control declares.

Two registries stand behind the control checks and both are pinned to the source by scan tests, so they fail when the
code they describe moves:

- `REPLAYED_CONTROL_IDS` must equal the control ids referenced in
  [`src/agents/assayer/conformance.ts`](../../src/agents/assayer/conformance.ts) (that file is not edited);
- `GATE_RULES` must have one entry per blocker of `straightThroughBlockers` in
  [`src/core/hitl.ts`](../../src/core/hitl.ts), in source order, each naming the controls that declare it.

The **integrity** comparison is on the canonical serialisation of the whole stored document (sorted keys), so key
order is not an edit, and any change of content is, including an undeclared property such as a loosened threshold.
It applies only to the active charter; for an older version's snapshot the check passes and says it does not apply.

Subjects are capped at 50 per check; the detail sentence states the full count. A reference that is not in the
registry is never echoed in a subject or a detail.

### Hallmarks

`computeHallmarks(versions, amendments, calibrations)` is pure. The last element of `versions` is the charter being
described; the others are the snapshots of its earlier versions. For each control:

- **sinceVersion**: walk the changelog backwards while the previous version's snapshot holds the same control (same
  id, kind, text and reference). A missing snapshot stops the walk with `"unknown"`. A control whose text was
  replaced is dated from the version that carries the present wording.
- **origin**: `baseline` when the walk ends at the first changelog version, otherwise `amendment`, naming the
  amendment of that version's changelog entry, but only if that amendment's change is the one that writes this
  control. A control that changed in a later version without being the subject of its amendment is shown as *changed
  after the baseline; no amendment named*.
- **verifier**: the amendment's `resolvedBy`, and only when the amendment was accepted. A baseline control has
  `verifier: null` and is shown as **unattested (seeded baseline)**. Nothing infers or invents a verifier.
- **authority**: only when the control's reference is an entry of `MDL_902`; it then carries the model profile's
  source URL and verification flag from [`src/core/regulatory.ts`](../../src/core/regulatory.ts).
- **evidenceClaims**: the distinct claims in the amendment's `evidenceClaimIds` and in Calibration Log entries that
  name the amendment. Zero for a baseline control.
- **enforcement**: `replayed` or `declared_only`, from `REPLAYED_CONTROL_IDS`.
- **amendmentSource / sourceId**: the amendment's origin (human corrections, conformance pattern, impact study,
  Sourcebook) and, for a Sourcebook amendment, the source document it was drafted from.

In W3C PROV terms a control is an *entity*, the amendment that wrote it an *activity* and its resolver an *agent*.
That vocabulary is used here in documentation only; nothing serialises PROV.

### Step Warrants

`stepWarrant(node, charter)` is pure and derived; the charter has no warrant field.

| Warrant | Rule |
|---|---|
| `human` | the step's agent on the charter is `human` (the review gate) |
| `rule_automated` | no model task produces the step's own output |
| `agent_under_gate` | a model task's output feeds the approve / deny / amount decision, **and** on the charter every path from the step to the payment step passes through a human-agent step |
| `agent` | a model task produces part of the step's output and no gate stands between that output and its effect. Code still screens the prose and clamps the numbers; what is absent is a review gate |

On the shipped charter: `intake`, `verify` and `grade` are *agent, under the gate*; `acknowledge`,
`decision_notice` and `compliance_close` are *agent* (a letter's opening sentence; the final grade); `crm_open`,
`payment` and `crm_settle` are *rule-automated*; `human_review` is *human*.

Which steps call a model comes from `STEP_MODEL_USE`, a code-owned registry of task names per step. A source-scan
test pins it to `src/agents` (which modules call `llm.generate`, with which task names), so a warrant cannot drift
from the wiring without that test failing. Two behaviour tests tie the labels to the pipeline: the payment handler
does not complete without a decision on file, and in a real run the gate's decision is on the ledger before any
payout while a claim waiting at the gate has none.

## What it cannot tell you

- **Passing means well-formed, not correct.** No check can tell whether a control is the right control, whether a
  cited section says what the control says, or whether the process is a good one. The checks are shown one by one
  and never added up into a score.
- **A matched regulatory reference is not legal verification.** It means the reference is an entry of the registry.
  The registry's non-model state profiles stay flagged `needs_legal_review`.
- **Baseline controls have no named verifier.** They were seeded with the charter and are shown as unattested. Only
  a control written by an accepted amendment has a verifier, and that verifier is whoever the amendment record names;
  the POC has no per-user authentication behind that name.
- **The integrity check reads; it does not guard.** It catches an edit of the active document at rest, and a
  rollback of it to an earlier published version (the ledger still holds the later bump). It does not catch someone
  who rewrites the active document and its snapshot together, or who also removes the bump events (that breaks the
  ledger's hash chain, which ledger verification reports, not this check), and it does not make the pipeline fail
  closed: the pipeline never calls it. Separately, `getActiveCharter` republishes the default charter when the active
  document is unreadable, and nothing here changes that. Failing closed is a follow-up that needs its own decision
  record.
- **Declared-only means no evaluator replays it.** Some of those controls describe behaviour the code does implement
  (the payout arithmetic, the routing rules, the payout idempotency key). What is missing is a conformance check that
  would report a deviation against the control. The warning lists such controls; it does not add that check. Every
  control added by an amendment is declared-only until someone writes an evaluator.
- **Undeclared gate rules are a registry, not an inference.** The list comes from a code-owned registry pinned to the
  gate's source. Clearing the warning takes an amendment that declares the rule and an edit of the registry naming
  the declaring control; the check does not guess from wording.
- **Evidence claims count claims.** They say how many claims an amendment rested on, not that the amendment was
  right. When the store holds the Proving Cohort, those claims are synthetic.
- **Warrants describe today's wiring.** Nothing proposes widening an agent's authority, there is no to-be designer
  and no per-rule owner field. *Under the gate* means under the gate's rules: the gate records a straight-through
  approval without a person when every routing condition holds.
- **The placeholder scan is a word list.** It finds empty text, common placeholders and very short stubs. It cannot
  tell a vague sentence from a precise one.

## Tests

`tests/insights/fineness.test.ts`: the shipped charter's result is pinned check by check (twelve pass, three warn,
stamp final) with the subjects of each warning; one mutated charter per check proves it fires; the report has checks
and counts and no score; the gate-rule registry is scanned against `straightThroughBlockers`; an empty document does
not throw; and against a real store, an at-rest edit of the active document fails the integrity check and stamps the
Dossier draft, while an amendment accepted through the service passes the provenance and ledger checks.

`tests/insights/hallmarks.test.ts`: over a three-version stub, a baseline control has `verifier: null` and the first
version, an amendment control has the resolver, the since-version, the source and the evidence count; a missing
snapshot gives `"unknown"`; a proposed, rejected or blank-resolver amendment never becomes a verifier; a re-worded
control is dated from its present wording and not credited to an unrelated amendment; an invented reference yields no
authority.

`tests/insights/warrants.test.ts`: the warrant is pinned per step; removing the gate or adding a bypass flow changes
the label; payment cannot complete without a decision; the registry of model tasks is scanned against `src/agents`.

`tests/insights/dossier.routes.test.ts`: the two routes and the page, against a real service on a temp store.

## API

Rows for the endpoint summary:

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | [`/api/charter/fineness`](#get-apicharterfineness) | open | Fineness Check of the active charter or one version: every check with its status and subjects; no score |
| GET | [`/api/charter/hallmarks`](#get-apicharterhallmarks) | open | Provenance per control (origin, since-version, verifier, authority, enforcement) and the Step Warrants |

### GET /api/charter/fineness

The Fineness Check for the active charter, or with `?version=` for that version's snapshot. Passing means the
charter is well-formed, not that it is correct. The integrity checks apply to the active charter only.

**200** `{ "activeVersion": string, "isActive": boolean, "report": FinenessReport, "questions": { [checkId]: string } }`,
where `FinenessReport` is `{ charterVersion, checks: FinenessCheck[], failed, warned, stamp: "draft" | "final" }` and
`FinenessCheck` is `{ id, group: "structure" | "controls" | "provenance" | "integrity", status: "pass" | "warn" | "fail", subjects: string[], detail }`
([types](../../src/core/types.ts)). There is no score field.

**Errors:** 400 for a `version` longer than 32 characters · 404 `"Charter version … not found"`.

```bash
curl -s "$BASE/api/charter/fineness" | jq '.report | {stamp, failed, warned, attention: [.checks[] | select(.status != "pass") | {id, status, subjects}]}'
```

### GET /api/charter/hallmarks

One provenance line per control of the active charter (or of `?version=`), and the Step Warrants. A `verifier` of
`null` means unattested: a seeded baseline control, or an amendment with no accepted resolution on file. `authority`
is present only when the control's reference is an entry of the regulatory registry, which is a match and not a
legal verification.

**200** `{ "charterVersion": string, "activeVersion": string, "isActive": boolean, "hallmarks": Hallmark[], "warrants": StepWarrantRow[] }`,
where `Hallmark` is `{ controlId, node, origin: "baseline" | "amendment", amendmentId?, amendmentSource?, sourceId?, sinceVersion, verifier: string | null, authority?: { ref, sourceUrl?, verification? }, evidenceClaims, enforcement: "replayed" | "declared_only" }`
([types](../../src/core/types.ts)) and `StepWarrantRow` is `{ step, label, agent, warrant: "rule_automated" | "agent" | "agent_under_gate" | "human", tasks: string[], sideTasks: string[], basis }`
([`warrants.ts`](../../src/insights/warrants.ts)).

**Errors:** 400 for a `version` longer than 32 characters · 404 `"Charter version … not found"`.

```bash
curl -s "$BASE/api/charter/hallmarks" | jq '{unattested: [.hallmarks[] | select(.verifier == null)] | length, declaredOnly: [.hallmarks[] | select(.enforcement == "declared_only") | .controlId], warrants: [.warrants[] | {step, warrant}]}'
```

## Source confidence

- Readiness and document-quality checklist: **primary_source**. Here: structural, control, provenance and integrity
  checks, shown individually, never as a score, stamping the Dossier draft or final.
- Per-fact provenance and verifier: **vendor_claim_only**. Hallmarks give origin, since-version, verifier, authority
  and evidence count per control from version snapshots and amendments, and never invent a verifier.
- Versioned, owned process model with named rule owners: **primary_source**; versioning, changelog and `resolvedBy`
  already existed. Hallmarks show the verifier per control; baseline controls are shown as unattested. A named owner
  field per rule is not added.
- Machine-checkable business rules with owner and version: **press_or_analyst**. Nine of the fifteen baseline
  controls are replayed by the conformance check; every control is labelled replayed or declared-only so documents do
  not overstate enforcement.
- Future-state design with a per-step automation mode: **primary_source**. Partial: Step Warrants derive a mode per
  step from the charter and pin it to runtime behaviour in a test. There is no to-be designer and no as-is / to-be
  toggle.
- Business ontology and explicit agent authority boundary: **vendor_claim_only**. The human gate and code-owned
  numbers are the boundary; Step Warrants label it per step. There is no ontology layer.
- Provenance recording for derived knowledge (W3C PROV): **primary_source** (no source links it to process-model
  generation). The entity / activity / agent vocabulary is borrowed in documentation only; no PROV-O is serialised.
- Governed approval, publication and versioning of process models: **primary_source**; already in Meridian. The
  checklist is also run on the hypothetical charter before an amendment is accepted.
- Runtime policy checks and guardrails for agents (adjacent controls): **primary_source** (availability unclear).
  Known gap left open: the active charter is silently republished from the default when its document is unreadable;
  the integrity check detects an at-rest edit read-only and does not fail closed.

These confidence levels come from search-result excerpts of the sources, not full-page reads. They describe
capabilities that process-intelligence tools document or announce; Meridian's checks are its own implementation and
are not presented as a copy of any vendor's feature.
