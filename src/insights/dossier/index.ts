/**
 * Charter Dossier — the three files generated from one charter version (WP6): a Markdown procedure, BPMN 2.0 XML
 * and the canonical JSON, with the hash of each and a draft / final stamp from the Fineness Check.
 *
 * `buildDossier(charter, ctx)` is pure and deterministic: no model call, no clock, no store access. The same
 * charter and context give byte-identical files, so their hashes can be published and re-derived later.
 * `loadDossierInputs(reader, version?)` is the one place that reads the store (through the service facade it is
 * handed); pages, routes and the demo all go through it so they describe the same thing.
 *
 * The stamp is "draft" while any Fineness check fails. A final stamp says the charter is well-formed; it says
 * nothing about whether the process is right, and nobody has legally reviewed the output.
 *
 * Must not import @/core/runtime (the runtime imports src/insights).
 */
import { effectiveRouting } from "@/agents/assayer/charter";
import { NotFoundError, ValidationError } from "@/core/errors";
import type { MeridianService } from "@/core/service";
import type { AuditEvent, CalibrationEntry, CharterAmendment, DossierFormat, DossierManifest, FinenessReport, Hallmark, ProcessCharter, RoutingPolicy } from "@/core/types";
import { assessCharter } from "../fineness";
import { hallmarksFor, isCataloguedReference } from "../hallmarks";
import { renderBpmn } from "./bpmn";
import { canonicalCharterHash, renderCanonicalFile, sha256Hex, utf8Bytes } from "./canonical";
import { renderProcedureMarkdown } from "./markdown";

export const DOSSIER_FORMATS: readonly DossierFormat[] = ["md", "bpmn", "json"];

export const DOSSIER_FORMAT_LABEL: Readonly<Record<DossierFormat, string>> = {
  md: "Procedure (Markdown)",
  bpmn: "Diagram (BPMN 2.0 XML)",
  json: "Canonical JSON",
};

const CONTENT_TYPE: Readonly<Record<DossierFormat, string>> = {
  md: "text/markdown; charset=utf-8",
  bpmn: "application/xml; charset=utf-8",
  json: "application/json; charset=utf-8",
};

/** What the generators need beside the charter itself. Everything in it is derived from the store by `loadDossierInputs`. */
export interface DossierContext {
  /** Operator config now, and the routing in force under THIS charter version (the stricter of the two). */
  routing: { operator: RoutingPolicy; effective: RoutingPolicy };
  fineness: FinenessReport;
  hallmarks: readonly Hallmark[];
  amendments: readonly CharterAmendment[];
  /** Whether the charter is the active document. */
  isActive: boolean;
}

export interface DossierFile {
  format: DossierFormat;
  filename: string;
  contentType: string;
  content: string;
  sha256: string;
  bytes: number;
}

export interface Dossier {
  charterVersion: string;
  canonicalSha256: string;
  stamp: "draft" | "final";
  files: DossierFile[];
  manifest: DossierManifest;
}

/** `?format=` → DossierFormat; ValidationError (400) for anything else, decided before the store is read. */
export function parseDossierFormat(raw: string | null | undefined): DossierFormat {
  const value = (raw ?? "").trim().toLowerCase();
  if ((DOSSIER_FORMATS as readonly string[]).includes(value)) return value as DossierFormat;
  throw new ValidationError('format must be "md", "bpmn" or "json"', [{ path: "format", message: "unsupported format" }]);
}

/** A version string reduced to characters that are safe in a file name. */
export function dossierFilename(version: string, format: DossierFormat): string {
  const safe = String(version).replace(/[^0-9A-Za-z.-]/g, "_").slice(0, 32) || "unknown";
  return `meridian-charter-v${safe}.${format}`;
}

/**
 * `encodeURIComponent` that cannot throw. A lone surrogate cannot be percent-encoded, and a stored version string or
 * amendment id is data at rest, so one is replaced by U+FFFD here instead of taking a page down with a URIError.
 */
export function uriComponent(value: unknown): string {
  let wellFormed = "";
  for (const ch of String(value ?? "")) {
    const cp = ch.codePointAt(0) ?? 0;
    wellFormed += cp >= 0xd800 && cp <= 0xdfff ? String.fromCharCode(0xfffd) : ch;
  }
  return encodeURIComponent(wellFormed);
}

