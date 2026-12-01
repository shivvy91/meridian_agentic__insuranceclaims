/**
 * Public showcase snapshot (ADR 0016).
 *
 * `scripts/build-showcase.ts` (run by `npm run vercel-build`) seeds the Proving Cohort and a little Sourcebook and
 * Proving Run activity into a throwaway store, verifies the ledger, and writes the collection files plus a manifest
 * (`showcase.json`) into `showcase/`. This module copies that snapshot into an EMPTY data dir the first time the
 * process-wide runtime opens it (`getMeridian()`), so a fresh, ephemeral Vercel instance serves a populated, read-only
 * demo instead of an empty dashboard.
 *
 * Rules:
 *  - Never overwrites data: a data dir holding any non-empty collection file is left alone.
 *  - Once per data dir: the first process creates `.showcase-hydration` exclusively (O_EXCL) and records the outcome
 *    in it. A store that was hydrated and later reset stays empty; a process that loses the race waits briefly for
 *    the winner instead of opening a half-copied store.
 *  - Integrity: every file is checked against the manifest's byte count and sha256 before anything is copied; each
 *    file is staged under a temporary name and renamed into place. The ledger is copied byte for byte, so it is the
 *    same hash chain and verifies (its persisted head travels in `meta.json`).
 *  - Opt-out: MERIDIAN_SHOWCASE=off. Snapshot directory: MERIDIAN_SHOWCASE_DIR, else `<cwd>/showcase` when it exists.
 *
 * Relative imports only: tests run this module in child processes without the `@/` alias.
 *
 * The snapshot reaches the server bundle through `outputFileTracingIncludes` in next.config.ts. Every filesystem read here
 * carries a `turbopackIgnore` comment: a path built at run time (process.cwd(), the data dir) would otherwise make
 * Turbopack trace whole directories, up to the entire project (tests, docs and media), into every function.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { COLLECTION_NAMES } from "./db";

export const SHOWCASE_MANIFEST = "showcase.json";
export const SHOWCASE_FORMAT = 1;
/** Created exclusively in the data dir by the process that handles hydration; holds the outcome (no data). */
export const HYDRATION_MARKER = ".showcase-hydration";
/** How long a process that lost the race waits for the winner to finish copying. */
const DEFAULT_WAIT_MS = 10_000;
/** A marker still saying "hydrating" after this long belongs to a process that died; it is not waited on. */
const STALE_MARKER_MS = 60_000;

const COLLECTION_FILES: ReadonlySet<string> = new Set(COLLECTION_NAMES.map((n) => `${n}.json`));

const manifestSchema = z.object({
  format: z.literal(SHOWCASE_FORMAT),
  generator: z.string().max(200),
  builtAt: z.string().refine((s) => !Number.isNaN(Date.parse(s))),
  seed: z.number().int().min(0),
  claims: z.number().int().min(0),
  cohort: z.object({ dayZero: z.string().optional(), endsAt: z.string().optional() }),
  ledger: z.object({ count: z.number().int().min(0), headHash: z.string().max(128) }),
  files: z.record(
    z.string().refine((name) => COLLECTION_FILES.has(name), "not a collection file"),
    z.object({ bytes: z.number().int().min(0), sha256: z.string().regex(/^[0-9a-f]{64}$/) }),
  ),
});

export type ShowcaseManifest = z.infer<typeof manifestSchema>;

export interface ShowcaseSettings {
  enabled: boolean;
  /** Absolute snapshot directory; undefined when none is configured or present. */
  dir?: string;
}

/** MERIDIAN_SHOWCASE=off|false|0|no disables hydration; MERIDIAN_SHOWCASE_DIR overrides `<cwd>/showcase`. */
export function showcaseSettings(env: Readonly<Record<string, string | undefined>> = process.env, cwd: string = process.cwd()): ShowcaseSettings {
  const flag = (env.MERIDIAN_SHOWCASE ?? "").trim().toLowerCase();
  if (["off", "false", "0", "no"].includes(flag)) return { enabled: false };
  const configured = env.MERIDIAN_SHOWCASE_DIR?.trim();
  if (configured) return { enabled: true, dir: resolve(/* turbopackIgnore: true */ cwd, configured) };
  const fallback = join(/* turbopackIgnore: true */ cwd, "showcase");
  return { enabled: true, dir: existsSync(/* turbopackIgnore: true */ fallback) ? fallback : undefined };
}

export type HydrationOutcome =
  | { status: "hydrated"; files: number; claims: number; ledgerEvents: number; builtAt: string }
  | { status: "skipped"; reason: "disabled" | "no_snapshot" | "memory_store" | "not_empty" | "already_handled" | "busy" }
  | { status: "failed"; reason: string };

const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

/** The snapshot's manifest, or undefined when the directory holds none. Throws when one exists but is malformed. */
export function readShowcaseManifest(dir: string): ShowcaseManifest | undefined {
  const file = join(/* turbopackIgnore: true */ dir, SHOWCASE_MANIFEST);
  if (!existsSync(/* turbopackIgnore: true */ file)) return undefined;
  return manifestSchema.parse(JSON.parse(readFileSync(/* turbopackIgnore: true */ file, "utf8")));
}

/**
 * True when no collection file in `dataDir` holds a document. A file that cannot be read as a JSON array counts as
 * data (it is never overwritten).
 */
