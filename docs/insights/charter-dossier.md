# Charter Dossier — generated procedure, BPMN 2.0 XML and canonical JSON

The Charter Dossier is the set of documents generated from one version of the Process Charter:

- a **procedure** in Markdown (roles, steps, controls, routing, clocks, exception paths, change history),
- a **diagram** in BPMN 2.0 XML, and
- the charter's **canonical JSON** with a SHA-256 over its canonical bytes.

All three are produced by code, with no model call, from the charter in the store. Each opens with the charter
version, the canonical hash and the line *"Generated from the Process Charter; change the charter, not this file."*
The Dossier is stamped **draft** while any [Fineness check](fineness-and-hallmarks.md) fails and **final** otherwise.

Nothing here changes the charter, and nothing runs from these files. The only write is the publication record: one
audit event holding the file hashes.

| | |
|---|---|
| **Code (pure)** | [`src/insights/dossier/canonical.ts`](../../src/insights/dossier/canonical.ts) (`canonicalize`, `canonicalCharter`, `canonicalCharterHash`, `renderCanonicalFile`, `verifyCanonicalFile`, `printableLine`), [`markdown.ts`](../../src/insights/dossier/markdown.ts) (`renderProcedureMarkdown`, `mdText`, `mdBlock`, `mdCode`), [`bpmn.ts`](../../src/insights/dossier/bpmn.ts) (`renderBpmn`, `xmlText`), [`exceptions.ts`](../../src/insights/dossier/exceptions.ts) (`EXCEPTION_PATHS`), [`index.ts`](../../src/insights/dossier/index.ts) (`buildDossier`, `renderDossierFile`, `parseDossierFormat`, `dossierFilename`), [`src/insights/control-coverage.ts`](../../src/insights/control-coverage.ts) (`REPLAYED_CONTROL_IDS`, `controlEnforcement`, `GATE_RULES`) |
| **Code (store)** | [`index.ts`](../../src/insights/dossier/index.ts) (`loadDossierInputs`, the one reader), [`publish.ts`](../../src/insights/dossier/publish.ts) (`recordDossierPublished`, `dossierPublications`, `publicationStanding`) |
| **Page** | [`src/app/insights/dossier/page.tsx`](../../src/app/insights/dossier/page.tsx), [`DossierPanel.tsx`](../../src/components/insights/DossierPanel.tsx) |
| **Routes** | [`charter/export`](../../src/app/api/charter/export/route.ts), [`charter/dossier/publish`](../../src/app/api/charter/dossier/publish/route.ts) |
| **Demo** | [`scripts/demo-sections/dossier.ts`](../../scripts/demo-sections/dossier.ts) |
| **Types** | `DossierFormat`, `DossierManifest`, `ControlEnforcement` in [`src/core/types.ts`](../../src/core/types.ts) |
| **Tests** | [`dossier.test.ts`](../../tests/insights/dossier.test.ts), [`bpmn.test.ts`](../../tests/insights/bpmn.test.ts), [`dossier.routes.test.ts`](../../tests/insights/dossier.routes.test.ts), [`redteam/dossier-escaping.test.ts`](../../tests/redteam/dossier-escaping.test.ts) |

## What it shows

**`/insights/dossier`** (optionally `?version=<semver>`):

- a version picker: the active charter and every earlier version that still has a readable snapshot;
- the stamp (draft or final) with the rule that produced it, and the canonical SHA-256;
- the three files with their names, sizes, SHA-256 and a download button each;
- a **Publish** button, and the publication record for that version read back from the ledger. Each past publication
  is compared with the files generated now: *matches*, *same charter, files differ*, or *charter differs*;
- the Fineness Check, the Hallmarks and the Step Warrants (documented in
  [fineness-and-hallmarks.md](fineness-and-hallmarks.md));
- a preview of the Markdown procedure as source text. It is not rendered: charter text cannot become markup on the
  page.

An unknown `version` falls back to the active charter and says so.

