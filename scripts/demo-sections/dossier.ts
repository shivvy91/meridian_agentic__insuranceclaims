/**
 * Demo section — Charter Dossier, Fineness Check, Hallmarks and Step Warrants (WP6).
 *
 * 1. Generates the three Dossier files for the active charter (Markdown procedure, BPMN 2.0 XML, canonical JSON)
 *    and prints the stamp, the canonical hash and each file's size and SHA-256.
 * 2. Prints the Fineness Check: every check that fails or warns, with what it points at. There is no score.
 * 3. Prints the Hallmarks (provenance per control) in summary, each amendment-origin control in full, and the Step
 *    Warrants.
 * 4. Records the publication on the audit ledger when the dossier is stamped final (hashes and byte counts only).
 *    A draft is not published here; the API allows it and records it as a draft.
 *
 * Flags: `--export=<dir>` also writes the three files there. Without it nothing is written to disk.
 *
 * Deterministic and offline: no model call. The same charter and store give the same bytes and hashes.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FinenessCheck, Hallmark } from "@/core/types";
import { ENFORCEMENT_LABEL, enforcementNote } from "@/insights/control-coverage";
import { DOSSIER_FORMAT_LABEL, buildDossier, loadDossierInputs } from "@/insights/dossier";
import { DOSSIER_PUBLISHED_ACTION, dossierPublications } from "@/insights/dossier/publish";
import { UNKNOWN_VERSION, verifierLabel } from "@/insights/hallmarks";
import { WARRANT_LABEL, stepWarrants } from "@/insights/warrants";
import { flagValue, type DemoSection } from "./io";

/** Who records the publication (the same handle that resolves amendments in the demo). */
const PUBLISHER = "governance.lead";
const MAX_SUBJECTS = 6;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const bytes = new Intl.NumberFormat("en-US");

function printCheck(io: Parameters<DemoSection>[1], check: FinenessCheck): void {
  io.line(`   ${check.status === "fail" ? "FAIL" : "WARN"}  ${check.id}: ${check.detail}`);
  for (const subject of check.subjects.slice(0, MAX_SUBJECTS)) io.line(io.dim(`         · ${subject}`));
  if (check.subjects.length > MAX_SUBJECTS) io.line(io.dim(`         · … and ${check.subjects.length - MAX_SUBJECTS} more`));
}

const origin = (h: Hallmark): string => (h.origin === "baseline" ? "baseline" : (h.amendmentId ?? "changed after the baseline"));
const since = (h: Hallmark): string => (h.sinceVersion === UNKNOWN_VERSION ? "unknown" : `v${h.sinceVersion}`);

export const demoSection: DemoSection = async (meridian, io, args) => {
  const inputs = await loadDossierInputs(meridian);
  const { charter, context } = inputs;
  const dossier = buildDossier(charter, context);
  const { fineness, hallmarks } = context;

  io.section("Charter Dossier");
  io.line(
    `Charter v${dossier.charterVersion} (active). Stamp: ${dossier.stamp === "final" ? "FINAL" : "DRAFT"} ` +
      `(${dossier.stamp === "final" ? "no Fineness check fails" : `${plural(fineness.failed, "Fineness check")} ${fineness.failed === 1 ? "fails" : "fail"}`}).`,
  );
  io.line(`Canonical SHA-256 ${dossier.canonicalSha256}`);
  io.table(
    ["File", "Name", "Bytes", "SHA-256"],
    dossier.files.map((f) => [DOSSIER_FORMAT_LABEL[f.format], f.filename, bytes.format(f.bytes), f.sha256]),
    new Set([2]),
  );
  io.line(io.dim("Generated from the Process Charter by code, with no model call. Generated; not legally reviewed. Descriptive, not executable."));
  io.line(io.dim("The BPMN is structurally checked by tests, not validated against the BPMN schema: open it in a modeler before calling it interoperable."));

  // 2. Fineness Check: the checks that fail or warn, never a score.
  const failing = fineness.checks.filter((c) => c.status === "fail");
  const warning = fineness.checks.filter((c) => c.status === "warn");
  io.line(
    `Fineness Check: ${plural(fineness.checks.length, "check")} run; ${failing.length === 0 ? "none fails" : `${failing.length} ${failing.length === 1 ? "fails" : "fail"}`}, ` +
      `${warning.length === 0 ? "none warns" : `${warning.length} ${warning.length === 1 ? "warns" : "warn"}`}. Passing means well-formed, not correct; there is no score.`,
  );
  for (const check of [...failing, ...warning]) printCheck(io, check);

  // 3. Hallmarks and Step Warrants.
  const replayed = hallmarks.filter((h) => h.enforcement === "replayed").length;
  const unattested = hallmarks.filter((h) => h.verifier === null).length;
  const amended = hallmarks.filter((h) => h.origin === "amendment");
  io.line(
    `Hallmarks: ${plural(hallmarks.length, "control")}, ${replayed} replayed by the conformance check and ${hallmarks.length - replayed} declared-only; ` +
      `${unattested} unattested (no named verifier), ${amended.length} from amendments.`,
  );
  if (amended.length === 0) {
    io.line(io.dim("   Every control is from the seeded baseline, so none has a named verifier yet."));
  } else {
    io.table(
      ["Control", "Step", "Origin", "Since", "Verifier", "Evidence claims", "Enforcement"],
      amended.map((h) => [h.controlId, h.node, origin(h), since(h), verifierLabel(h), String(h.evidenceClaims), `${ENFORCEMENT_LABEL[h.enforcement]}${enforcementNote(h.controlId) ? " (threshold applied by routing)" : ""}`]),
      new Set([5]),
    );
  }
  io.line("Step Warrants (derived from today's wiring; not stored on the charter):");
  io.table(
    ["Step", "Performed by", "Warrant", "Model tasks"],
    stepWarrants(charter).map((w) => [w.step, w.agent === "human" ? "a person" : w.agent, WARRANT_LABEL[w.warrant], [...w.tasks, ...w.sideTasks.map((t) => `${t} (letter)`)].join(", ") || "none"]),
  );

  // 4. Publication: one ledger event with the hashes, only for a final dossier.
  if (dossier.stamp === "final") {
    await meridian.recordDossierPublished(dossier.manifest, PUBLISHER);
    const record = dossierPublications(await meridian.listAudit(), dossier.charterVersion)[0];
    io.line(
      record
        ? `Published: ledger event #${record.seq} ${DOSSIER_PUBLISHED_ACTION} by ${record.publishedBy}, holding the three file hashes and byte counts and no file content.`
        : `Published as ${PUBLISHER}; the ${DOSSIER_PUBLISHED_ACTION} event could not be read back from the ledger.`,
    );
  } else {
    io.line("Not published: the dossier is a draft. Fix the failing checks first, or publish it as a draft through the API.");
  }

  const dir = flagValue(args, "export");
  if (dir) {
    mkdirSync(dir, { recursive: true });
    for (const file of dossier.files) writeFileSync(join(dir, file.filename), file.content, "utf8");
    io.line(`Wrote ${dossier.files.map((f) => join(dir, f.filename)).join(", ")}.`);
  } else {
    io.line(io.dim("Nothing was written to disk. Pass --export=<dir> to write the three files; the dashboard serves them at /api/charter/export."));
  }
};
