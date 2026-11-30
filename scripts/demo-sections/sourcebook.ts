/**
 * Demo section — Sourcebook (WP7).
 *
 * 1. Loads the two shipped synthetic sample documents (idempotent by content hash).
 * 2. Drafts findings from each: one audited `charter.draft_from_source` task per document, verified in code.
 * 3. Prints the counts by status, by kind and by rejection reason, and the control findings of each run.
 * 4. Files ONE new control finding as a proposed amendment and leaves it proposed. Nothing is accepted here: a
 *    person decides on the Process Charter page (or in the proving part of the demo), and only that changes the
 *    charter.
 *
 * Safe to run twice on one store: the samples are not added again, and a passage that is already waiting for a
 * decision is reported instead of being filed a second time.
 */
import { ConflictError, ValidationError } from "@/core/errors";
import type { DraftRejection, DraftingRun, SourceFinding } from "@/core/types";
import type { DemoSection } from "./io";

/** Who adds the documents, drafts and files. A different person decides the amendment. */
const ANALYST = "process.analyst";

const REJECTION_LABELS: Record<DraftRejection, string> = {
  quote_not_found: "quote not found in source",
  ungrounded_number: "number not in quote",
  unsafe_text: "unsafe text",
  duplicate_in_run: "duplicate",
  over_limit: "over limit",
  invalid_step: "invalid step",
};
const REJECTION_ORDER = Object.keys(REJECTION_LABELS) as DraftRejection[];

const modeLabel = (run: DraftingRun) => (run.mode === "llm" ? "llm" : "simulated (rule-based extractor)");
const count = (run: DraftingRun, test: (f: SourceFinding) => boolean) => String(run.findings.filter(test).length);
const rejectedCount = (run: DraftingRun, reason: DraftRejection) => run.rejected.find((r) => r.reason === reason)?.count ?? 0;
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

function statusLabel(f: SourceFinding): string {
  if (f.status === "already_covered") return `already covered by ${f.coveredBy ?? "an existing control"}`;
  if (f.status === "filed") return `filed as ${f.amendmentId ?? "an amendment"}`;
  return "new";
}

export const demoSection: DemoSection = async (meridian, io) => {
  const versionBefore = (await meridian.getCharter()).version;
  io.section("Sourcebook");
  io.line("Pasted documents are evidence. One audited task drafts findings from a document; code verifies each one; a person files and another decides.");

  // 1. The sample documents.
  const sources = await meridian.loadSampleSources(ANALYST);
  io.table(
    ["Source", "Title", "Kind", "Chars", "sha256", "Synthetic"],
    sources.map((s) => [s.id, s.title, s.kind, String(s.chars), s.sha256.slice(0, 12), s.synthetic ? "yes" : "no"]),
    new Set([3]),
  );

  // 2. One drafting run per document.
  const runs: DraftingRun[] = [];
  for (const source of sources) runs.push(await meridian.draftFromSource(source.id, ANALYST));

  // 3. Counts.
  io.line("Findings kept, by status and kind:");
  io.table(
    ["Run", "Source", "Mode", "New", "Already covered", "Filed", "Controls", "Exception paths", "Open questions"],
    runs.map((run) => [
      run.id,
      run.sourceId,
      modeLabel(run),
      count(run, (f) => f.status === "new"),
      count(run, (f) => f.status === "already_covered"),
      count(run, (f) => f.status === "filed"),
      count(run, (f) => f.kind === "control"),
      count(run, (f) => f.kind === "exception_path"),
      count(run, (f) => f.kind === "open_question"),
    ]),
    new Set([3, 4, 5, 6, 7, 8]),
  );
  io.line("Drafted entries rejected by the checks:");
  io.table(
    ["Run", ...REJECTION_ORDER.map((r) => REJECTION_LABELS[r])],
    runs.map((run) => [run.id, ...REJECTION_ORDER.map((r) => String(rejectedCount(run, r)))]),
    new Set(REJECTION_ORDER.map((_, i) => i + 1)),
  );

  for (const run of runs) {
    const controls = run.findings.filter((f) => f.kind === "control");
    io.line(`${run.id} (${run.sourceId}, charter v${run.charterVersion}${run.injectionSuspected ? ", injection suspected" : ""}): control findings`);
    if (controls.length === 0) io.line(io.dim("   none"));
    else {
      io.table(
        ["Finding", "Step", "Kind", "Status", "Statement (as drafted)"],
        controls.map((f) => [f.id, f.step ?? "none", f.controlKind ?? "", statusLabel(f), clip(f.statement, 72)]),
      );
    }
    for (const note of run.notes) io.line(io.dim(`   · ${note}`));
  }

  // 4. File one new control finding. A deadline without a registry reference is not the one to show first.
  const candidates = runs.flatMap((run) => run.findings.filter((f) => f.kind === "control" && f.status === "new").map((finding) => ({ run, finding })));
  const pick = candidates.find((c) => c.finding.controlKind !== "sla") ?? candidates[0];
  if (!pick) {
    io.line("No new control finding to file: every drafted control is already covered or already filed.");
  } else {
    try {
      const amendment = await meridian.fileFinding(pick.run.id, pick.finding.id, ANALYST);
      const control = (amendment.change as { control?: { id?: string; kind?: string } }).control;
      io.line(`Filed ${pick.finding.id} of ${pick.run.id} as ${amendment.id}: ${amendment.title} (${control?.id ?? "control"}, ${control?.kind ?? "declared"}).`);
      io.line(`   Quoted from ${amendment.provenance?.sourceId ?? pick.run.sourceId}, characters ${pick.finding.start}–${pick.finding.end}: "${clip(pick.finding.quote.replace(/\s+/g, " "), 96)}"`);
      io.line(`   Status: ${amendment.status}. It stays proposed here; nothing in this section accepts it.`);
    } catch (err) {
      if (!(err instanceof ConflictError) && !(err instanceof ValidationError)) throw err;
      io.line(`Not filed: ${err.message}.`);
    }
  }

  const versionAfter = (await meridian.getCharter()).version;
  io.line(
    versionAfter === versionBefore
      ? `The active charter is v${versionAfter}, as it was before this section: drafting and filing change nothing in it.`
      : `The active charter went from v${versionBefore} to v${versionAfter} while this section ran. That was not this section: it accepts nothing.`,
  );
  io.line(io.dim("   · A finding is a draft. Nothing changes until a person files it AND a person accepts the amendment."));
  io.line(io.dim("   · A control accepted from the Sourcebook is declared only: no evaluator checks it until someone writes one."));
  io.line(io.dim("   · A verified quotation proves the sentence is in the document, not that the document is right."));
  io.line(io.dim("   · Text is pasted. There is no interview agent, no screen recording and no file upload."));
};
