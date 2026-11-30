/**
 * Charter Dossier — the canonical JSON form of a charter version and its SHA-256 (WP6).
 *
 * Canonical bytes: the UTF-8 encoding of `{ schemaVersion, charter }` serialised with object keys sorted by code
 * unit, no insignificant whitespace, arrays in their stored order (step order, control order and changelog order
 * are meaningful) and strings exactly as `JSON.stringify` writes them. Two charters that differ only in the order
 * their keys were written give the same bytes and so the same hash; changing any character of any control changes it.
 *
 * The downloaded file is NOT the canonical bytes. It is an envelope that opens with the version, the hash and the
 * "generated from" note, followed by the same value under `canonical`, pretty-printed. A reader re-serialises
 * `canonical` in canonical form and compares the hash (`verifyCanonicalFile`). In the file, `<`, `>`, `&` and the two
 * Unicode line separators are written as \u escapes: the parsed value is identical, and the text cannot close a
 * script element or open a tag if someone pastes it into a page.
 *
 * Governed thresholds are an extension property on the stored charter (`thresholds`); they are always included,
 * as `{}` when none is governed. Unknown properties on a stored charter are not part of the canonical form.
 *
 * Pure: no clock, no store access.
 */
import { createHash } from "node:crypto";
import { charterThresholds, type CharterThresholds } from "@/agents/assayer/charter";
import type { CharterControl, CharterEdge, ProcessCharter } from "@/core/types";

export const DOSSIER_SCHEMA_VERSION = 1;

/** The line every generated file opens with, after the version and the hash. */
export const GENERATED_NOTE = "Generated from the Process Charter; change the charter, not this file.";

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Byte length of a string as UTF-8 (what a download weighs). */
export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * Deterministic JSON: keys sorted, `undefined` members dropped, arrays kept in order, non-finite numbers as null.
 * Anything that is not plain data (functions, symbols) is dropped like `undefined`.
 */
export function canonicalize(value: unknown): string {
  return write(value) ?? "null";
}

function write(value: unknown): string | undefined {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number":
      return Number.isFinite(value) ? JSON.stringify(value) : "null";
    case "boolean":
      return value ? "true" : "false";
    case "bigint":
      return JSON.stringify(value.toString());
    case "object":
      break;
    default:
      return undefined;
  }
  if (Array.isArray(value)) return `[${value.map((v) => write(v) ?? "null").join(",")}]`;
  if (value instanceof Date) return JSON.stringify(Number.isNaN(value.getTime()) ? null : value.toISOString());
  const record = value as Record<string, unknown>;
  const members: string[] = [];
  for (const key of Object.keys(record).sort(compareCodeUnits)) {
    const v = write(record[key]);
    if (v !== undefined) members.push(`${JSON.stringify(key)}:${v}`);
  }
  return `{${members.join(",")}}`;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/* ───────────────────────────── Text for the two human-readable files ───────────────────────────── */

/**
 * Whether a code point cannot be shown, or changes how the text around it is shown: C0 and C1 controls and DEL,
 * a lone surrogate, a Unicode non-character, and the bidirectional embedding, override and isolate controls
 * (which can make a sentence read differently from the way it is stored).
 */
function isUnprintable(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    (cp >= 0xd800 && cp <= 0xdfff) ||
    (cp & 0xfffe) === 0xfffe ||
    (cp >= 0xfdd0 && cp <= 0xfdef) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069)
  );
}

/**
 * One line of printable text for the procedure and the diagram: every unprintable code point becomes a space, then
 * whitespace runs (line and paragraph separators included) collapse to one space. A value can therefore never start
 * a new line in either file. The canonical JSON does not use this; it keeps every stored string verbatim.
 */
export function printableLine(value: unknown): string {
  let out = "";
  for (const ch of String(value ?? "")) out += isUnprintable(ch.codePointAt(0) ?? 0) ? " " : ch;
  return out.replace(/\s+/g, " ").trim();
}

/* ───────────────────────────── The charter's canonical form ───────────────────────────── */

export interface CanonicalCharter {
  schemaVersion: number;
  charter: {
    id: string;
    version: string;
    name: string;
    description: string;
    updatedAt: string;
    nodes: { id: string; label: string; agent: string; lane: string; description: string; expectedDurationMins: number; controls: CharterControl[] }[];
    edges: CharterEdge[];
    thresholds: CharterThresholds;
    changelog: { version: string; at: string; change: string; proposalId?: string }[];
  };
}

const text = (v: unknown): string => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));
const list = <T,>(v: readonly T[] | undefined): readonly T[] => (Array.isArray(v) ? v : []);