/** The `.json` download: the canonical file, naming the controls whose reference the registry does not hold. */
function renderJson(charter: ProcessCharter, ctx: DossierContext): string {
  const referencesOutsideRegistry = (Array.isArray(charter.nodes) ? charter.nodes : [])
    .flatMap((n) => (Array.isArray(n.controls) ? n.controls : []))
    .filter((c) => typeof c.regulatoryRef === "string" && c.regulatoryRef.trim() !== "" && !isCataloguedReference(c.regulatoryRef))
    .map((c) => String(c.id));
  return renderCanonicalFile(charter, { stamp: ctx.fineness.stamp, referencesOutsideRegistry });
}

export function renderDossierFile(format: DossierFormat, charter: ProcessCharter, ctx: DossierContext): string {
  if (format === "md") return renderProcedureMarkdown(charter, ctx);
  if (format === "bpmn") return renderBpmn(charter, ctx);
  return renderJson(charter, ctx);
}

export function buildDossier(charter: ProcessCharter, ctx: DossierContext): Dossier {
  const charterVersion = String(charter.version);
  const canonicalSha256 = canonicalCharterHash(charter);
  const files = DOSSIER_FORMATS.map((format): DossierFile => {
    const content = renderDossierFile(format, charter, ctx);
    return { format, filename: dossierFilename(charterVersion, format), contentType: CONTENT_TYPE[format], content, sha256: sha256Hex(content), bytes: utf8Bytes(content) };
  });
  const stamp = ctx.fineness.stamp;
  return {
    charterVersion,
    canonicalSha256,
    stamp,
    files,
    manifest: { charterVersion, canonicalSha256, stamp, files: files.map((f) => ({ format: f.format, sha256: f.sha256, bytes: f.bytes })) },
  };
}

/* ───────────────────────────── Reading the store ───────────────────────────── */

/** The part of the service facade the Dossier, the Fineness Check and the Hallmarks read. */
export type DossierReader = Pick<MeridianService, "getCharter" | "getCharterVersion" | "listCharterVersions" | "listAmendments" | "listCalibrations" | "listAudit" | "routingInForce">;

export interface DossierInputs {
  charter: ProcessCharter;
  /** Whether `charter` is the active document (false for an older version's snapshot). */
  isActive: boolean;
  activeVersion: string;
  /** Versions that can be selected: the active one and every changelog version with a readable snapshot, oldest first. */
  versions: string[];
  snapshots: ReadonlyMap<string, ProcessCharter>;
  amendments: CharterAmendment[];
  calibrations: CalibrationEntry[];
  events: AuditEvent[];
  context: DossierContext;
}

const MAX_VERSION_CHARS = 32;

/**
 * Loads a charter version and everything the generators need. With no `version` (or the active version) the
 * active document is described; any other version is read from its snapshot. NotFoundError for an unknown version.
 */
export async function loadDossierInputs(reader: DossierReader, version?: string | null): Promise<DossierInputs> {
  const wanted = (version ?? "").trim();
  if (wanted.length > MAX_VERSION_CHARS) throw new ValidationError(`version must be at most ${MAX_VERSION_CHARS} characters`, [{ path: "version", message: "too long" }]);

  const [active, refs, amendments, calibrations, events, routing] = await Promise.all([
    reader.getCharter(),
    reader.listCharterVersions(),
    reader.listAmendments(),
    reader.listCalibrations(),
    reader.listAudit(),
    reader.routingInForce(),
  ]);

  // Versions named by the active changelog, plus any the version list knows; each is read from its own snapshot.
  const named: string[] = [];
  for (const v of [...(Array.isArray(active.changelog) ? active.changelog.map((e) => String(e.version)) : []), ...refs.map((r) => String(r.version)), String(active.version)]) {
    if (!named.includes(v)) named.push(v);
  }
  const snapshots = new Map<string, ProcessCharter>();
  await Promise.all(
    named.map(async (v) => {
      const snapshot = await reader.getCharterVersion(v);
      if (snapshot) snapshots.set(v, snapshot);
    }),
  );

  const activeVersion = String(active.version);
  const isActive = wanted === "" || wanted === activeVersion;
  const charter = isActive ? active : snapshots.get(wanted) ?? (await reader.getCharterVersion(wanted));
  if (!charter) throw new NotFoundError(`Charter version ${wanted} not found`);

  const fineness = assessCharter(charter, { snapshots, amendments, events, isActive });
  const hallmarks = hallmarksFor(charter, snapshots, amendments, calibrations);
  const versions = named.filter((v) => v === activeVersion || snapshots.has(v));
  return {
    charter,
    isActive,
    activeVersion,
    versions,
    snapshots,
    amendments,
    calibrations,
    events,
    context: { routing: { operator: routing.operator, effective: effectiveRouting(routing.operator, charter) }, fineness, hallmarks, amendments, isActive },
  };
}
