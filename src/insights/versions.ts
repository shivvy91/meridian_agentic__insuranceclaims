/**
 * Charter versions — the published `version:*` snapshots joined with the changelog (WP5).
 *
 * Every accepted amendment publishes the next minor version twice: as the `active` document and as a
 * `version:<semver>` snapshot in the `charters` collection (src/agents/assayer/charter.ts). This module lists the
 * snapshots, oldest first, with the changelog entry that produced each one and a flag on the version the active
 * document carries.
 *
 * Read-only. It never seeds, repairs or republishes anything: a store that has not published a charter yet lists no
 * versions, and a document it cannot read is left out rather than replaced. (Pages call `getCharter()` first, which
 * is what seeds the default charter on first use.)
 *
 * What counts as readable: a document whose id is `version:<v>`, whose charter says the same `<v>`, and whose
 * charter has the fields a redline needs (nodes with controls, edges, a changelog). Anything else in the collection
 * is data at rest that nothing vouches for, so it is not offered for comparison.
 *
 * Must not import @/core/runtime.
 */
import type { CharterVersionRef, ProcessCharter } from "@/core/types";
import type { InsightDeps } from "./deps";

/** Longest version string that is listed (anything longer is not a version this system published). */
export const MAX_VERSION_CHARS = 32;

const ACTIVE_ID = "active";
const VERSION_PREFIX = "version:";

/** "1.4.0" → [1, 4, 0]; undefined for anything that is not three dot-separated whole numbers. */
export function parseSemver(version: unknown): [number, number, number] | undefined {
  if (typeof version !== "string") return undefined;
  const m = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/.exec(version);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/**
 * Orders version strings numerically (1.9.0 before 1.10.0). Strings that are not semver sort after every semver
 * one, by text, so the order is total and deterministic whatever the collection holds.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa && pb) {
    for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
    return 0;
  }
  if (pa) return -1;
  if (pb) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A version string this module is willing to list: non-empty, bounded, no whitespace or control characters. */
export function isListableVersion(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= MAX_VERSION_CHARS && !/[\s\u0000-\u001f\u007f]/.test(v);
}

/**
 * The charter inside a stored document when it has the shape a redline reads; undefined otherwise. Deliberately a
 * structural check and no more: whether the content is what was published is the Fineness Check's question.
 */
export function readableCharter(doc: unknown): ProcessCharter | undefined {
  if (!isRecord(doc) || !isRecord(doc.charter)) return undefined;
  const c = doc.charter;
  if (!isListableVersion(c.version)) return undefined;
  if (!Array.isArray(c.nodes) || c.nodes.length === 0 || !Array.isArray(c.edges) || !Array.isArray(c.changelog)) return undefined;
  for (const node of c.nodes) {
    if (!isRecord(node) || typeof node.id !== "string" || !Array.isArray(node.controls)) return undefined;
    for (const control of node.controls) if (!isRecord(control) || typeof control.id !== "string") return undefined;
  }
  for (const edge of c.edges) if (!isRecord(edge) || typeof edge.from !== "string" || typeof edge.to !== "string") return undefined;
  for (const entry of c.changelog) if (!isRecord(entry) || typeof entry.version !== "string") return undefined;
  return c as unknown as ProcessCharter;
}

type ChangelogEntry = ProcessCharter["changelog"][number];

const entryFor = (charter: ProcessCharter | undefined, version: string): ChangelogEntry | undefined => charter?.changelog.find((e) => e.version === version);

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);

/**
 * Published charter versions in semver order (oldest first), each with the changelog entry that produced it and
 * `active: true` on the version the active document carries. Unreadable documents are ignored.
 *
 * The changelog entry is read from the snapshot itself (the document published at that version); when the snapshot
 * has no entry for its own version, the active charter's changelog is used. `publishedAt` is the entry's time, or
 * the snapshot's `updatedAt` when no entry gives one.
 */
export async function listCharterVersions(deps: InsightDeps): Promise<CharterVersionRef[]> {
  const docs: unknown[] = await deps.db.collection<{ id: string }>("charters").list();

  let active: ProcessCharter | undefined;
  const snapshots = new Map<string, ProcessCharter>();
  for (const doc of docs) {
    if (!isRecord(doc) || typeof doc.id !== "string") continue;
    const charter = readableCharter(doc);
    if (!charter) continue;
    if (doc.id === ACTIVE_ID) active = charter;
    // A snapshot is listed only under the version both its id and its own content state.
    else if (doc.id === `${VERSION_PREFIX}${charter.version}` && !snapshots.has(charter.version)) snapshots.set(charter.version, charter);
  }

  return [...snapshots.entries()]
    .sort(([a], [b]) => compareVersions(a, b))
    .map(([version, charter]) => {
      const entry = entryFor(charter, version) ?? entryFor(active, version);
      const change = text(entry?.change);
      const proposalId = text(entry?.proposalId);
      return {
        version,
        publishedAt: text(entry?.at) ?? text(charter.updatedAt) ?? "",
        active: active?.version === version,
        ...(change ? { change } : {}),
        ...(proposalId ? { proposalId } : {}),
      };
    });
}

/* ───────────────────────────── Choosing two versions to compare ───────────────────────────── */

export interface VersionPair {
  /** Older side; undefined only when no version is published. */
  from?: string;
  /** Newer side; undefined only when no version is published. */
  to?: string;
  /** Requested versions that are not published (cut to MAX_VERSION_CHARS), for the caller's note. */
  unknown: string[];
  /** True when the request named the newer version first and the pair was put in order. */
  swapped: boolean;
  /** True when neither side came from the request. */
  defaulted: boolean;
}

const firstParam = (v: string | string[] | undefined): string => (Array.isArray(v) ? (v[0] ?? "") : (v ?? "")).trim();

/**
 * The pair of versions a page compares. With no request it is the last two published versions (the latest change);
 * a single requested side is paired with its neighbour (`to` alone: the version before it; `from` alone: the latest).
 * A requested version that is not published is reported in `unknown` and replaced by the default, and a pair given
 * newest-first is swapped, because attribution only reads forward.
 */
export function selectVersionPair(versions: readonly Pick<CharterVersionRef, "version">[], from?: string | string[], to?: string | string[]): VersionPair {
  const known = [...new Set(versions.map((v) => v.version))].sort(compareVersions);
  const unknown: string[] = [];
  if (known.length === 0) return { unknown, swapped: false, defaulted: true };

  const pick = (raw: string): string | undefined => {
    if (raw === "") return undefined;
    if (known.includes(raw)) return raw;
    unknown.push(raw.slice(0, MAX_VERSION_CHARS));
    return undefined;
  };
  const wantedFrom = pick(firstParam(from));
  const wantedTo = pick(firstParam(to));

  const newer = wantedTo ?? known[known.length - 1];
  const older = wantedFrom ?? known[Math.max(0, known.indexOf(newer) - 1)];
  const swapped = compareVersions(older, newer) > 0;
  return { from: swapped ? newer : older, to: swapped ? older : newer, unknown, swapped, defaulted: wantedFrom === undefined && wantedTo === undefined };
}
