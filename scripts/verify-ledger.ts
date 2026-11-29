/**
 * npm run ledger:verify
 *
 * Recomputes the SHA-256 hash chain of the audit ledger in the local data dir and reports whether any
 * event was edited, deleted, or reordered (NAIC MDL-902 §4 file and record documentation).
 * Prints JSON; exit code 1 when the chain is broken.
 */
import { loadConfig } from "@/core/config";
import { createMeridian } from "@/core/runtime";

async function main(): Promise<number> {
  const meridian = createMeridian({ dataDir: loadConfig().dataDir });
  const verification = await meridian.verifyLedger();
  const claims = await meridian.listClaims();
  console.log(JSON.stringify({ ...verification, claims: claims.length, dataDir: loadConfig().dataDir }, null, 2));
  return verification.ok ? 0 : 1;
}

main().then(
  (code) => (process.exitCode = code),
  (err: unknown) => {
    console.error(`ledger verification failed to run: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  },
);
