/**
 * npm run vercel-build  (= tsx scripts/build-showcase.ts && next build)
 *
 * Builds the public showcase snapshot (ADR 0016) that a fresh, ephemeral Vercel instance copies into its empty
 * store on first use (src/core/showcase.ts). Into a throwaway data dir, through the public MeridianService facade,
 * with the simulated LLM and mock integrations forced whatever the build environment says:
 *
 *   1. seeds the Proving Cohort (same as `npm run cohort -- --no-sections`; default seed),
 *   2. loads the two Sourcebook samples and drafts both,
 *   3. files one control finding that is not a deadline as a proposed amendment,
 *   4. records a proving run on an open amendment (a proposed threshold change when the store has one, which is
 *      measurable; otherwise the amendment filed in step 3),
 *
 * then verifies the ledger and writes every collection file plus `showcase.json` (sizes, sha256, ledger head) into
 * `showcase/` at the repo root. `showcase/` is a build artifact (gitignored). Reproducible for a seed apart from ids
 * of events, hashes and dates, which follow the build day.
 *
 * Flags: --out=<dir> (default showcase), --seed=<n>, --sample=<n> (fewer builders; tests only).
 * Exit code 1 when seeding reports an error, a step is refused, or the ledger does not verify.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { COLLECTION_NAMES } from "@/core/db";
import { createMeridian } from "@/core/runtime";
import { SHOWCASE_FORMAT, SHOWCASE_MANIFEST, type ShowcaseManifest } from "@/core/showcase";
import type { CohortOptions } from "@/core/types";
import { cohortErrorCount } from "@/insights/cohort";
import { DEFAULT_COHORT_SEED } from "@/insights/cohort/plan";
import { flagValue } from "./demo-sections/io";

/** Who adds, drafts, files and replays in the snapshot (nobody accepts anything here). */
const ANALYST = "process.analyst";

/** Forced on the snapshot runtime: the build environment may carry an API key or live-integration flags. */
const OFFLINE_CONFIG = {
  llm: { mode: "simulated" },
  stripe: { live: false },
  salesforce: { live: false },
  email: { live: false },
  vercel: { live: false },
} as const;

export interface BuildShowcaseOptions {
  outDir: string;
  seed?: number;
  /** Fewer cohort builders (tests); the deployed snapshot uses the full cohort. */
  sample?: number;
  log?: (line: string) => void;
}

export interface BuildShowcaseResult {
  manifest: ShowcaseManifest;
  outDir: string;
  bytes: number;
  elapsedMs: number;
  filedAmendmentId: string;
  provingRunId: string;
  provedAmendmentId: string;
}