**The procedure** has twelve sections: scope; roles and lanes; one block per step (lane, performer, target time,
warrant, model tasks, description, controls, next steps); the controls register; decision points; routing to the
review gate; clocks; exception paths; step warrants; change history; the Fineness Check; and the limits of the
document. Every control is printed with its enforcement (**replayed** or **declared-only**) and its hallmark line
(origin, since-version, verifier).

**The diagram** is one non-executable process: a lane per charter lane, a service task per agent step, a user task
for the human gate, a start and an end event, an exclusive gateway after each step that has more than one way out (on
the shipped charter: one, after the decision notice, with `decision = approved` and `decision = denied` as the flow
names), each control as a text annotation associated with its step, and diagram coordinates for every element.

**The canonical JSON file** is an envelope: `charterVersion`, `canonicalSha256`, `generatedFrom`, `stamp`,
`canonicalForm`, `referencesOutsideRegistry`, then `canonical` (`{ schemaVersion, charter }`), pretty-printed with
sorted keys.

**The demo section** prints the stamp, the canonical hash, each file's size and hash, the failed and warned Fineness
checks, the Hallmarks summary and the Step Warrants. It records the publication when the stamp is final and writes the
three files only with `--export=<dir>`.

## How it is computed

Deterministic throughout. `buildDossier(charter, context)` is pure: no clock, no store access, no model.
`loadDossierInputs(service, version?)` is the single place that reads the store, and the page, the routes and the demo
all go through it.

### Canonical JSON and the hash

`canonicalCharter(charter)` takes the declared fields of the charter (id, version, name, description, updatedAt,
nodes with their controls, edges, changelog) plus the **governed thresholds** (always present, `{}` when none is
governed) under `schemaVersion: 1`. A property the charter schema does not declare is not part of the canonical form.

`canonicalize` serialises that with object keys sorted by code unit, no insignificant whitespace, arrays in stored
order (step, control and changelog order carry meaning) and strings as `JSON.stringify` writes them. The **canonical
hash** is the SHA-256 of the UTF-8 bytes of that string. Two charters that differ only in key order give the same
bytes; changing any character of any control changes the hash.

The downloaded `.json` is not the canonical bytes. It is the envelope above; a reader re-serialises `canonical` in
canonical form and compares (`verifyCanonicalFile` does exactly that). In the file text, `<`, `>`, `&` and the two
Unicode line separators are written as `\u` escapes, so the parsed value is identical and the text cannot close a
script element if someone pastes it into a page.

### The procedure

Every value that comes from the charter, an amendment or a snapshot goes through `mdText` (or `mdBlock` at the start
of a paragraph or list item, `mdCode` for identifiers). `mdText` first reduces the value to one printable line
(`printableLine`: control characters, lone surrogates, non-characters and bidirectional override characters become
spaces and whitespace collapses), then writes `&`, `<`, `>` as entities and backslash-escapes the punctuation that
opens emphasis, code, links, headings, strike-through and table cells. A value can therefore not start a line, add a
table cell, or form a link or an image.

What the sections are built from:

| Section | Source |
|---|---|
| Roles, steps, decision points, change history | the charter document |
| Controls and the register | the charter, [`control-coverage.ts`](../../src/insights/control-coverage.ts) for the enforcement label, the Hallmarks for origin, since-version and verifier |
| Routing | the operator configuration and the routing in force under **this** charter version (the stricter of the two), and `GATE_RULES`, a code-owned list of every condition under which the review gate sends a claim to a person |
| Clocks | `MDL_902`, `NAIC_MODEL_PROFILE` and `REGULATORY_PROFILES` in [`src/core/regulatory.ts`](../../src/core/regulatory.ts): each clock with its reference, the source URL and the verification flag. Profiles other than the model text are printed with `needs_legal_review` |
| Exception paths | `EXCEPTION_PATHS`, a code-owned catalogue: trigger, host step, destination, ledger action |
| Step warrants, Fineness Check | [fineness-and-hallmarks.md](fineness-and-hallmarks.md) |

**Regulatory references.** A reference is printed only when it is an entry of `MDL_902`. A control that cites
anything else is printed as *"reference withheld (not in the regulatory registry)"* in the procedure and the diagram,
the Fineness Check fails `controls.references_in_registry`, and the Dossier is a draft. The canonical JSON keeps the
stored field verbatim (the hash must cover it) and lists the control's id under `referencesOutsideRegistry`.

