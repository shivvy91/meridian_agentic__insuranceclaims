/**
 * Demo section — Trace Register and Worked Paths (WP2).
 *
 * Builds the event log from the audit ledger, prints its counts, then the variants and the directly-follows
 * comparison with the charter. Every share is printed as "k of n"; a percentage appears only from 30 cases
 * (formatShare). With `--export=<dir>` the register is also written there as XES and JSON.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatMinutes } from "@/components/charter/governance-view";
import { buildEventLog, summarizeEventLog } from "@/insights/event-log";
import { formatShare, MIN_RATE_N } from "@/insights/format";
import { computePaths, describeVariant, mostCommonPath, TOKEN_SEPARATOR } from "@/insights/paths";
import { toXes } from "@/insights/xes";
import { flagValue, type DemoSection } from "./io";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Leading tokens shared by every variant (the part of the run no claim can differ in). */
function sharedStart(paths: readonly (readonly string[])[]): string[] {
  if (paths.length === 0) return [];
  const first = paths[0];
  let n = 0;
  while (n < first.length && paths.every((p) => p[n] === first[n])) n += 1;
  return first.slice(0, n);
}

export const demoSection: DemoSection = async (meridian, io, args) => {
  const [claims, events, charter] = await Promise.all([meridian.listClaims(), meridian.listAudit(), meridian.getCharter()]);
  const log = buildEventLog(claims, events, charter);
  const summary = summarizeEventLog(log);
  const report = computePaths(log, charter);

  io.section("Trace Register and Worked Paths");
  io.line(
    `Trace Register: ${plural(summary.cases, "case")}, ${plural(summary.events, "event")} from the audit ledger ` +
      `(${summary.ledgerBackedCases} ledger-backed, ${summary.degradedCases} degraded); synthetic ${formatShare(summary.synthetic)}.`,
  );
  if (summary.degradedCases > 0) io.line(`Degraded (no step rows in the ledger; rebuilt from run.trace where it has entries): ${log.degradedCaseIds.join(", ")}`);

  if (report.caseCount === 0) {
    io.line("No claims in the store yet: load the demo claims or the Proving Cohort to see paths.");
    return;
  }

  const top = mostCommonPath(report);
  const tie = top && top.tiedWith > 0 ? ` (tied with ${plural(top.tiedWith, "other path")})` : "";
  io.line(
    `Worked Paths: ${plural(report.variants.length, "variant")} over ${plural(report.caseCount, "claim")} (${report.closedCaseCount} closed), charter v${charter.version}.` +
      (top ? ` Most common path among closed runs: ${formatShare(top.share)}${tie}.` : " Nothing has closed yet, so there is no most common path."),
  );

  const outcomes = (o: { approved: number; denied: number; open: number }) =>
    [o.approved > 0 ? `${o.approved} approved` : "", o.denied > 0 ? `${o.denied} denied` : "", o.open > 0 ? `${o.open} open` : ""].filter(Boolean).join(" · ");
  io.table(
    ["#", "Claims", "Median cycle", "Outcomes", "Rework", "Charter", "Reading"],
    report.variants.map((v, i) => [
      String(i + 1),
      formatShare({ hits: v.cases, n: report.caseCount }),
      formatMinutes(v.medianCycleMs === null ? null : v.medianCycleMs / 60_000),
      outcomes(v.outcomes),
      v.reworkCases > 0 ? `${v.reworkCases} with rework` : "none",
      v.declared ? "declared" : "undeclared order",
      describeVariant(v.tokens),
    ]),
    new Set([0, 1, 2]),
  );

  const shared = sharedStart(report.variants.map((v) => v.tokens));
  if (shared.length > 0) io.line(io.dim(`Every path starts ${shared.join(TOKEN_SEPARATOR)}; after that:`));
  report.variants.forEach((v, i) => io.line(io.dim(`#${i + 1}  ${v.tokens.slice(shared.length).join(TOKEN_SEPARATOR) || "(nothing further)"}`)));

  const undeclared = report.edges.filter((e) => !e.declared);
  const taken = charter.edges.length - report.untraversed.length;
  io.line(`Directly-follows: ${taken} of ${charter.edges.length} declared flows taken; ${plural(undeclared.length, "observed pair")} the charter does not declare.`);
  for (const e of undeclared) io.line(`  undeclared: ${e.from} → ${e.to} (${plural(e.count, "traversal")})`);
  for (const e of report.untraversed) io.line(`  declared, not taken: ${e.from} → ${e.to}`);

  io.line(io.dim("A code-orchestrated run can differ only by retries, skips, reopenings and gate loops, so the graph mostly mirrors the charter: this is a conformance result, not a discovery."));
  io.line(io.dim(`Cycle time is first to last event on the injected clock (runs inside one clock tick show as < 1 s). Shares are counts; a percentage is added only from ${MIN_RATE_N} cases.`));

  const dir = flagValue(args, "export");
  if (dir) {
    mkdirSync(dir, { recursive: true });
    const xes = join(dir, "trace-register.xes");
    const json = join(dir, "trace-register.json");
    writeFileSync(xes, toXes(log), "utf8");
    writeFileSync(json, `${JSON.stringify(log, null, 2)}\n`, "utf8");
    io.line(`Wrote ${xes} and ${json} (XES is structurally checked, not schema-validated: open it in a mining tool before relying on it).`);
  }
};
