/**
 * Demo section — Charter Redline and Version Cohorts (WP5).
 *
 * Prints the published charter versions, the redline between two of them (by default the last two, so after the
 * acceptance in the Proving Run section it shows the change that was just accepted, with the amendment and the
 * person behind it), and the claims graded under each version side by side.
 *
 * Flags: `--redline-from=<version>` and `--redline-to=<version>` choose the pair.
 *
 * Every share is printed as "k of n". While either cohort has fewer than 30 graded claims the verdict is
 * "insufficient data" and no percentage is printed at all; on the five demo claims that is the expected output.
 * When one side of the chosen pair has no graded claims yet (the usual state right after an acceptance), the latest
 * two versions that both have graded claims are shown as well.
 */
import type { ProcessCharter, VersionComparison } from "@/core/types";
import { buildEventLog } from "@/insights/event-log";
import { deltaLabel, deltaSubject, diffCharters } from "@/insights/redline";
import { cohortRows, cohortSizes, compareVersionCohorts, latestPopulatedPair, predictionSentence } from "@/insights/version-cohorts";
import { selectVersionPair } from "@/insights/versions";
import { flagValue, type DemoSection } from "./io";

/** Longest before/after text printed in a table cell; the page shows the full text with a word-level difference. */
const MAX_CELL = 72;
const clip = (s: string | undefined) => (s === undefined ? "—" : s.length > MAX_CELL ? `${s.slice(0, MAX_CELL - 1)}…` : s);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const day = (iso: string) => (Number.isNaN(Date.parse(iso)) ? "not recorded" : new Date(iso).toISOString().slice(0, 10));

export const demoSection: DemoSection = async (meridian, io, args) => {
  io.section("Charter Redline and Version Cohorts");

  const active = await meridian.getCharter();
  const versions = await meridian.listCharterVersions();
  if (versions.length === 0) {
    io.line(`No published charter version can be read (the active charter is v${active.version}), so there is nothing to compare.`);
    return;
  }
  io.table(
    ["Version", "Published", "", "Changelog entry", "Amendment"],
    versions.map((v) => [`v${v.version}`, day(v.publishedAt), v.active ? "active" : "", clip(v.change), v.proposalId ?? "—"]),
  );

  const pair = selectVersionPair(versions, flagValue(args, "redline-from"), flagValue(args, "redline-to"));
  for (const unknown of pair.unknown) io.line(`Version ${unknown} is not a published charter version; using the default pair.`);
  if (pair.swapped) io.line("The newer version was given first; the pair is shown oldest to newest.");
  if (pair.from === undefined || pair.to === undefined || pair.from === pair.to) {
    io.line(`Only one charter version to show (v${pair.to ?? active.version}). Accepting an amendment publishes the next one; there is no redline until then.`);
    return;
  }

  const snapshot = async (version: string): Promise<ProcessCharter | undefined> => {
    const charter = await meridian.getCharterVersion(version);
    return charter && charter.version === version ? charter : undefined;
  };
  const [older, newer] = await Promise.all([snapshot(pair.from), snapshot(pair.to)]);
  if (!older || !newer) {
    io.line(`The snapshot of v${!older ? pair.from : pair.to} cannot be read, so the redline is not computed.`);
    return;
  }

  // 1. The redline.
  const amendments = await meridian.listAmendments();
  const redline = diffCharters(older, newer, amendments);
  io.line(`1. Redline v${redline.from} → v${redline.to}: ${plural(redline.deltas.length, "attributed change")}, ${redline.unattributed.length} unattributed.`);
  if (redline.deltas.length > 0) {
    io.table(
      ["Change", "Step", "Control or threshold", "Before", "After", "Amendment", "Accepted by"],
      redline.deltas.map((d) => [
        deltaLabel(d),
        d.node ?? "charter",
        deltaSubject(d) ?? "—",
        d.kind === "threshold_changed" ? (d.before ?? "not governed") : clip(d.before),
        clip(d.after),
        d.attributedTo?.proposalId ?? "—",
        d.attributedTo?.resolvedBy ?? "not recorded",
      ]),
    );
  }
  if (redline.unattributed.length === 0) {
    io.line("   Unattributed: none. Every difference is reproduced by replaying the accepted amendments the changelog names.");
  } else {
    io.line(`   Unattributed: ${plural(redline.unattributed.length, "change")} that no accepted amendment explains (a stored charter document was changed outside the amendment route):`);
    io.table(
      ["Change", "Step", "Control or threshold", "Before", "After"],
      redline.unattributed.map((d) => [deltaLabel(d), d.node ?? "charter", deltaSubject(d) ?? "—", clip(d.before), clip(d.after)]),
    );
  }

  // 2. The cohorts graded under each version.
  const [claims, calibrations, events, runs] = await Promise.all([meridian.listClaims(), meridian.listCalibrations(), meridian.listAudit(), meridian.listProvingRuns()]);
  const log = buildEventLog(claims, events, active);
  const printed = new Set<string>();
  const printCohorts = (heading: string, comparison: VersionComparison): void => {
    const compared = comparison.verdict === "compared";
    io.line(
      `${heading}: ${compared ? "compared" : "insufficient data"} ` +
        `(v${comparison.from.version}: ${plural(comparison.from.gradedClaims, "graded claim")}; v${comparison.to.version}: ${comparison.to.gradedClaims}; a comparison needs ${comparison.minCohort} in each).`,
    );
    io.table(
      ["Measure", `v${comparison.from.version}`, `v${comparison.to.version}`, ...(compared ? ["Difference"] : [])],
      cohortRows(comparison).map((r) => [r.label, r.from, r.to, ...(compared ? [r.change ?? "—"] : [])]),
    );
    if (compared && comparison.variantDistance !== null) {
      io.line(`   Path-mix distance ${comparison.variantDistance.toFixed(2)} (total variation distance: 0 = the same mix of paths, 1 = no path in common).`);
    }
    const prediction = predictionSentence(comparison);
    io.line(prediction ? `   ${prediction}` : `   No proving-run prediction is shown for v${comparison.to.version}; the reason is in the notes below.`);
    // A caveat is printed once per section, however many pairs are shown.
    for (const caveat of comparison.caveats.filter((c) => !printed.has(c))) {
      printed.add(caveat);
      io.line(io.dim(`   · ${caveat}`));
    }
  };
  const comparison = compareVersionCohorts(claims, calibrations, log, pair.from, pair.to, runs, { charter: newer, amendments });
  printCohorts("2. Version cohorts", comparison);

  // 3. When one side of that pair has no graded claims yet, also show the latest two versions that both have some.
  const populated = latestPopulatedPair(
    versions.map((v) => v.version),
    cohortSizes(claims),
  );
  if (populated && (comparison.from.gradedClaims === 0 || comparison.to.gradedClaims === 0) && !(populated.from === pair.from && populated.to === pair.to)) {
    const charter = await snapshot(populated.to);
    if (charter) {
      printCohorts("3. The latest two versions that both have graded claims", compareVersionCohorts(claims, calibrations, log, populated.from, populated.to, runs, { charter, amendments }));
    }
  }
};