**Replayed or declared-only.** `REPLAYED_CONTROL_IDS` lists the nine control ids that
[`conformance.ts`](../../src/agents/assayer/conformance.ts) evaluates. Every other control is declared-only: the
other six baseline controls, and every control an amendment adds. A governed-threshold control is declared-only with a
note that routing applies the number it states. `conformance.ts` is not edited; a source-scan test fails when the
list and the file disagree.

### The diagram

A string builder with no XML library. Element ids are generated from sanitised step ids and indexes (never from raw
control ids), every value goes through `xmlText` (one printable line; `& < > " '` as entities), and no CDATA section
or processing instruction is written. Lanes, columns and lane rows come from `computeCharterLayout`
([`layout.ts`](../../src/components/charter/layout.ts)), spread horizontally so events and gateways fit between the
tasks. Flows to undeclared steps and self-loops are dropped rather than written as dangling references.

### The stamp

`stamp = "final"` when no Fineness check fails, `"draft"` otherwise. Warnings do not block a final stamp.

### What each file's bytes depend on

The same charter and the same context give byte-identical files. The context is not the same for all three:

| File | Bytes depend on |
|---|---|
| Canonical JSON | the charter's declared fields and governed thresholds, the stamp, and which controls cite outside the registry |
| BPMN | the charter, the stamp, the layout constants, and the code-owned coverage and warrant registries |
| Procedure | all of the above, plus what it prints beside the charter: the operator routing configuration, the Fineness results (which read the ledger, the amendments and the snapshots), the Hallmarks, and whether the version is the active one |

So after a later amendment is accepted, an older version's canonical JSON and diagram are unchanged, while its
procedure now says *"not the active version"* and its Fineness section changes accordingly. The publication record
reports that case as *same charter, files differ*.

### Publication

`recordDossierPublished(deps, manifest, publishedBy)` validates the manifest (a version string, lowercase hex hashes,
exactly one `md`, one `bpmn` and one `json` file with positive byte counts), checks that the version exists and that
its canonical hash equals the one in the manifest, and appends **one** `charter.dossier.published` event:

```json
{ "charterVersion": "1.0.0", "canonicalSha256": "…", "stamp": "final", "active": true,
  "files": [{ "format": "md", "sha256": "…", "bytes": 27612 }, { "format": "bpmn", … }, { "format": "json", … }] }
```

Hashes, byte counts, a version and enumerated words only: no file content and no free text. The actor is the named
publisher and the timestamp comes from the injected clock. The files are not stored; they are regenerated on demand
and their hashes can be compared with the event. A draft can be published and is recorded as a draft.

## What it cannot tell you

- **Generated; not legally reviewed.** The procedure carries that banner. Deadlines come from the NAIC model text in
  the registry; the non-model state profiles keep their `needs_legal_review` flag and are printed with it. A printed
  reference means the reference exists in the registry, not that the control was legally reviewed.
- **Descriptive, not executable.** The BPMN process has `isExecutable="false"` and nothing builds or runs from any of
  the three files. The pipeline runs from code and reads the charter in the store.
- **The BPMN is structurally checked, not schema-validated.** Tests check that the file is well-formed, ids are
  unique, every `sourceRef`, `targetRef`, `flowNodeRef` and `bpmnElement` resolves, the element counts match the
  charter and every flow node has a shape. The file has **not** been validated against the BPMN 2.0 schema: the repo
  takes no XML parser dependency, and no schema validation was run while this feature was built. Open it in a modeler
  before calling it interoperable. Lanes are written in a process-level lane set without a pool; some modelers expect
  a pool around lanes.
- **The BPMN flattens the review gate.** A straight-through approval recorded by policy and a decision made by a
  person are one user task. The gateway models the approved / denied branch after the decision notice, not the
  routing decision.
- **Declared-only controls are statements.** Six baseline controls and every amendment-added control have no
  conformance evaluator. They are printed as declared-only; the code may still do what a baseline one describes, but
  nothing reports a deviation against it. Accepting an amendment that adds a control changes the documents and
  enforces nothing new.
