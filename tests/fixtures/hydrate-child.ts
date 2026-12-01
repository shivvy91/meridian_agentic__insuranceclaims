/**
 * Child process for the concurrent cold-start test (tests/core/showcase.test.ts): waits until the shared start time,
 * hydrates the data dir from the snapshot, and prints the outcome as one JSON line. Relative imports only (no alias).
 * Usage: node --import tsx tests/fixtures/hydrate-child.ts <dataDir> <snapshotDir> <startAtMs>
 */
import { hydrateFromShowcase } from "../../src/core/showcase";

const [dataDir, dir, startAt] = process.argv.slice(2);
while (Date.now() < Number(startAt)) {
  // spin until the shared start, so the processes race on the marker
}
process.stdout.write(`${JSON.stringify(hydrateFromShowcase(dataDir, { settings: { enabled: true, dir } }))}\n`);
