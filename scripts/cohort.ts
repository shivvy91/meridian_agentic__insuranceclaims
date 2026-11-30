/**
 * npm run cohort [-- --seed=7 --waves=2 --sample=N --no-sections --export=<dir>]
 *
 * Resets the data dir and seeds the Proving Cohort: about 70 synthetic FNOLs (development-split evaluation cases
 * and the demo scenarios, two waves) played through the real pipeline on a simulated clock with scripted reviewer
 * decisions, a daily SLA sweep, and one threshold amendment accepted between the waves. Then prints the cohort
 * summary and every process-insight section that is present.
 *
 * Offline by construction: the seeder forces the simulated LLM and mock integrations, and refuses to run while any
 * integration is live. A full cohort takes about a minute, because every ledger append rewrites the audit file.
 * Use an isolated store when experimenting: MERIDIAN_DATA_DIR=$(mktemp -d) npm run cohort
 *
 * Exit code 1 on a refused or failed seeding, any seeding error, a failing insight section, or a ledger that does
 * not verify.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "@/core/config";
import { createMeridian } from "@/core/runtime";
import type { CohortOptions } from "@/core/types";
import { cohortErrorCount } from "@/insights/cohort";
import { demoSection as cohortSection } from "./demo-sections/cohort";
import { createDemoIo, flagValue, type DemoSection } from "./demo-sections/io";

/** The other packages' sections, in the order the demo runs them. A section that has not landed is skipped. */
const INSIGHT_SECTIONS = ["paths", "dwell", "proving", "redline", "dossier", "sourcebook"] as const;

/** A numeric flag, or undefined when absent. A non-number is passed through as NaN: seedCohort rejects it and names the option. */
function numberFlag(args: readonly string[], name: string): number | undefined {
  const raw = flagValue(args, name);
  return raw === undefined ? undefined : Number(raw);
}

async function loadSection(name: string): Promise<DemoSection | undefined> {
  const url = new URL(`./demo-sections/${name}.ts`, import.meta.url);
  if (!existsSync(fileURLToPath(url))) return undefined;
  const mod = (await import(url.href)) as { demoSection?: unknown };
  if (typeof mod.demoSection !== "function") throw new Error(`scripts/demo-sections/${name}.ts does not export demoSection`);
  return mod.demoSection as DemoSection;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const io = createDemoIo();
  const config = loadConfig();
  const opts: CohortOptions = {};
  const seed = numberFlag(args, "seed");
  const waves = numberFlag(args, "waves");
  const sample = numberFlag(args, "sample");
  if (seed !== undefined) opts.seed = seed;
  if (waves !== undefined) opts.waves = waves as 1 | 2;
  if (sample !== undefined) opts.sample = sample;

  // Wall clock until the cohort exists; afterwards never earlier than the end of its simulated clock, so anything a
  // section writes (a proving run, a filed finding) is dated after the history it follows.
  let notBefore = 0;
  const meridian = createMeridian({ dataDir: config.dataDir, now: () => new Date(Math.max(Date.now(), notBefore)) });

  io.section("Seeding the Proving Cohort");
  io.line(`Data dir   ${config.dataDir} ${io.dim("(reset first)")}`);
  io.line(io.dim("Simulated LLM and mock integrations are forced; this takes about a minute for a full cohort."));

  const result = await meridian.seedCohort(opts);
  notBefore = Date.parse(result.status.endsAt ?? "") || 0;
  const errorCount = cohortErrorCount(result.status);
  io.line(
    `${result.claims} claims · ${result.reviews} scripted reviews · ${result.sweeps} daily sweeps · ${result.payoutReversals} payout reversal(s) · ${(result.elapsedMs / 1000).toFixed(1)} s`,
  );

  await cohortSection(meridian, io, args);

  let sectionFailures = 0;
  if (!args.includes("--no-sections")) {
    for (const name of INSIGHT_SECTIONS) {
      try {
        const section = await loadSection(name);
        if (!section) {
          io.section(`Insight section "${name}"`);
          io.line(io.dim("not present in this build (scripts/demo-sections/" + name + ".ts)"));
          continue;
        }
        await section(meridian, io, args);
      } catch (err) {
        sectionFailures += 1;
        io.section(`Insight section "${name}" failed`);
        io.line(`✗ ${err instanceof Error ? err.message : String(err)}`);
        if (process.env.DEBUG && err instanceof Error && err.stack) io.line(io.dim(err.stack));
      }
    }
  }

  io.section("Audit ledger");
  const ledger = await meridian.verifyLedger();
  io.line(ledger.ok ? `✓ hash chain intact · ${ledger.count} events · head ${ledger.headHash.slice(0, 12)}…` : `✗ chain broken at seq ${ledger.brokenAtSeq}: ${ledger.reason}`);
  if (errorCount > 0) io.line(`✗ ${errorCount} seeding error(s), listed above`);
  if (sectionFailures > 0) io.line(`✗ ${sectionFailures} insight section(s) failed`);
  io.line(io.dim("Explore it: npm run dev → http://localhost:3000/insights"));
  io.line("");

  return ledger.ok && result.ledgerOk && errorCount === 0 && sectionFailures === 0 ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(`✗ cohort failed: ${err instanceof Error ? err.message : String(err)}`);
    if (process.env.DEBUG && err instanceof Error) console.error(err.stack);
    process.exitCode = 1;
  },
);