- **A final stamp is about form.** It means no Fineness check failed. It does not mean the process is right.
- **The canonical hash is not a signature.** It identifies charter content. It proves nothing about who produced a
  file, and someone who can rewrite the store can rewrite the charter and its hash together.
- **The exception catalogue is authored.** It describes what the code does today and a test checks that every ledger
  action it names is still written by the code. It is not derived from the ledger, it is not a count of how often a
  path was taken, and a test cannot show that the prose is complete.
- **The operator setting is today's.** The routing table prints the operator configuration at generation time; the
  setting in force when an older claim was graded is not recorded.
- **Bare URLs stay text.** Markdown renderers that auto-link bare URLs will link a URL that appears in charter text.
- **Decision tables are plain tables.** The routing rules are printed as a Markdown table. There is no DMN file.

## Tests

`tests/insights/dossier.test.ts`: canonical JSON is stable under key reordering at every depth and its hash changes
when any control's text, kind, reference or order changes; the shipped charter's canonical hash and the hash and size
of each generated file are pinned; the three files are byte-identical across calls and each opens with the version,
the hash and the generated-from note; the procedure's sections, the enforcement label and hallmark line of every
control, the routing table and the clocks; every printed reference is a registry entry and an invented one is
withheld; the replayed-control list equals the control ids `conformance.ts` references and the threshold-control ids
equal the ones `applyCharterChange` writes (source scans); every ledger action in the exception catalogue is still
written by `src/core` or `src/agents`; the escaping helpers; `loadDossierInputs` against a real store;
`recordDossierPublished` (one event, hashes and counts only, refusals); and the demo section.

`tests/insights/bpmn.test.ts`: a strict scanner written in the test parses the file; ids are unique NCNames; every
reference resolves; `incoming` / `outgoing` mirror the flows; 10 tasks (9 service, 1 user), 1 exclusive gateway, 6
lanes and 15 annotations for the shipped charter; every flow node is in exactly one lane and has a shape inside it;
no two shapes overlap; flows run from the source's right edge to the target's left edge; amended, branching,
multi-start, unknown-lane, hostile-id and empty charters stay structurally sound.

`tests/insights/dossier.routes.test.ts`: the routes and the page against a real service on a temp store (below).

`tests/redteam/dossier-escaping.test.ts`: markup, CDATA and comment terminators, processing instructions, a DOCTYPE,
entities, attribute breakouts, table pipes, Markdown block markers, spoofed header lines, control characters and
statute lookalikes are placed in every charter and amendment slot. The procedure keeps exactly the line structure of
the same charter with harmless text; the diagram keeps exactly the same elements and attributes; the JSON round-trips
the values and holds no `<`, `>` or `&`; no lookalike reference is printed; the page components render the text inert.

## API

