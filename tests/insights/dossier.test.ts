/**
 * Charter Dossier (WP6): canonical JSON and its hash, the generated procedure, the registries that the documents
 * print from (replayed controls, threshold controls, exception paths) pinned to the code they describe, the store
 * loader, and the publication record.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeInsightDeps, TEST_NOW } from "../helpers";
import { demoSection } from "../../scripts/demo-sections/dossier";
import { createDemoIo } from "../../scripts/demo-sections/io";
import { CONTROL_IDS, DEFAULT_PROCESS_CHARTER, DEFAULT_ROUTING, THRESHOLD_KEYS, applyCharterChange, effectiveRouting } from "@/agents/assayer/charter";
import { ConflictError, NotFoundError, ValidationError } from "@/core/errors";
import { MDL_902 } from "@/core/regulatory";
import type { CharterAmendment, DossierManifest, ProcessCharter, RoutingThresholdKey } from "@/core/types";
import { ENFORCEMENT_LABEL, REPLAYED_CONTROL_IDS, THRESHOLD_CONTROL_IDS, controlEnforcement, enforcementNote, isThresholdControl } from "@/insights/control-coverage";
import { DOSSIER_FORMATS, buildDossier, dossierFilename, loadDossierInputs, parseDossierFormat, renderDossierFile, uriComponent, type DossierContext } from "@/insights/dossier";
import { DOSSIER_SCHEMA_VERSION, GENERATED_NOTE, canonicalCharter, canonicalCharterHash, canonicalCharterJson, canonicalize, htmlSafeJson, printableLine, sha256Hex, verifyCanonicalFile } from "@/insights/dossier/canonical";
import { EXCEPTION_PATHS } from "@/insights/dossier/exceptions";
import { NOT_LEGALLY_REVIEWED, WITHHELD_REFERENCE, mdBlock, mdCode, mdText } from "@/insights/dossier/markdown";
import { DOSSIER_PUBLISHED_ACTION, recordDossierPublished } from "@/insights/dossier/publish";
import { assessCharter } from "@/insights/fineness";
import { hallmarksFor } from "@/insights/hallmarks";

const AT = "2026-11-02T12:00:00.000Z";
const base = (): ProcessCharter => structuredClone(DEFAULT_PROCESS_CHARTER);

/** The context a store would produce for `charter` as the active document with only its own snapshot. */
function contextFor(charter: ProcessCharter, amendments: CharterAmendment[] = [], earlier: ProcessCharter[] = []): DossierContext {
  const snapshots = new Map<string, ProcessCharter>([...earlier, charter].map((c) => [c.version, structuredClone(c)]));
  return {
    routing: { operator: DEFAULT_ROUTING, effective: effectiveRouting(DEFAULT_ROUTING, charter) },
    fineness: assessCharter(charter, { snapshots, amendments, events: [], isActive: true }),
    hallmarks: hallmarksFor(charter, snapshots, amendments, []),
    amendments,
    isActive: true,
  };
}

const accepted = (id: string, overrides: Partial<CharterAmendment> = {}): CharterAmendment => ({
  id,
  createdAt: AT,
  source: "impact_study",
  title: "t",
  description: "d",
  change: {},
  evidenceClaimIds: [],
  status: "accepted",
  resolvedAt: AT,
  resolvedBy: "risk.owner",
  ...overrides,
});

/** Reverses the keys of every object, at every depth (arrays keep their order). */
function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reverseKeys(v)]));
  return value;
}

