/**
 * Minimal document store for the POC.
 *
 * - In-memory maps, write-through to JSON files under `dataDir` (atomic temp-file + rename).
 * - All mutations are synchronous inside async methods, so there is no interleaving between
 *   read-modify-write sequences within one Node process.
 * - Cross-process coherence (e.g. `npm run sla:sweep` next to `npm run dev`): every operation stats the
 *   backing file and reloads it when another process has rewritten it, so a writer never clobbers rows it
 *   has not seen. This is best-effort (no OS-level lock) — production uses a real database.
 * - On Vercel the data dir defaults to /tmp (ephemeral per instance). Swap this module for
 *   Postgres/KV in production — the async interface is designed for that.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type CollectionName =
  | "claims"
  | "audit"
  | "calibrations"
  | "amendments"
  | "charters"
  | "proving_runs"
  | "sources"
  | "drafting_runs"
  | "sf_records"
  | "stripe_objects"
  | "outbox"
  | "deployments"
  | "ops_reports"
  | "meta";

/** Every collection (one backing file each). A Record so a new CollectionName cannot be left out of reset(). */
const COLLECTIONS: Record<CollectionName, true> = {
  claims: true,
  audit: true,
  calibrations: true,
  amendments: true,
  charters: true,
  proving_runs: true,
  sources: true,
  drafting_runs: true,
  sf_records: true,
  stripe_objects: true,
  outbox: true,
  deployments: true,
  ops_reports: true,
  meta: true,
};

/** Every collection name, in declaration order (one `<name>.json` file each under the data dir). */
export const COLLECTION_NAMES: readonly CollectionName[] = Object.keys(COLLECTIONS) as CollectionName[];

export interface Doc {
  id: string;
}

export interface Collection<T extends Doc> {
  get(id: string): Promise<T | undefined>;
  list(): Promise<T[]>;
  /** Insert or replace. Stores a structured clone (callers can't mutate stored state by reference). */
  upsert(doc: T): Promise<T>;
  delete(id: string): Promise<void>;
  clear(): Promise<void>;
  size(): Promise<number>;
}

export interface Database {
  readonly dataDir: string;
  collection<T extends Doc>(name: CollectionName): Collection<T>;
  /** Atomically increments and returns the next value of a named counter (starts at 1). */
  nextSequence(name: string): Promise<number>;
  /** Wipes every collection and counter. */
  reset(): Promise<void>;
}

class FileCollection<T extends Doc> implements Collection<T> {
  private items: Map<string, T> | null = null;
  /** mtime+size of the file as last read or written by THIS process; a mismatch means another process wrote it. */
  private diskSignature: string | null = null;

  constructor(
    private readonly file: string,
    private readonly persist: boolean,
  ) {}

  private currentSignature(): string | null {
    try {
      const st = statSync(this.file);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return null;
    }
  }

  private load(): Map<string, T> {
    if (this.items && this.persist && this.currentSignature() !== this.diskSignature) this.items = null;
    if (this.items) return this.items;
    this.items = new Map();
    this.diskSignature = this.persist ? this.currentSignature() : null;
    if (this.persist && existsSync(this.file)) {
      try {
        const arr = JSON.parse(readFileSync(this.file, "utf8")) as T[];
        for (const d of arr) this.items.set(d.id, d);
      } catch {
        // Corrupt file: start empty rather than crash the POC; keep a backup for inspection.
        try {
          renameSync(this.file, `${this.file}.corrupt-${process.pid}`);
        } catch {
          /* ignore */
        }
      }
    }
    return this.items;
  }

  private flush(): void {
    if (!this.persist || !this.items) return;
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify([...this.items.values()], null, 1));
    renameSync(tmp, this.file);
    this.diskSignature = this.currentSignature();
  }

  async get(id: string): Promise<T | undefined> {
    const d = this.load().get(id);
    return d ? structuredClone(d) : undefined;
  }

  async list(): Promise<T[]> {
    return [...this.load().values()].map((d) => structuredClone(d));
  }

  async upsert(doc: T): Promise<T> {
    const copy = structuredClone(doc);
    this.load().set(copy.id, copy);
    this.flush();
    return structuredClone(copy);
  }

  async delete(id: string): Promise<void> {
    this.load().delete(id);
    this.flush();
  }

  async clear(): Promise<void> {
    this.items = new Map();
    this.flush();
  }

  async size(): Promise<number> {
    return this.load().size;
  }
}

class FileDatabase implements Database {
  private readonly collections = new Map<string, FileCollection<Doc>>();
  private readonly persist: boolean;

  constructor(readonly dataDir: string) {
    this.persist = dataDir !== ":memory:";
    if (this.persist) mkdirSync(dataDir, { recursive: true });
  }

  collection<T extends Doc>(name: CollectionName): Collection<T> {
    let c = this.collections.get(name);
    if (!c) {
      c = new FileCollection<Doc>(join(this.dataDir, `${name}.json`), this.persist);
      this.collections.set(name, c);
    }
    return c as unknown as Collection<T>;
  }

  private seqLock: Promise<unknown> = Promise.resolve();

  nextSequence(name: string): Promise<number> {
    const run = this.seqLock.then(async () => {
      const meta = this.collection<{ id: string; value: number }>("meta");
      const key = `seq:${name}`;
      const next = ((await meta.get(key))?.value ?? 0) + 1;
      await meta.upsert({ id: key, value: next });
      return next;
    });
    this.seqLock = run.catch(() => undefined);
    return run;
  }

  async reset(): Promise<void> {
    for (const c of this.collections.values()) await c.clear();
    if (this.persist && existsSync(this.dataDir)) {
      for (const n of Object.keys(COLLECTIONS)) {
        rmSync(join(this.dataDir, `${n}.json`), { force: true });
      }
    }
    this.collections.clear();
  }
}

const g = globalThis as unknown as { __meridianDbs?: Map<string, Database> };

/** Process-wide singleton per data dir (survives Next.js dev hot reloads). Use ":memory:" for no persistence. */
export function getDatabase(dataDir: string): Database {
  g.__meridianDbs ??= new Map();
  let db = g.__meridianDbs.get(dataDir);
  if (!db) {
    db = new FileDatabase(dataDir);
    g.__meridianDbs.set(dataDir, db);
  }
  return db;
}