Rows for the endpoint summary:

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | [`/api/charter/export`](#get-apicharterexport) | open | One Charter Dossier file (Markdown procedure, BPMN 2.0 XML or canonical JSON) as a download |
| POST | [`/api/charter/dossier/publish`](#post-apicharterdossierpublish) | admin | Record a dossier publication: one ledger event with the three file hashes |

### GET /api/charter/export

One file of the Charter Dossier, generated on request from the active charter or, with `version`, from that version's
snapshot. The same charter version and store give the same bytes.

**Query:** `format` = `md` | `bpmn` | `json` (required; validated before the store is read) · `version` (optional,
at most 32 characters; defaults to the active version)

**200** the file, with `Content-Type` `text/markdown; charset=utf-8`, `application/xml; charset=utf-8` or
`application/json; charset=utf-8`, and:

- `Content-Disposition: attachment; filename="meridian-charter-v<version>.<format>"` (the version is reduced to
  `[0-9A-Za-z._-]`),
- `X-Meridian-Canonical-Sha256` (the charter's canonical hash), `X-Meridian-File-Sha256` (SHA-256 of this body) and
  `X-Meridian-Dossier-Stamp` (`draft` | `final`),
- `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`.

**Errors:** 400 `format must be "md", "bpmn" or "json"` (missing or unsupported), 400 for an over-long `version` ·
404 `"Charter version … not found"`. Errors are JSON in the standard shape.

The BPMN is structurally checked by tests, not validated against the BPMN schema. None of the files is executable.

```bash
curl -s -OJ "$BASE/api/charter/export?format=md"
curl -s "$BASE/api/charter/export?format=json&version=1.0.0" | jq '{charterVersion, canonicalSha256, stamp}'
curl -sI "$BASE/api/charter/export?format=bpmn" | grep -i '^x-meridian'
```

### POST /api/charter/dossier/publish

Records that a named person took the three generated files of a charter version as its documents of record. The
files are regenerated on the server, never uploaded. One `charter.dossier.published` event is appended with the
version, the canonical hash, the stamp and each file's SHA-256 and byte count. Nothing else is written and the charter
is not changed. A draft can be published and is recorded as a draft.

**Body** (route-local, strict): `{ "publishedBy": string (1–120), "version"?: string (1–32), "canonicalSha256"?: string (64 lowercase hex), "shown"?: { "stamp"?: "draft" | "final", "files"?: [{ "format", "sha256" }] } }`.
`canonicalSha256` is the hash the publisher was shown; when given, publishing is refused if the stored charter no
longer matches it. The canonical hash covers the charter only, while the stamp and the procedure also depend on the
Fineness Check and the routing in force, so a caller that showed a person the stamp and file hashes sends them as
`shown`: publishing is then refused if the dossier generated now differs, and what is recorded is what that person
saw. `shown` is compared and discarded, never recorded.

**201** `{ "manifest": DossierManifest, "message": "Dossier for charter v… recorded on the audit ledger as FINAL|DRAFT (…). The ledger holds the file hashes, not the files." }`,
where `DossierManifest` is `{ charterVersion, canonicalSha256, stamp: "draft" | "final", files: { format, sha256, bytes }[] }`
([types](../../src/core/types.ts)).

**Errors:** 400 (missing or blank `publishedBy`, an unknown key, a malformed hash, wrong content type, malformed JSON) ·
404 `"Charter version … not found"` · 409 when `canonicalSha256` is given and the stored charter no longer matches it,
or when `shown` is given and the dossier generated now differs from it ·
admin-guard errors (the guard runs before the body or the store is read).

```bash
curl -s -X POST "$BASE/api/charter/dossier/publish" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"publishedBy":"governance.lead"}' | jq '.manifest'
curl -s "$BASE/api/audit?limit=5" | jq '.events[] | select(.action == "charter.dossier.published") | .detail'
```

## Source confidence

- Generated design documents from the confirmed model: **primary_source**. Meridian generates a deterministic
  Markdown procedure and canonical JSON from a charter version; the header says the charter, not the file, is the
  source.
- Publishing and export to the build pipeline, including a BPMN diagram: **primary_source**. Here: download routes
  and an audited publish event carrying file hashes. There is no external repository, and the BPMN is structurally
  checked, not XSD-validated.
- Process model interchange in BPMN 2.0 XML: **primary_source**. Lanes, service and user tasks, one exclusive
  gateway, annotations, diagram coordinates. Descriptive, not executable.
- Structured process model (steps, roles, systems, rules, exceptions, metrics): **primary_source**; already in
  Meridian as charter nodes, lanes, agents, controls and conditional edges. The Dossier renders them as a procedure
  and adds a code-catalogued exception-path section.
- Version history with documents kept consistent with the model: **press_or_analyst**. The documents are regenerated
  from any version that has a snapshot. Restore is not built.
- Hand-off to coding agents that build the orchestrated case: **press_or_analyst**; out of scope. The canonical JSON
  and the Markdown are machine-readable, but nothing builds from them, and this is not claimed.
- Decision logic as DMN decision tables: **primary_source** (current DMN version unconfirmed); out of scope. The
  routing rules are printed as a plain table.

These confidence levels come from search-result excerpts of the sources, not full-page reads. They describe what
process-intelligence tools document as design-time outputs; Meridian's files are its own implementation and are not
presented as a copy of any vendor's feature.
