/**
 * npm run sla:sweep [-- --as-of=YYYY-MM-DD]
 *
 * Runs the NAIC MDL-902 timeliness sweep against the local data dir — the same job Vercel Cron runs
 * daily via /api/cron/sla-sweep. Sends due §7B status letters and reports breached clocks.
 * --as-of time-travels the sweep (e.g. 46 days ahead to see §7B status letters). Prints JSON.
 */
import { loadConfig } from "@/core/config";
import { createMeridian } from "@/core/runtime";

function parseAsOf(argv: string[]): Date | undefined {
  const arg = argv.find((a) => a.startsWith("--as-of="));
  if (!arg) return undefined;
  const raw = arg.slice("--as-of=".length);
  // A bare date means end of that day UTC, so "as of the 15th" includes clocks due on the 15th.
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T23:59:59.000Z` : raw);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid --as-of value "${raw}" (expected YYYY-MM-DD or an ISO timestamp)`);
  return d;
}

async function main(): Promise<number> {
  const asOf = parseAsOf(process.argv.slice(2));
  const meridian = createMeridian({ dataDir: loadConfig().dataDir });
  const result = await meridian.slaSweep(asOf);
  console.log(JSON.stringify(result, null, 2));
  return 0;
}

main().then(
  (code) => (process.exitCode = code),
  (err: unknown) => {
    console.error(`sla-sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  },
);