describe("canonical JSON", () => {
  it("is stable under key reordering at every depth, and so is its hash", () => {
    const charter = base();
    const shuffled = reverseKeys(charter) as ProcessCharter;
    expect(Object.keys(shuffled)).not.toEqual(Object.keys(charter));
    expect(canonicalCharterJson(shuffled)).toBe(canonicalCharterJson(charter));
    expect(canonicalCharterHash(shuffled)).toBe(canonicalCharterHash(charter));
    expect(canonicalize({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}');
    expect(canonicalize({ a: undefined, b: Number.NaN, c: () => 1, d: [undefined] })).toBe('{"b":null,"d":[null]}');
  });

  it("changes its hash when any control text changes, and when order that carries meaning changes", () => {
    const original = canonicalCharterHash(base());
    for (const node of base().nodes) {
      for (let i = 0; i < node.controls.length; i++) {
        const mutated = base();
        const target = mutated.nodes.find((n) => n.id === node.id) as ProcessCharter["nodes"][number];
        target.controls[i].description += ".";
        expect(canonicalCharterHash(mutated), target.controls[i].id).not.toBe(original);
      }
    }
    const swapped = base();
    swapped.nodes.reverse();
    expect(canonicalCharterHash(swapped)).not.toBe(original);
    const relabelled = base();
    relabelled.nodes[0].controls[0].kind = "sla";
    expect(canonicalCharterHash(relabelled)).not.toBe(original);
    const cited = base();
    cited.nodes[3].controls[0].regulatoryRef = MDL_902.decision;
    expect(canonicalCharterHash(cited)).not.toBe(original);
  });

  it("includes the schema version and the governed thresholds, as an empty object when none is governed", () => {
    const plain = canonicalCharter(base());
    expect(plain.schemaVersion).toBe(DOSSIER_SCHEMA_VERSION);
    expect(plain.charter.thresholds).toEqual({});
    expect(canonicalCharterJson(base())).toContain('"thresholds":{}');
    const governed = applyCharterChange(base(), { kind: "adjust_threshold", key: "routing.maxFraudScore", from: 0.25, to: 0.1 }, { at: AT });
    expect(canonicalCharter(governed).charter.thresholds).toEqual({ "routing.maxFraudScore": 0.1 });
    expect(canonicalCharterHash(governed)).not.toBe(canonicalCharterHash(base()));
    // A property the charter schema does not declare is not part of the canonical form.
    expect(canonicalCharterHash({ ...base(), note: "scratch" } as ProcessCharter)).toBe(canonicalCharterHash(base()));
  });

  it("pins the shipped charter's canonical hash", () => {
    expect(canonicalCharterHash(DEFAULT_PROCESS_CHARTER)).toBe("b6dc090c164e4cfdf9a2f7ed3268659f11083a1c20fa1bc2ed6d632c8fc3d6aa");
    expect(canonicalCharterHash(DEFAULT_PROCESS_CHARTER)).toBe(sha256Hex(canonicalCharterJson(DEFAULT_PROCESS_CHARTER)));
  });

  it("htmlSafeJson writes markup characters as escapes and parses to the same value", () => {
    const value = { a: `</script><b>&"x"` + String.fromCharCode(0x2028, 0x2029) };
    const safe = htmlSafeJson(JSON.stringify(value));
    expect(safe).not.toMatch(/[<>&]/);
    expect(safe).not.toContain(String.fromCharCode(0x2028));
    expect(safe).not.toContain(String.fromCharCode(0x2029));
    expect(JSON.parse(safe)).toEqual(value);
  });
});

describe("the three generated files for the shipped charter", () => {
  const charter = base();
  const ctx = contextFor(charter);
  const dossier = buildDossier(charter, ctx);
  const file = (format: "md" | "bpmn" | "json") => dossier.files.find((f) => f.format === format)?.content ?? "";

  it("are byte-identical across calls, and the manifest carries their hashes and sizes", () => {
    const again = buildDossier(base(), contextFor(base()));
    expect(again.files.map((f) => f.content)).toEqual(dossier.files.map((f) => f.content));
    expect(again.manifest).toEqual(dossier.manifest);
    expect(dossier.files.map((f) => f.format)).toEqual([...DOSSIER_FORMATS]);
    for (const f of dossier.files) {
      expect(f.sha256).toBe(sha256Hex(f.content));
      expect(f.bytes).toBe(Buffer.byteLength(f.content, "utf8"));
      expect(f.content.endsWith("\n")).toBe(true);
      expect(renderDossierFile(f.format, charter, ctx)).toBe(f.content);
    }
    expect(dossier.manifest).toEqual({
      charterVersion: "1.0.0",
      canonicalSha256: canonicalCharterHash(charter),
      stamp: "final",
      files: dossier.files.map((f) => ({ format: f.format, sha256: f.sha256, bytes: f.bytes })),
    });
    expect(dossier.files.map((f) => f.filename)).toEqual(["meridian-charter-v1.0.0.md", "meridian-charter-v1.0.0.bpmn", "meridian-charter-v1.0.0.json"]);
    expect(dossier.files.map((f) => f.contentType)).toEqual(["text/markdown; charset=utf-8", "application/xml; charset=utf-8", "application/json; charset=utf-8"]);
  });

  it("every file opens with the version, the canonical hash and the generated-from note", () => {
    const hash = canonicalCharterHash(charter);
    expect(file("md").split("\n").slice(0, 9)).toEqual([
      "# Claims Adjudication — Process Charter: procedure",
      "",
      "- Charter version: 1.0.0",
      `- Canonical SHA-256: ${hash}`,
      `- ${GENERATED_NOTE}`,
      "- Stamp: FINAL (no Fineness check fails; 3 warnings)",
      "- Charter last changed: 2026-09-01 (active version)",
      "",
      `> ${NOT_LEGALLY_REVIEWED}`,
    ]);
    expect(file("bpmn").split("\n").slice(0, 2)).toEqual([
      '<?xml version="1.0" encoding="UTF-8"?>',
      `<!-- Charter version 1.0.0. Canonical SHA-256 ${hash}. ${GENERATED_NOTE} Stamp FINAL. -->`,
    ]);
    expect(file("json").split("\n").slice(0, 8)).toEqual([
      "{",
      '  "charterVersion": "1.0.0",',
      `  "canonicalSha256": "${hash}",`,
      `  "generatedFrom": "${GENERATED_NOTE}",`,
      '  "stamp": "final",',
      '  "canonicalForm": "canonicalSha256 is the SHA-256 of the UTF-8 bytes of the canonical member serialised with sorted keys and no whitespace",',
      '  "referencesOutsideRegistry": [],',
      '  "canonical": {',
    ]);
    expect(GENERATED_NOTE).toBe("Generated from the Process Charter; change the charter, not this file.");
    expect(NOT_LEGALLY_REVIEWED).toMatch(/^Generated; not legally reviewed\./);
  });

  it("pins a snapshot of each generated file for the shipped charter, by hash and size", () => {
    // A deliberate change to a generator, the exception catalogue, the gate-rule registry or the regulatory registry
    // changes these. Regenerate, read the diff of the file itself, then update the pin; never update it unread.
    expect(Object.fromEntries(dossier.files.map((f) => [f.format, { sha256: f.sha256, bytes: f.bytes }]))).toEqual({
      md: { sha256: "debcd3052e76cd3b47dfaf1146479fab6ab396c4090c6f8e31707aecaee98f6f", bytes: 27612 },
      bpmn: { sha256: "242a43f4cee399d0c2f758fb7e0f6bf37761acc4d62449f442b89e9670907dcb", bytes: 26930 },
      json: { sha256: "7fd7e3e53646d804f3a00f34be3d4c0c99b73f6b219e1028c8da74eb3d4adf08", bytes: 11612 },
    });
  });

  it("the JSON file's canonical member re-derives the stated hash", () => {
    expect(verifyCanonicalFile(file("json"))).toEqual({ ok: true, stated: dossier.canonicalSha256, actual: dossier.canonicalSha256 });
    const parsed = JSON.parse(file("json")) as { canonical: unknown };
    expect(parsed.canonical).toEqual(canonicalCharter(charter));
    const tampered = file("json").replace("Acknowledge notification of claim within 15 days", "Acknowledge notification of claim within 150 days");
    expect(tampered).not.toBe(file("json"));
    expect(verifyCanonicalFile(tampered).ok).toBe(false);
    expect(verifyCanonicalFile("not json").ok).toBe(false);
    expect(verifyCanonicalFile("{}").ok).toBe(false);
  });

  it("the procedure has its twelve sections and one block per step, in order", () => {
    const md = file("md");
    expect(md.split("\n").filter((l) => l.startsWith("## "))).toEqual([
      "## 1. Scope",
      "## 2. Roles and lanes",
      "## 3. Procedure",
      "## 4. Controls register",
      "## 5. Decision points",
      "## 6. Routing to the review gate",
      "## 7. Clocks",
      "## 8. Exception paths",
      "## 9. Step warrants",
      "## 10. Change history",
      "## 11. Fineness Check",
      "## 12. Limits of this document",
    ]);
    expect(md.split("\n").filter((l) => l.startsWith("### "))).toEqual(charter.nodes.map((n, i) => `### 3.${i + 1} ${mdText(n.label)} (\`${n.id}\`)`));
    expect(md.split("\n").filter((l) => l.startsWith("# "))).toHaveLength(1);
  });

  it("labels every control replayed or declared-only, with its hallmark line", () => {
    const md = file("md");
    const controls = charter.nodes.flatMap((n) => n.controls.map((c) => ({ node: n.id, ...c })));
    expect(controls).toHaveLength(15);
    const register = md.slice(md.indexOf("## 4. Controls register"), md.indexOf("## 5. Decision points"));
    for (const c of controls) {
      const label = ENFORCEMENT_LABEL[controlEnforcement(c.id)];
      // In the step procedure...
      expect(md).toContain(`- \`${c.id}\` (${c.kind}, ${label}): `);
      // ...and in the register row: control, step, kind, enforcement.
      expect(register).toContain(`| \`${c.id}\` | \`${c.node}\` | ${c.kind} | ${label} | `);
    }
    expect(register).toContain("15 controls: 9 replayed by the conformance check, 6 declared-only.");
    expect(register).toContain("| `CTRL-ACK-15D` | `acknowledge` | sla | replayed | NAIC MDL-902 §6A | baseline | v1.0.0 | unattested (seeded baseline) | — |");
    expect(md.match(/Hallmark: baseline, since v1\.0\.0, verifier: unattested \(seeded baseline\)\./g)).toHaveLength(15);
    expect(md).toContain("It is not a legal verification of the control.");
  });

  it("prints the routing in force, the clocks with their references, the state profiles' review flags and the limits", () => {
    const md = file("md");
    expect(md).toContain("| `routing.autoApproveLimitCents` | $5,000.00 | not governed | $5,000.00 |");
    expect(md).toContain("| `routing.minGradeScore` | 85 | not governed | 85 |");
    expect(md).toContain("| `routing.maxFraudScore` | 0.25 | not governed | 0.25 |");
    expect(md).toContain("| Acknowledge notification of claim | 15 days | NAIC MDL-902 §6A |");
    expect(md).toContain("| Accept or deny after proofs of loss | 21 days | NAIC MDL-902 §7A |");
    expect(md).toContain("Source: NAIC Model Regulation 902 (model text), https://content.naic.org/sites/default/files/model-law-902.pdf. Verification flag: `model_text`.");
    expect(md.match(/`needs_legal_review`: illustrative, confirm against the adopting state's regulation before use/g)).toHaveLength(2);
    expect(md).toContain("Claimant email differs from the policyholder email on file. Enforced by the gate; no control on this charter declares it.");
    expect(md).toContain("- It is descriptive. Nothing executes from it;");
    expect(md).toContain("There is no score: passing means the charter is well-formed, not that it is correct.");
    expect(md).toContain("- WARN `controls.declared_only`:");
    // The exception catalogue and the warrants are printed as tables with every entry.
    for (const x of EXCEPTION_PATHS) expect(md).toContain(`| ${mdText(x.name)} | `);
    expect(md).toContain("| Disburse payment (`payment`) | `payment-agent` | Rule-automated | `letter.opening.payment_confirmation` (letter) |");
    expect(md).toContain("| Human review gate (`human_review`) | a person | Human | ");
  });

  it("every regulatory reference printed in the procedure and the diagram is a registry entry", () => {
    const registry = new Set<string>(Object.values(MDL_902));
    const longest = [...registry].sort((a, b) => b.length - a.length);
    const cited = charter.nodes.flatMap((n) => n.controls).filter((c) => c.regulatoryRef !== undefined);
    expect(cited).toHaveLength(9);
    for (const c of cited) expect(registry.has(c.regulatoryRef as string), c.id).toBe(true);
    // Every section citation ("NAIC MDL-902 §…") in either file starts with a registry entry.
    const mentionsIn = (text: string) => [...text.matchAll(/NAIC MDL-902 §[^|\n]{0,40}/g)].map((m) => m[0]);
    const md = mentionsIn(file("md"));
    const bpmn = mentionsIn(file("bpmn"));
    // The diagram prints a reference once per citing control; the procedure prints it in the step block, the
    // register row and the clocks table as well.
    expect(bpmn).toHaveLength(cited.length);
    expect(md.length).toBeGreaterThan(cited.length * 2);
    for (const mention of [...md, ...bpmn]) expect(longest.some((ref) => mention.startsWith(ref)), mention).toBe(true);
    // The Authority column of the controls register holds a registry entry or a dash, nothing else.
    const register = file("md").slice(file("md").indexOf("## 4. Controls register"), file("md").indexOf("## 5. Decision points"));
    const authorities = register
      .split("\n")
      .filter((l) => l.startsWith("| `CTRL-"))
      .map((l) => l.split(" | ")[4]);
    expect(authorities).toHaveLength(15);
    for (const cell of authorities) expect(cell === "—" || registry.has(cell), cell).toBe(true);
    expect(authorities.filter((cell) => cell !== "—")).toHaveLength(cited.length);
  });
});

describe("a charter that cites a reference the registry does not hold", () => {
  const charter = base();
  charter.nodes[3].controls.push({ id: "CTRL-LOCAL", kind: "evidence", description: "A local rule that cites a statute nobody checked.", regulatoryRef: "Made-Up Statute §9" });
  const ctx = contextFor(charter);
  const dossier = buildDossier(charter, ctx);
  const file = (format: "md" | "bpmn" | "json") => dossier.files.find((f) => f.format === format)?.content ?? "";

  it("never prints the reference in the procedure or the diagram, and is stamped draft", () => {
    expect(file("md")).not.toContain("Made-Up Statute");
    expect(file("bpmn")).not.toContain("Made-Up Statute");
    expect(file("md")).toContain(`| \`CTRL-LOCAL\` | \`verify\` | evidence | declared-only | ${WITHHELD_REFERENCE} |`);
    expect(file("bpmn")).toContain("(reference withheld: not in the regulatory registry)");
    expect(dossier.stamp).toBe("draft");
    expect(file("md")).toContain("- Stamp: DRAFT (1 Fineness check fails: `controls.references_in_registry`)");
    expect(file("bpmn").split("\n")[1]).toMatch(/Stamp DRAFT\. -->$/);
    expect(dossier.manifest.stamp).toBe("draft");
  });

  it("keeps the field in the canonical JSON, so the hash covers it, and names the control in the envelope", () => {
    const parsed = JSON.parse(file("json")) as { stamp: string; referencesOutsideRegistry: string[]; canonical: { charter: ProcessCharter } };
    expect(parsed.stamp).toBe("draft");
    expect(parsed.referencesOutsideRegistry).toEqual(["CTRL-LOCAL"]);
    expect(parsed.canonical.charter.nodes[3].controls.at(-1)?.regulatoryRef).toBe("Made-Up Statute §9");
    const without = structuredClone(charter);
    delete without.nodes[3].controls.at(-1)?.regulatoryRef;
    expect(canonicalCharterHash(without)).not.toBe(dossier.canonicalSha256);
  });
});

describe("a charter changed by amendments", () => {
  const v1 = base();
  const v2 = applyCharterChange(v1, { kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 500_000, to: 250_000 }, { at: AT, proposalId: "AMD-WIF.AUTO_APPROVE_LIMIT-001" });
  const amendments = [accepted("AMD-WIF.AUTO_APPROVE_LIMIT-001", { change: { kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 500_000, to: 250_000 } })];
  const md = renderDossierFile("md", v2, contextFor(v2, amendments, [v1]));

  it("shows the governed threshold, its control with the resolver, and the change history row", () => {
    expect(md).toContain("- Charter version: 1.1.0");
    expect(md).toContain("| `routing.autoApproveLimitCents` | $5,000.00 | $2,500.00 | $2,500.00 |");
    expect(md).toContain("| `CTRL-THRESHOLD-AUTO-APPROVE-LIMIT` | `grade` | four_eyes | declared-only (the threshold it states is applied by routing; no conformance evaluator replays it) | — | amendment `AMD-WIF.AUTO_APPROVE_LIMIT-001` | v1.1.0 | risk.owner | 0 |");
    expect(md).toContain("| v1.1.0 | 2026-11-02 | Adjusted routing.autoApproveLimitCents from $5,000.00 to $2,500.00 | `AMD-WIF.AUTO_APPROVE_LIMIT-001` | risk.owner |");
    expect(md).toContain("16 controls: 9 replayed by the conformance check, 7 declared-only.");
  });

  it("the stricter operator setting still wins in the 'in force' column", () => {
    const ctx = contextFor(v2, amendments, [v1]);
    const strict = { ...DEFAULT_ROUTING, autoApproveLimitCents: 100_000 };
    const text = renderDossierFile("md", v2, { ...ctx, routing: { operator: strict, effective: effectiveRouting(strict, v2) } });
    expect(text).toContain("| `routing.autoApproveLimitCents` | $1,000.00 | $2,500.00 | $1,000.00 |");
  });
});

describe("the registries the documents print from are pinned to the code", () => {
  it("the replayed-control list equals the control ids conformance.ts references", () => {
    const source = readFileSync(join(process.cwd(), "src/agents/assayer/conformance.ts"), "utf8");
    const keys = new Set([...source.matchAll(/CONTROL_IDS\.([A-Za-z0-9_]+)/g)].map((m) => m[1]));
    const ids = [...keys].map((k) => (CONTROL_IDS as Record<string, string>)[k]);
    expect(ids.every((id) => typeof id === "string")).toBe(true);
    expect(new Set(ids)).toEqual(new Set(REPLAYED_CONTROL_IDS));
    expect(REPLAYED_CONTROL_IDS).toHaveLength(9);
    expect(new Set(REPLAYED_CONTROL_IDS).size).toBe(9);
    // Six of the fifteen baseline controls are therefore declared-only.
    const baseline = DEFAULT_PROCESS_CHARTER.nodes.flatMap((n) => n.controls.map((c) => c.id));
    expect(baseline.filter((id) => controlEnforcement(id) === "declared_only")).toEqual([
      CONTROL_IDS.fnolDated,
      CONTROL_IDS.sorLinked,
      CONTROL_IDS.payoutMath,
      CONTROL_IDS.riskRouting,
      CONTROL_IDS.payoutIdempotent,
      CONTROL_IDS.sorSettled,
    ]);
    // A control an amendment adds has no evaluator.
    expect(controlEnforcement("CTRL-SRC-001-1")).toBe("declared_only");
    expect(controlEnforcement("CTRL-ANYTHING")).toBe("declared_only");
  });

  it("the threshold-control ids equal the ones applyCharterChange writes", () => {
    const values: Record<RoutingThresholdKey, { from: number; to: number }> = {
      "routing.autoApproveLimitCents": { from: 500_000, to: 250_000 },
      "routing.minGradeScore": { from: 85, to: 90 },
      "routing.maxFraudScore": { from: 0.25, to: 0.1 },
    };
    expect(Object.keys(THRESHOLD_CONTROL_IDS)).toEqual([...THRESHOLD_KEYS]);
    for (const key of THRESHOLD_KEYS) {
      const next = applyCharterChange(base(), { kind: "adjust_threshold", key, ...values[key] }, { at: AT });
      const added = (next.nodes.find((n) => n.id === "grade") as ProcessCharter["nodes"][number]).controls.at(-1);
      expect(added?.id).toBe(THRESHOLD_CONTROL_IDS[key]);
      expect(isThresholdControl(added?.id ?? "")).toBe(true);
      expect(enforcementNote(added?.id ?? "")).toContain("applied by routing");
    }
    expect(enforcementNote(CONTROL_IDS.ack15d)).toBeUndefined();
  });

  it("every ledger action in the exception catalogue is still written by src/core or src/agents", () => {
    const read = (dir: string): string =>
      readdirSync(dir, { withFileTypes: true })
        .map((entry) => (entry.isDirectory() ? read(join(dir, entry.name)) : /\.tsx?$/.test(entry.name) ? readFileSync(join(dir, entry.name), "utf8") : ""))
        .join("\n");
    const source = `${read(join(process.cwd(), "src/core"))}\n${read(join(process.cwd(), "src/agents"))}`;
    const outcomeStatuses = /status: "completed" \| "waiting" \| "skipped" \| "failed";/.test(source) ? ["completed", "waiting", "skipped", "failed"] : [];
    const stepTemplate = source.includes("action: `step.${outcome.status}`");
    for (const path of EXCEPTION_PATHS) {
      expect(path.ledgerActions.length, path.id).toBeGreaterThan(0);
      for (const action of path.ledgerActions) {
        const literal = source.includes(`"${action}"`);
        const templated = action.startsWith("step.") && stepTemplate && outcomeStatuses.includes(action.slice("step.".length));
        expect(literal || templated, `${path.id}: ${action}`).toBe(true);
      }
    }
    const steps = new Set<string>(DEFAULT_PROCESS_CHARTER.nodes.map((n) => n.id));
    for (const path of EXCEPTION_PATHS) expect(path.host === "any" || steps.has(path.host), path.id).toBe(true);
    expect(new Set(EXCEPTION_PATHS.map((p) => p.id)).size).toBe(EXCEPTION_PATHS.length);
    expect(EXCEPTION_PATHS.length).toBeGreaterThanOrEqual(8);
  });
});

describe("Markdown escaping helpers", () => {
  it("mdText keeps a value on one line and neutralises inline markup", () => {
    expect(mdText("a | b")).toBe("a \\| b");
    expect(mdText("line one\n\n## heading\r\n- item")).toBe("line one \\#\\# heading - item");
    expect(mdText("<b>&amp;</b>")).toBe("&lt;b&gt;&amp;amp;&lt;/b&gt;");
    expect(mdText("[x](javascript:alert(1))")).toBe("\\[x\\](javascript:alert(1))");
    expect(mdText("`code` *em* ~~gone~~ \\")).toBe("\\`code\\` \\*em\\* \\~\\~gone\\~\\~ \\\\");
    expect(mdText("human_review and _em_ and __strong__")).toBe("human_review and \\_em\\_ and \\_\\_strong\\_\\_");
    expect(mdText(`tab\tand${String.fromCharCode(0, 7, 27)}controls`)).toBe("tab and controls");
    expect(mdText(undefined)).toBe("");
    expect(mdText("1.0.0")).toBe("1.0.0");
  });

  it("mdBlock also escapes a leading list or rule marker", () => {
    expect(mdBlock("- item")).toBe("\\- item");
    expect(mdBlock("+ item")).toBe("\\+ item");
    expect(mdBlock("=== underline")).toBe("\\=== underline");
    expect(mdBlock("1. first")).toBe("1\\. first");
    expect(mdBlock("12) twelfth")).toBe("12\\) twelfth");
    expect(mdBlock("> quote")).toBe("&gt; quote");
    expect(mdBlock("# heading")).toBe("\\# heading");
    expect(mdBlock("plain text")).toBe("plain text");
  });

  it("mdCode uses a code span only for plain identifiers", () => {
    expect(mdCode("CTRL-ACK-15D")).toBe("`CTRL-ACK-15D`");
    expect(mdCode("routing.maxFraudScore")).toBe("`routing.maxFraudScore`");
    expect(mdCode("AMD-WIF.AUTO_APPROVE_LIMIT-001")).toBe("`AMD-WIF.AUTO_APPROVE_LIMIT-001`");
    expect(mdCode("x` | **y**")).toBe("x\\` \\| \\*\\*y\\*\\*");
    expect(mdCode("- 1")).toBe("\\- 1");
  });
});

describe("text hygiene shared by the procedure and the diagram", () => {
  const cc = (...codes: number[]) => String.fromCharCode(...codes);

  it("printableLine keeps a value on one line and replaces what cannot be shown", () => {
    expect(printableLine("  two\n\nlines\tand\r\nmore  ")).toBe("two lines and more");
    expect(printableLine(`a${cc(0, 7, 27, 0x7f, 0x85, 0x9f)}b`)).toBe("a b");
    // Line and paragraph separators, a lone surrogate, non-characters.
    expect(printableLine(`a${cc(0x2028)}b${cc(0x2029)}c`)).toBe("a b c");
    expect(printableLine(`a${cc(0xd800)}b${cc(0xdc00)}c`)).toBe("a b c");
    expect(printableLine(`a${cc(0xfffe)}b${cc(0xffff)}c${cc(0xfdd0)}d`)).toBe("a b c d");
    // Bidirectional overrides and isolates cannot reorder a sentence in the generated document.
    expect(printableLine(`pay ${cc(0x202e)}reven${cc(0x202c)} before a decision ${cc(0x2066)}x${cc(0x2069)}`)).toBe("pay reven before a decision x");
    // Ordinary text, accents, symbols and astral characters are untouched.
    const kept = `Días hábiles § 6A → “quoted” ${String.fromCodePoint(0x1f600)} 10 ≤ 15`;
    expect(printableLine(kept)).toBe(kept);
    expect(printableLine(undefined)).toBe("");
    expect(printableLine(null)).toBe("");
    expect(printableLine(42)).toBe("42");
    expect(mdText(`x${cc(0x202e)}y`)).toBe("x y");
  });

  it("uriComponent percent-encodes like encodeURIComponent and never throws on a lone surrogate", () => {
    expect(uriComponent("1.0.0")).toBe("1.0.0");
    expect(uriComponent('a b/c?d=e&f"<g>')).toBe(encodeURIComponent('a b/c?d=e&f"<g>'));
    expect(() => encodeURIComponent(cc(0xd800))).toThrow(URIError);
    expect(uriComponent(`v${cc(0xd800)}1`)).toBe("v%EF%BF%BD1");
    expect(uriComponent(String.fromCodePoint(0x1f600))).toBe(encodeURIComponent(String.fromCodePoint(0x1f600)));
    expect(uriComponent(undefined)).toBe("");
  });
});

describe("format and file-name parsing", () => {
  it("accepts the three formats and rejects everything else with a ValidationError", () => {
    expect(parseDossierFormat("md")).toBe("md");
    expect(parseDossierFormat(" BPMN ")).toBe("bpmn");
    expect(parseDossierFormat("json")).toBe("json");
    for (const bad of [null, undefined, "", "pdf", "xml", "md,json", "../md"]) expect(() => parseDossierFormat(bad)).toThrow(ValidationError);
  });

  it("builds a file name that cannot carry a path or a header", () => {
    expect(dossierFilename("1.2.0", "bpmn")).toBe("meridian-charter-v1.2.0.bpmn");
    expect(dossierFilename('../../etc/passwd"\r\nX-Evil: 1', "md")).toMatch(/^meridian-charter-v[0-9A-Za-z._-]+\.md$/);
    expect(dossierFilename('../../etc/passwd"\r\nX-Evil: 1', "md")).not.toMatch(/[\/"\r\n ]/);
    expect(dossierFilename("", "json")).toBe("meridian-charter-vunknown.json");
  });
});

describe("loadDossierInputs", () => {
  it("describes the active charter by default and an older version from its snapshot", async () => {
    const { meridian, deps } = makeInsightDeps();
    await meridian.getCharter();
    await deps.db.collection<CharterAmendment>("amendments").upsert(
      accepted("AMD-WIF.AUTO_APPROVE_LIMIT-001", {
        status: "proposed",
        resolvedBy: undefined,
        resolvedAt: undefined,
        change: { kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 500_000, to: 250_000 },
      }),
    );
    await meridian.resolveAmendment("AMD-WIF.AUTO_APPROVE_LIMIT-001", "accepted", "risk.owner");

    const active = await loadDossierInputs(meridian);
    expect(active).toMatchObject({ isActive: true, activeVersion: "1.1.0", versions: ["1.0.0", "1.1.0"] });
    expect(active.charter.version).toBe("1.1.0");
    expect(active.context.routing.effective.autoApproveLimitCents).toBe(250_000);
    expect(active.context.fineness.stamp).toBe("final");
    expect(active.context.hallmarks.find((h) => h.controlId === "CTRL-THRESHOLD-AUTO-APPROVE-LIMIT")).toMatchObject({ origin: "amendment", verifier: "risk.owner", sinceVersion: "1.1.0" });
    expect((await loadDossierInputs(meridian, " 1.1.0 ")).isActive).toBe(true);

    const older = await loadDossierInputs(meridian, "1.0.0");
    expect(older).toMatchObject({ isActive: false, activeVersion: "1.1.0" });
    expect(older.charter.version).toBe("1.0.0");
    // Routing in force under the OLDER version: its charter governs nothing, so the operator limit applies.
    expect(older.context.routing.effective.autoApproveLimitCents).toBe(500_000);
    expect(older.context.hallmarks).toHaveLength(15);
    expect(buildDossier(older.charter, older.context).canonicalSha256).toBe(canonicalCharterHash(DEFAULT_PROCESS_CHARTER));
    expect(buildDossier(active.charter, active.context).canonicalSha256).not.toBe(canonicalCharterHash(DEFAULT_PROCESS_CHARTER));
  });

  it("throws NotFoundError for an unknown version and ValidationError for an absurd one", async () => {
    const { meridian } = makeInsightDeps();
    await expect(loadDossierInputs(meridian, "9.9.9")).rejects.toBeInstanceOf(NotFoundError);
    await expect(loadDossierInputs(meridian, "x".repeat(33))).rejects.toBeInstanceOf(ValidationError);
    expect((await loadDossierInputs(meridian, "")).isActive).toBe(true);
    expect((await loadDossierInputs(meridian, null)).charter.version).toBe("1.0.0");
  });
});

describe("recordDossierPublished", () => {
  async function setup() {
    const made = makeInsightDeps();
    const inputs = await loadDossierInputs(made.meridian);
    const dossier = buildDossier(inputs.charter, inputs.context);
    return { ...made, dossier };
  }

  it("appends exactly one event holding the version, the stamp, the hashes and the byte counts, and nothing else", async () => {
    const { meridian, deps, dossier } = await setup();
    const before = await meridian.listAudit();
    await meridian.recordDossierPublished(dossier.manifest, "  governance.lead  ");
    const after = await meridian.listAudit();
    expect(after).toHaveLength(before.length + 1);
    const event = after.at(-1);
    expect(event).toMatchObject({
      action: DOSSIER_PUBLISHED_ACTION,
      category: "compliance",
      mode: "human",
      actor: { type: "human", id: "governance.lead" },
      ts: TEST_NOW.toISOString(),
      regulatoryRefs: [MDL_902.fileDocumentation],
    });
    expect(DOSSIER_PUBLISHED_ACTION).toBe("charter.dossier.published");
    expect(event?.claimId).toBeUndefined();
    expect(event?.detail).toEqual({
      charterVersion: "1.0.0",
      canonicalSha256: dossier.canonicalSha256,
      stamp: "final",
      active: true,
      files: [
        { format: "md", sha256: dossier.files[0].sha256, bytes: dossier.files[0].bytes },
        { format: "bpmn", sha256: dossier.files[1].sha256, bytes: dossier.files[1].bytes },
        { format: "json", sha256: dossier.files[2].sha256, bytes: dossier.files[2].bytes },
      ],
    });
    // Hashes, counts, a version and two enumerated words: no file content, no free text.
    const strings = JSON.stringify(event?.detail).match(/"[^"]*"/g) ?? [];
    for (const s of strings) expect(s).toMatch(/^"([0-9a-f]{64}|[a-zA-Z0-9]+|\d+\.\d+\.\d+)"$/);
    expect((await meridian.verifyLedger()).ok).toBe(true);
    expect((await deps.ledger.list()).filter((e) => e.action === DOSSIER_PUBLISHED_ACTION)).toHaveLength(1);
  });

  it("refuses a blank publisher, a malformed manifest, an unknown version and hashes that do not match the store", async () => {
    const { meridian, deps, dossier } = await setup();
    const m = dossier.manifest;
    const count = async () => (await deps.ledger.list()).length;
    const before = await count();
    await expect(recordDossierPublished(deps, m, "   ")).rejects.toBeInstanceOf(ValidationError);
    await expect(recordDossierPublished(deps, m, "x".repeat(121))).rejects.toBeInstanceOf(ValidationError);
    await expect(recordDossierPublished(deps, { ...m, canonicalSha256: "abc" }, "gov")).rejects.toBeInstanceOf(ValidationError);
    await expect(recordDossierPublished(deps, { ...m, files: m.files.slice(0, 2) }, "gov")).rejects.toBeInstanceOf(ValidationError);
    await expect(recordDossierPublished(deps, { ...m, files: [m.files[0], m.files[0], m.files[0]] }, "gov")).rejects.toBeInstanceOf(ValidationError);
    await expect(recordDossierPublished(deps, { ...m, stamp: "approved" as DossierManifest["stamp"] }, "gov")).rejects.toBeInstanceOf(ValidationError);
    await expect(recordDossierPublished(deps, { ...m, files: m.files.map((f) => ({ ...f, bytes: -1 })) }, "gov")).rejects.toBeInstanceOf(ValidationError);
    await expect(recordDossierPublished(deps, null as unknown as DossierManifest, "gov")).rejects.toBeInstanceOf(ValidationError);
    await expect(recordDossierPublished(deps, { ...m, charterVersion: "7.0.0" }, "gov")).rejects.toBeInstanceOf(NotFoundError);
    await expect(recordDossierPublished(deps, { ...m, canonicalSha256: "0".repeat(64) }, "gov")).rejects.toBeInstanceOf(ConflictError);
    expect(await count()).toBe(before);
    await meridian.recordDossierPublished(m, "gov");
    expect(await count()).toBe(before + 1);
  });

  it("records a draft as a draft, against the document as it rests", async () => {
    const { meridian, deps } = await setup();
    const charters = deps.db.collection<{ id: string; charter: ProcessCharter }>("charters");
    const active = await charters.get("active");
    if (!active) throw new Error("no active charter document");
    active.charter.nodes[0].label = "FNOL intake (edited at rest)";
    await charters.upsert(active);
    const inputs = await loadDossierInputs(meridian);
    const dossier = buildDossier(inputs.charter, inputs.context);
    expect(dossier.stamp).toBe("draft");
    await meridian.recordDossierPublished(dossier.manifest, "governance.lead");
    const event = (await meridian.listAudit()).at(-1);
    expect(event?.detail).toMatchObject({ stamp: "draft", canonicalSha256: dossier.canonicalSha256 });
    expect(dossier.canonicalSha256).not.toBe(canonicalCharterHash(DEFAULT_PROCESS_CHARTER));
  });
});

describe("the demo section", () => {
  function capture() {
    const lines: string[] = [];
    return { lines, io: createDemoIo({ write: (l) => lines.push(l), color: false }) };
  }

  it("prints the stamp, the canonical hash, each file's hash, the warned checks and the warrants, and publishes once", async () => {
    const { meridian, deps } = makeInsightDeps();
    const inputs = await loadDossierInputs(meridian);
    const dossier = buildDossier(inputs.charter, inputs.context);
    const { lines, io } = capture();
    await demoSection(meridian, io, []);
    const out = lines.join("\n");

    expect(lines.slice(0, 4)).toEqual(["", "▸ Charter Dossier", "  Charter v1.0.0 (active). Stamp: FINAL (no Fineness check fails).", `  Canonical SHA-256 ${dossier.canonicalSha256}`]);
    for (const f of dossier.files) {
      const row = lines.find((l) => l.includes(f.filename)) ?? "";
      expect(row).toContain(f.sha256);
      expect(row).toContain(f.bytes.toLocaleString("en-US"));
    }
    expect(out).toContain("Fineness Check: 15 checks run; none fails, 3 warn. Passing means well-formed, not correct; there is no score.");
    expect(lines.filter((l) => l.trimStart().startsWith("WARN  "))).toHaveLength(3);
    expect(out).toContain("WARN  controls.declared_only: 6 controls of 15 are declared-only");
    expect(out).toContain("· CTRL-PAYOUT-MATH");
    expect(out).toContain("WARN  controls.undeclared_gate_rules: The review gate enforces 4 rules that no control on this charter declares.");
    expect(out).not.toContain("FAIL");
    expect(out).toContain("Hallmarks: 15 controls, 9 replayed by the conformance check and 6 declared-only; 15 unattested (no named verifier), 0 from amendments.");
    expect(out).toContain("Every control is from the seeded baseline, so none has a named verifier yet.");
    expect(lines.find((l) => l.trimStart().startsWith("human_review "))).toMatch(/a person\s+Human\s+letter\.opening\.info_request \(letter\)/);
    expect(lines.find((l) => l.trimStart().startsWith("payment "))).toMatch(/payment-agent\s+Rule-automated/);
    // The caveats travel with the output.
    expect(out).toContain("Generated; not legally reviewed. Descriptive, not executable.");
    expect(out).toContain("structurally checked by tests, not validated against the BPMN schema");
    expect(out).not.toContain("%");

    const events = (await deps.ledger.list()).filter((e) => e.action === DOSSIER_PUBLISHED_ACTION);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor: { type: "human", id: "governance.lead" }, ts: TEST_NOW.toISOString(), detail: { charterVersion: "1.0.0", stamp: "final", canonicalSha256: dossier.canonicalSha256 } });
    expect(out).toContain(`Published: ledger event #${events[0].seq} charter.dossier.published by governance.lead, holding the three file hashes and byte counts and no file content.`);
    expect(out).toContain("Nothing was written to disk. Pass --export=<dir> to write the three files");
    expect((await meridian.verifyLedger()).ok).toBe(true);
  });

  it("writes the three files only with --export=<dir>, byte for byte what the dossier holds", async () => {
    const { meridian } = makeInsightDeps();
    const dir = join(mkdtempSync(join(tmpdir(), "meridian-dossier-")), "out");
    const { lines, io } = capture();
    await demoSection(meridian, io, ["--seed=7", `--export=${dir}`]);
    // The publication the section just recorded is part of the store the files are compared against.
    const inputs = await loadDossierInputs(meridian);
    const dossier = buildDossier(inputs.charter, inputs.context);
    expect(readdirSync(dir).sort()).toEqual(dossier.files.map((f) => f.filename).sort());
    for (const f of dossier.files) expect(readFileSync(join(dir, f.filename), "utf8")).toBe(f.content);
    expect(lines.at(-1)).toContain(`Wrote ${join(dir, "meridian-charter-v1.0.0.md")}, `);

    // An empty flag value is no flag: the section says nothing was written and creates no directory.
    const parent = mkdtempSync(join(tmpdir(), "meridian-dossier-"));
    const again = capture();
    await demoSection(meridian, again.io, ["--export=", "--export"]);
    expect(again.lines.at(-1)).toContain("Nothing was written to disk.");
    expect(readdirSync(parent)).toEqual([]);
    expect(existsSync(join(parent, "out"))).toBe(false);
  });

  it("shows an amendment-origin control with its resolver, and does not publish a draft", async () => {
    const { meridian, deps } = makeInsightDeps();
    await meridian.getCharter();
    await deps.db.collection<CharterAmendment>("amendments").upsert(
      accepted("AMD-WIF.AUTO_APPROVE_LIMIT-001", { status: "proposed", resolvedBy: undefined, resolvedAt: undefined, change: { kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 500_000, to: 250_000 } }),
    );
    await meridian.resolveAmendment("AMD-WIF.AUTO_APPROVE_LIMIT-001", "accepted", "risk.owner");
    const first = capture();
    await demoSection(meridian, first.io, []);
    expect(first.lines.join("\n")).toContain("16 controls, 9 replayed by the conformance check and 7 declared-only; 15 unattested (no named verifier), 1 from amendments.");
    expect(first.lines.find((l) => l.trimStart().startsWith("CTRL-THRESHOLD-AUTO-APPROVE-LIMIT"))).toMatch(/grade\s+AMD-WIF\.AUTO_APPROVE_LIMIT-001\s+v1\.1\.0\s+risk\.owner\s+0\s+declared-only/);
    expect((await deps.ledger.list()).filter((e) => e.action === DOSSIER_PUBLISHED_ACTION)).toHaveLength(1);

    const charters = deps.db.collection<{ id: string; charter: ProcessCharter }>("charters");
    const active = await charters.get("active");
    if (!active) throw new Error("no active charter document");
    active.charter.nodes[0].label = "FNOL intake (edited at rest)";
    await charters.upsert(active);
    const second = capture();
    await demoSection(meridian, second.io, []);
    const out = second.lines.join("\n");
    expect(out).toContain("Charter v1.1.0 (active). Stamp: DRAFT (1 Fineness check fails).");
    expect(out).toContain("FAIL  integrity.active_matches_snapshot: The active charter differs from the stored snapshot of v1.1.0");
    expect(out).toContain("Not published: the dossier is a draft.");
    expect((await deps.ledger.list()).filter((e) => e.action === DOSSIER_PUBLISHED_ACTION)).toHaveLength(1);
  });
});
