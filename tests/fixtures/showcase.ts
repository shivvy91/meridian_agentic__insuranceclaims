/**
 * A small showcase snapshot for tests: scripts/build-showcase.ts with a sampled cohort (a dozen builders per wave)
 * into a fresh temp directory. The deployed snapshot uses the full cohort; the shape and the steps are the same.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildShowcase, type BuildShowcaseResult } from "../../scripts/build-showcase";

export const TEST_SNAPSHOT_SAMPLE = 12;
/** Seeding a sampled cohort takes a few seconds; give beforeAll room on a slow machine. */
export const SNAPSHOT_TIMEOUT_MS = 180_000;

export function buildTestSnapshot(): Promise<BuildShowcaseResult> {
  return buildShowcase({ outDir: join(mkdtempSync(join(tmpdir(), "meridian-snapshot-")), "showcase"), sample: TEST_SNAPSHOT_SAMPLE });
}