/** The declared fields of a charter, defensively read (a stored document is data at rest, not a trusted object). */
export function canonicalCharter(charter: ProcessCharter): CanonicalCharter {
  return {
    schemaVersion: DOSSIER_SCHEMA_VERSION,
    charter: {
      id: text(charter.id),
      version: text(charter.version),
      name: text(charter.name),
      description: text(charter.description),
      updatedAt: text(charter.updatedAt),
      nodes: list(charter.nodes).map((n) => ({
        id: text(n.id),
        label: text(n.label),
        agent: text(n.agent),
        lane: text(n.lane),
        description: text(n.description),
        expectedDurationMins: typeof n.expectedDurationMins === "number" && Number.isFinite(n.expectedDurationMins) ? n.expectedDurationMins : 0,
        controls: list(n.controls).map((c) => ({
          id: text(c.id),
          kind: text(c.kind) as CharterControl["kind"],
          description: text(c.description),
          ...(c.regulatoryRef !== undefined ? { regulatoryRef: text(c.regulatoryRef) } : {}),
        })),
      })),
      edges: list(charter.edges).map((e) => ({ from: e.from, to: e.to, ...(e.condition !== undefined ? { condition: text(e.condition) } : {}) })),
      thresholds: charterThresholds(charter),
      changelog: list(charter.changelog).map((c) => ({
        version: text(c.version),
        at: text(c.at),
        change: text(c.change),
        ...(c.proposalId !== undefined ? { proposalId: text(c.proposalId) } : {}),
      })),
    },
  };
}

/** The canonical bytes, as a string (UTF-8 encode it to hash or store it). */
export function canonicalCharterJson(charter: ProcessCharter): string {
  return canonicalize(canonicalCharter(charter));
}

export function canonicalCharterHash(charter: ProcessCharter): string {
  return sha256Hex(canonicalCharterJson(charter));
}

/* ───────────────────────────── The downloaded file ───────────────────────────── */

/** U+2028 and U+2029 end a line in JavaScript source, so they are built here rather than written in a literal. */
const LINE_SEPARATORS = String.fromCharCode(0x2028, 0x2029);
const HTML_UNSAFE = new RegExp(`[<>&${LINE_SEPARATORS}]`, "g");

/** JSON text in which `<`, `>`, `&`, U+2028 and U+2029 are \u escapes. Parses to the same value. */
export function htmlSafeJson(json: string): string {
  return json.replace(HTML_UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Pretty JSON with every object's keys sorted (two-space indent), so the file is as stable as the canonical bytes. */
function prettySorted(value: unknown): string {
  return JSON.stringify(JSON.parse(canonicalize(value)), null, 2);
}

export interface CanonicalFileHeader {
  stamp: "draft" | "final";
  /** Ids of controls whose regulatory reference is not an entry of the registry (the canonical value keeps the field verbatim). */
  referencesOutsideRegistry?: readonly string[];
}

/**
 * The `.json` download: an envelope whose first members are the version, the canonical hash and the generated-from
 * note (in that order), then the canonical value. Byte-identical for the same charter and header.
 */
export function renderCanonicalFile(charter: ProcessCharter, header: CanonicalFileHeader): string {
  const canonical = canonicalCharter(charter);
  const body = prettySorted(canonical)
    .split("\n")
    .map((line, i) => (i === 0 ? line : `  ${line}`))
    .join("\n");
  const lines = [
    "{",
    `  "charterVersion": ${JSON.stringify(canonical.charter.version)},`,
    `  "canonicalSha256": ${JSON.stringify(canonicalCharterHash(charter))},`,
    `  "generatedFrom": ${JSON.stringify(GENERATED_NOTE)},`,
    `  "stamp": ${JSON.stringify(header.stamp)},`,
    `  "canonicalForm": "canonicalSha256 is the SHA-256 of the UTF-8 bytes of the canonical member serialised with sorted keys and no whitespace",`,
    `  "referencesOutsideRegistry": ${JSON.stringify([...(header.referencesOutsideRegistry ?? [])])},`,
    `  "canonical": ${body}`,
    "}",
  ];
  return `${htmlSafeJson(lines.join("\n"))}\n`;
}

/** Re-derives the hash from a downloaded file's `canonical` member and compares it with the one the file states. */
export function verifyCanonicalFile(fileText: string): { ok: boolean; stated?: string; actual?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fileText);
  } catch {
    return { ok: false };
  }
  if (!parsed || typeof parsed !== "object") return { ok: false };
  const file = parsed as { canonicalSha256?: unknown; canonical?: unknown };
  const stated = typeof file.canonicalSha256 === "string" ? file.canonicalSha256 : undefined;
  if (file.canonical === undefined) return { ok: false, stated };
  const actual = sha256Hex(canonicalize(file.canonical));
  return { ok: stated !== undefined && stated === actual, stated, actual };
}
