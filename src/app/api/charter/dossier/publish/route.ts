import { z } from "zod";
import { handleError, json, readJson, requireAdmin } from "@/app/api/_lib/http";
// Runtime before anything else from the agent graph (the dossier modules import the charter module).
import { getMeridian } from "@/core/runtime";
import { ConflictError } from "@/core/errors";
import type { DossierFormat } from "@/core/types";
import { DOSSIER_FORMATS, buildDossier, loadDossierInputs, type Dossier } from "@/insights/dossier";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const sha256 = (name: string) => z.string().regex(/^[0-9a-f]{64}$/, `${name} must be a lowercase hex SHA-256`);

const publishRequestSchema = z.strictObject({
  publishedBy: z.string({ error: "publishedBy is required" }).trim().min(1, "publishedBy is required").max(120),
  version: z.string().trim().min(1).max(32).optional(),
  /** The canonical hash the publisher was shown; when given, publishing is refused if the charter no longer matches it. */
  canonicalSha256: sha256("canonicalSha256").optional(),
  /**
   * What the publisher was shown beside the hash. Never recorded and never used as the stamp or a hash of the event
   * (those are always generated here): publishing is refused when the dossier generated now differs from it.
   */
  shown: z
    .strictObject({
      stamp: z.enum(["draft", "final"], { error: 'shown.stamp must be "draft" or "final"' }).optional(),
      /** Hashes of the files the publisher was shown (any of the three). */
      files: z
        .array(z.strictObject({ format: z.enum(DOSSIER_FORMATS as [DossierFormat, ...DossierFormat[]]), sha256: sha256("shown.files.sha256") }))
        .max(DOSSIER_FORMATS.length)
        .refine((files) => new Set(files.map((f) => f.format)).size === files.length, "shown.files must name each format at most once")
        .optional(),
    })
    .optional(),
});

/**
 * What differs between the dossier generated now and the one the publisher says they were shown, in words; empty
 * when nothing does. The canonical hash covers the charter only: the stamp also depends on the Fineness Check (the
 * snapshots, the amendments, the ledger) and the procedure also prints the routing in force, so both can change
 * while the hash stays the same.
 */
function staleParts(dossier: Dossier, shown: { stamp?: "draft" | "final"; files?: readonly { format: string; sha256: string }[] } | undefined): string[] {
  const parts: string[] = [];
  if (!shown) return parts;
  if (shown.stamp !== undefined && shown.stamp !== dossier.stamp) parts.push(`the stamp is now ${dossier.stamp === "final" ? "FINAL" : "DRAFT"}`);
  for (const expected of shown.files ?? []) {
    const file = dossier.files.find((f) => f.format === expected.format);
    if (!file || file.sha256 !== expected.sha256) parts.push(`the .${expected.format} file is generated differently now`);
  }
  return parts;
}

/**
 * POST /api/charter/dossier/publish { publishedBy, version?, canonicalSha256?, shown? } — record that a named person took
 * the three generated files of a charter version as its documents of record. The files are regenerated here, never
 * uploaded; one `charter.dossier.published` event is appended with the version, the canonical hash, the stamp and
 * each file's SHA-256 and byte count (no file content, no free text). Nothing else is written and the charter is
 * not changed. A draft (a Fineness check fails) can be published; the event says so.
 *
 * 409 when `canonicalSha256` is given and the stored charter no longer matches it (it changed since it was viewed),
 * and 409 when `shown: { stamp?, files?: [{ format, sha256 }] }` is given and the dossier generated now differs from
 * it. The canonical hash identifies the charter; the stamp and the procedure also depend on the Fineness Check and
 * the routing in force, so a caller that showed a person the stamp and the file hashes should send them: what is
 * recorded is then what that person saw, or nothing. `shown` is compared and discarded; a top-level `stamp` or
 * `manifest` is still rejected, and a request that states no expectation records whatever is generated now.
 */
export async function POST(req: Request): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const { publishedBy, version, canonicalSha256, shown } = await readJson(req, publishRequestSchema);
    const meridian = getMeridian();
    const inputs = await loadDossierInputs(meridian, version);
    const dossier = buildDossier(inputs.charter, inputs.context);
    if (canonicalSha256 !== undefined && canonicalSha256 !== dossier.canonicalSha256) {
      throw new ConflictError(`Charter version ${dossier.charterVersion} no longer matches the hash that was reviewed; reload the Dossier page and publish again`);
    }
    const stale = staleParts(dossier, shown);
    if (stale.length > 0) {
      throw new ConflictError(`The dossier for charter version ${dossier.charterVersion} is no longer the one that was reviewed (${stale.join("; ")}); reload the Dossier page and publish again`);
    }
    await meridian.recordDossierPublished(dossier.manifest, publishedBy);
    const failing = inputs.context.fineness.failed;
    return json(
      {
        manifest: dossier.manifest,
        message:
          `Dossier for charter v${dossier.charterVersion} recorded on the audit ledger as ${dossier.stamp === "final" ? "FINAL" : "DRAFT"} ` +
          `(${dossier.stamp === "final" ? "no Fineness check fails" : `${failing} Fineness ${failing === 1 ? "check fails" : "checks fail"}`}). The ledger holds the file hashes, not the files.`,
      },
      201,
    );
  } catch (err) {
    return handleError(err);
  }
}