export function isStoreEmpty(dataDir: string): boolean {
  for (const name of COLLECTION_FILES) {
    const file = join(/* turbopackIgnore: true */ dataDir, name);
    if (!existsSync(/* turbopackIgnore: true */ file)) continue;
    try {
      const parsed: unknown = JSON.parse(readFileSync(/* turbopackIgnore: true */ file, "utf8"));
      if (!Array.isArray(parsed) || parsed.length > 0) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

interface MarkerState {
  state: "hydrating" | "hydrated" | "not_empty" | "failed";
  at: string;
}

function readMarker(file: string): MarkerState | undefined {
  try {
    const parsed = JSON.parse(readFileSync(/* turbopackIgnore: true */ file, "utf8")) as Partial<MarkerState>;
    return typeof parsed.state === "string" && typeof parsed.at === "string" ? (parsed as MarkerState) : undefined;
  } catch {
    return undefined; // created but not written yet
  }
}

/** Another process owns the marker: wait until it reports an outcome (or the marker is stale, or time runs out). */
function waitForOtherProcess(marker: string, waitMs: number): HydrationOutcome {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const state = readMarker(marker);
    if (state && state.state !== "hydrating") return { status: "skipped", reason: "already_handled" };
    let ageMs = 0;
    try {
      ageMs = Date.now() - statSync(/* turbopackIgnore: true */ marker).mtimeMs;
    } catch {
      return { status: "skipped", reason: "already_handled" };
    }
    if (ageMs > STALE_MARKER_MS) return { status: "skipped", reason: "already_handled" };
    if (Date.now() >= deadline) return { status: "skipped", reason: "busy" };
    sleepSync(20);
  }
}

export interface HydrateOptions {
  settings?: ShowcaseSettings;
  /** How long to wait for another process that is hydrating the same dir (default 10 s). */
  waitMs?: number;
}

/**
 * Copies the showcase snapshot into `dataDir` when hydration is enabled, a snapshot exists, the store is empty, and
 * no process has handled this data dir before. Synchronous: it runs before the store is opened. Never throws.
 */
export function hydrateFromShowcase(dataDir: string, opts: HydrateOptions = {}): HydrationOutcome {
  const settings = opts.settings ?? showcaseSettings();
  if (!settings.enabled) return { status: "skipped", reason: "disabled" };
  if (dataDir === ":memory:") return { status: "skipped", reason: "memory_store" };
  if (!settings.dir) return { status: "skipped", reason: "no_snapshot" };

  let manifest: ShowcaseManifest | undefined;
  try {
    manifest = readShowcaseManifest(settings.dir);
  } catch (err) {
    return { status: "failed", reason: `invalid showcase manifest: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}` };
  }
  if (!manifest) return { status: "skipped", reason: "no_snapshot" };

  const marker = join(/* turbopackIgnore: true */ dataDir, HYDRATION_MARKER);
  try {
    mkdirSync(dataDir, { recursive: true });
    if (existsSync(/* turbopackIgnore: true */ marker)) return waitForOtherProcess(marker, opts.waitMs ?? DEFAULT_WAIT_MS);
    if (!isStoreEmpty(dataDir)) return { status: "skipped", reason: "not_empty" };
  } catch (err) {
    return { status: "failed", reason: err instanceof Error ? err.message : String(err) };
  }

  let fd: number;
  try {
    fd = openSync(marker, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return waitForOtherProcess(marker, opts.waitMs ?? DEFAULT_WAIT_MS);
    return { status: "failed", reason: err instanceof Error ? err.message : String(err) };
  }

  const record = (state: MarkerState["state"]) => {
    try {
      writeFileSync(marker, JSON.stringify({ state, at: new Date().toISOString() }));
    } catch {
      /* the marker is advisory once the outcome is decided */
    }
  };
  const staged: string[] = [];
  let renamed = 0;
  try {
    try {
      writeSync(fd, JSON.stringify({ state: "hydrating", at: new Date().toISOString() } satisfies MarkerState));
    } finally {
      closeSync(fd);
    }
    // Re-check under the marker: a writer may have created data between the first check and the marker.
    if (!isStoreEmpty(dataDir)) {
      record("not_empty");
      return { status: "skipped", reason: "not_empty" };
    }
    // Verify every file before copying any of them.
    const files = Object.entries(manifest.files).map(([name, meta]) => {
      const buf = readFileSync(/* turbopackIgnore: true */ join(/* turbopackIgnore: true */ settings.dir as string, name));
      if (buf.byteLength !== meta.bytes || sha256(buf) !== meta.sha256) throw new Error(`showcase file ${name} does not match its manifest`);
      return { name, buf };
    });
    for (const { name, buf } of files) {
      const tmp = join(/* turbopackIgnore: true */ dataDir, `${name}.showcase-${process.pid}`);
      writeFileSync(tmp, buf);
      staged.push(tmp);
    }
    for (const [i, { name }] of files.entries()) {
      renameSync(staged[i], join(/* turbopackIgnore: true */ dataDir, name));
      renamed += 1;
    }
    record("hydrated");
    return { status: "hydrated", files: files.length, claims: manifest.claims, ledgerEvents: manifest.ledger.count, builtAt: manifest.builtAt };
  } catch (err) {
    for (const tmp of staged.slice(renamed)) rmSync(tmp, { force: true });
    // Nothing reached the store: drop the marker so a later start can try again. Otherwise keep it as "failed".
    if (renamed === 0) rmSync(marker, { force: true });
    else record("failed");
    return { status: "failed", reason: err instanceof Error ? err.message : String(err) };
  }
}