export async function buildShowcase(opts: BuildShowcaseOptions): Promise<BuildShowcaseResult> {
  const started = performance.now();
  const log = opts.log ?? (() => undefined);
  const outDir = resolve(opts.outDir);
  const work = mkdtempSync(join(tmpdir(), "meridian-showcase-"));
  try {
    // Wall clock until the cohort exists; afterwards never earlier than its simulated clock, so the Sourcebook and
    // Proving Run events are dated after the history they follow (as scripts/cohort.ts does).
    let notBefore = 0;
    const meridian = createMeridian({ dataDir: work, config: OFFLINE_CONFIG, now: () => new Date(Math.max(Date.now(), notBefore)) });

    const cohortOpts: CohortOptions = { seed: opts.seed ?? DEFAULT_COHORT_SEED };
    if (opts.sample !== undefined) cohortOpts.sample = opts.sample;
    const cohort = await meridian.seedCohort(cohortOpts);
    notBefore = Date.parse(cohort.status.endsAt ?? "") || 0;
    const errors = cohortErrorCount(cohort.status);
    if (errors > 0 || !cohort.ledgerOk) throw new Error(`Proving Cohort seeded with ${errors} error(s)${cohort.ledgerOk ? "" : " and a ledger that does not verify"}`);
    log(`Proving Cohort: ${cohort.claims} claims · ${cohort.reviews} scripted reviews · ${cohort.sweeps} daily sweeps (${(cohort.elapsedMs / 1000).toFixed(1)} s)`);

    const sources = await meridian.loadSampleSources(ANALYST);
    const runs = [];
    for (const source of sources) runs.push(await meridian.draftFromSource(source.id, ANALYST));
    log(`Sourcebook: ${sources.length} sample document(s), ${runs.reduce((n, r) => n + r.findings.length, 0)} verified finding(s)`);

    const candidate = runs
      .flatMap((run) => run.findings.map((finding) => ({ run, finding })))
      .find(({ finding }) => finding.kind === "control" && finding.status === "new" && finding.controlKind !== "sla");
    if (!candidate) throw new Error("no new control finding that is not a deadline was drafted from the Sourcebook samples");
    const filed = await meridian.fileFinding(candidate.run.id, candidate.finding.id, ANALYST);
    log(`Filed ${candidate.finding.id} of ${candidate.run.id} as ${filed.id} (proposed)`);

    const open = (await meridian.listAmendments())
      .filter((a) => a.status === "proposed")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const target = open.find((a) => a.change.kind === "adjust_threshold") ?? open.find((a) => a.id === filed.id) ?? filed;
    const proving = await meridian.runProvingRun({ kind: "amendment", amendmentId: target.id }, ANALYST);
    log(`Proving run ${proving.id} on ${target.id}: ${proving.measurable ? `${proving.flippedCount} claim(s) routed differently` : "not measurable (an added control)"}`);

    // A recorded, measurable what-if, so the public Proving Runs page shows claims that would change routing:
    // halve the straight-through limit in force (a tightening, so it can be measured). Nothing is filed or accepted.
    const inForce = await meridian.routingInForce();
    const halfLimit = Math.floor(inForce.effective.autoApproveLimitCents / 2 / 100) * 100;
    const whatIf = await meridian.runProvingRun({ kind: "what_if", key: "routing.autoApproveLimitCents", to: halfLimit }, ANALYST);
    if (!whatIf.measurable) throw new Error(`the showcase what-if on the straight-through limit was not measurable: ${whatIf.notMeasurableReason ?? "no reason given"}`);
    log(`Proving run ${whatIf.id}: straight-through limit halved to ${halfLimit / 100} dollars, ${whatIf.flippedCount} of ${whatIf.straightThrough.before.hits} straight-through claim(s) would wait for a person`);

    const ledger = await meridian.verifyLedger();
    if (!ledger.ok) throw new Error(`ledger does not verify: chain broken at seq ${ledger.brokenAtSeq}: ${ledger.reason}`);
    log(`Ledger: hash chain intact · ${ledger.count} events · head ${ledger.headHash.slice(0, 12)}…`);

    // Stage next to the destination, then swap it in, so a failed build never leaves half a snapshot behind.
    const staging = `${outDir}.tmp-${process.pid}`;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    const files: ShowcaseManifest["files"] = {};
    let bytes = 0;
    for (const name of COLLECTION_NAMES) {
      const src = join(work, `${name}.json`);
      if (!existsSync(src)) continue;
      const buf = readFileSync(src);
      writeFileSync(join(staging, `${name}.json`), buf);
      files[`${name}.json`] = { bytes: buf.byteLength, sha256: createHash("sha256").update(buf).digest("hex") };
      bytes += buf.byteLength;
    }
    const status = await meridian.cohortStatus();
    const manifest: ShowcaseManifest = {
      format: SHOWCASE_FORMAT,
      generator: "scripts/build-showcase.ts",
      builtAt: new Date().toISOString(),
      seed: cohortOpts.seed ?? DEFAULT_COHORT_SEED,
      claims: (await meridian.listClaims()).length,
      cohort: { dayZero: status.dayZero, endsAt: status.endsAt },
      ledger: { count: ledger.count, headHash: ledger.headHash },
      files,
    };
    writeFileSync(join(staging, SHOWCASE_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
    rmSync(outDir, { recursive: true, force: true });
    renameSync(staging, outDir);

    return { manifest, outDir, bytes, elapsedMs: performance.now() - started, filedAmendmentId: filed.id, provingRunId: proving.id, provedAmendmentId: target.id };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const seedFlag = flagValue(args, "seed");
  const sampleFlag = flagValue(args, "sample");
  const result = await buildShowcase({
    outDir: flagValue(args, "out") ?? join(process.cwd(), "showcase"),
    seed: seedFlag === undefined ? undefined : Number(seedFlag),
    sample: sampleFlag === undefined ? undefined : Number(sampleFlag),
    log: (line) => console.log(`  ${line}`),
  });
  const files = Object.keys(result.manifest.files).length;
  console.log(
    `✓ showcase snapshot: ${result.manifest.claims} claims, ${result.manifest.ledger.count} ledger events, ${files} files, ` +
      `${(result.bytes / 1024 / 1024).toFixed(2)} MB → ${result.outDir} (${(result.elapsedMs / 1000).toFixed(1)} s)`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log("Building the public showcase snapshot (simulated LLM, mock integrations)…");
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(`✗ showcase build failed: ${err instanceof Error ? err.message : String(err)}`);
      if (process.env.DEBUG && err instanceof Error) console.error(err.stack);
      process.exitCode = 1;
    },
  );
}
