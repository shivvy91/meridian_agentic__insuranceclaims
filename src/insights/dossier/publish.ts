/**
 * Charter Dossier — the publication record (WP6): appends `charter.dossier.published` with the file hashes.
 *
 * Publishing records that a named person took the three generated files for a charter version as the documents of
 * record. Nothing is written anywhere else: the files are regenerated on demand and their hashes can be compared
 * with the event. The event carries the version, the canonical hash, the stamp, and per file its format, SHA-256
 * and byte count. No file content and no free text.
 *
 * Before appending, the manifest is checked against the store: the version must exist and its canonical hash must
 * equal the one in the manifest, so the ledger never records a publication for content the store does not hold.
 * A draft (a Fineness check fails) can be published; the event says so.
 *
 * `dossierPublications` reads the record back from the ledger and `publicationStanding` compares one publication
 * with the files generated now, so a page can say whether what was published is still what the store produces.
 *
 * Must not import @/core/runtime.
 */
import { z } from "zod";
import { getActiveCharter, getCharterVersion } from "@/agents/assayer/charter";
import { ConflictError, NotFoundError, ValidationError, toValidationIssues } from "@/core/errors";
import { MDL_902 } from "@/core/regulatory";
import type { AuditEvent, DossierFormat, DossierManifest } from "@/core/types";
import type { InsightDeps } from "../deps";
import { canonicalCharterHash } from "./canonical";

export const DOSSIER_PUBLISHED_ACTION = "charter.dossier.published";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/, "must be a lowercase hex SHA-256");
const FORMATS = ["md", "bpmn", "json"] as const satisfies readonly DossierFormat[];

const manifestSchema = z.object({
  charterVersion: z.string().trim().min(1).max(32),
  canonicalSha256: sha256,
  stamp: z.enum(["draft", "final"]),
  files: z
    .array(z.object({ format: z.enum(FORMATS), sha256, bytes: z.number().int().min(1).max(64 * 1024 * 1024) }))
    .length(FORMATS.length)
    .refine((files) => new Set(files.map((f) => f.format)).size === FORMATS.length, "must hold exactly one md, one bpmn and one json file"),
});

export async function recordDossierPublished(deps: InsightDeps, manifest: DossierManifest, publishedBy: string): Promise<void> {
  const who = typeof publishedBy === "string" ? publishedBy.trim() : "";
  if (!who) throw new ValidationError("publishedBy is required", [{ path: "publishedBy", message: "required" }]);
  if (who.length > 120) throw new ValidationError("publishedBy must be at most 120 characters", [{ path: "publishedBy", message: "too long" }]);

  const parsed = manifestSchema.safeParse(manifest);
  if (!parsed.success) {
    const issues = toValidationIssues(parsed.error.issues);
    throw new ValidationError(`Invalid dossier manifest: ${issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ")}`, issues);
  }
  const m = parsed.data;

  // The manifest must describe what the store holds for that version.
  const active = await getActiveCharter(deps.db);
  const stored = m.charterVersion === active.version ? active : await getCharterVersion(deps.db, m.charterVersion);
  if (!stored) throw new NotFoundError(`Charter version ${m.charterVersion} not found`);
  if (canonicalCharterHash(stored) !== m.canonicalSha256) {
    throw new ConflictError(`The dossier manifest does not match charter version ${m.charterVersion} in the store; regenerate the dossier and publish again`);
  }

  await deps.ledger.append({
    ts: deps.now().toISOString(),
    actor: { type: "human", id: who },
    action: DOSSIER_PUBLISHED_ACTION,
    category: "compliance",
    mode: "human",
    regulatoryRefs: [MDL_902.fileDocumentation],
    detail: {
      charterVersion: m.charterVersion,
      canonicalSha256: m.canonicalSha256,
      stamp: m.stamp,
      active: m.charterVersion === active.version,
      files: FORMATS.map((format) => {
        const file = m.files.find((f) => f.format === format);
        return { format, sha256: file?.sha256, bytes: file?.bytes };
      }),
    },
  });
}

/* ───────────────────────────── Reading the record back ───────────────────────────── */

export interface DossierPublication {
  /** Ledger sequence of the event. */
  seq: number;
  at: string;
  publishedBy: string;
  charterVersion: string;
  canonicalSha256: string;
  stamp: "draft" | "final";
  files: { format: DossierFormat; sha256: string; bytes: number }[];
}

/**
 * The publication events on the ledger, newest first, optionally for one charter version. An event whose detail
 * does not have the recorded shape is skipped rather than guessed at.
 */
export function dossierPublications(events: readonly AuditEvent[], charterVersion?: string): DossierPublication[] {
  const out: DossierPublication[] = [];
  for (const event of events) {
    if (event.action !== DOSSIER_PUBLISHED_ACTION) continue;
    const parsed = manifestSchema.safeParse(event.detail);
    if (!parsed.success) continue;
    if (charterVersion !== undefined && parsed.data.charterVersion !== charterVersion) continue;
    out.push({
      seq: event.seq,
      at: event.ts,
      publishedBy: event.actor.id,
      charterVersion: parsed.data.charterVersion,
      canonicalSha256: parsed.data.canonicalSha256,
      stamp: parsed.data.stamp,
      files: parsed.data.files.map((f) => ({ format: f.format, sha256: f.sha256, bytes: f.bytes })),
    });
  }
  return out.sort((a, b) => b.seq - a.seq);
}

export type PublicationStanding = "identical" | "same_charter" | "different_charter";

/**
 * How a recorded publication compares with the files generated now for the same charter version:
 *
 *  - `identical`         every hash, size and the stamp are the same;
 *  - `same_charter`      the canonical hash is the same, so the charter content is unchanged, and a generated file
 *                        or the stamp differs. The procedure also prints the routing in force, the Fineness results
 *                        and whether the version is the active one, so it changes when those (or the generator) do;
 *  - `different_charter` the canonical hash differs: the stored document for that version is not the one published.
 */
export function publicationStanding(publication: Pick<DossierPublication, "canonicalSha256" | "stamp" | "files">, manifest: DossierManifest): PublicationStanding {
  if (publication.canonicalSha256 !== manifest.canonicalSha256) return "different_charter";
  const sameFiles =
    publication.files.length === manifest.files.length && manifest.files.every((f) => publication.files.some((p) => p.format === f.format && p.sha256 === f.sha256 && p.bytes === f.bytes));
  return sameFiles && publication.stamp === manifest.stamp ? "identical" : "same_charter";
}
