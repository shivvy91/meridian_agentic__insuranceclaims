import { z } from "zod";
import { handleError, json, readJson, requireAdmin } from "@/app/api/_lib/http";
// Runtime before anything else from the agent graph (the dossier modules import the charter module).
import { getMeridian } from "@/core/runtime";
import { ConflictError } from "@/core/errors";
import { buildDossier, loadDossierInputs } from "@/insights/dossier";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const publishRequestSchema = z.strictObject({
  publishedBy: z.string({ error: "publishedBy is required" }).trim().min(1, "publishedBy is required").max(120),
  version: z.string().trim().min(1).max(32).optional(),
  /** The canonical hash the publisher was shown; when given, publishing is refused if the charter no longer matches it. */
  canonicalSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/, "canonicalSha256 must be a lowercase hex SHA-256")
    .optional(),
});

/**
 * POST /api/charter/dossier/publish { publishedBy, version?, canonicalSha256? } — record that a named person took
 * the three generated files of a charter version as its documents of record. The files are regenerated here, never
 * uploaded; one `charter.dossier.published` event is appended with the version, the canonical hash, the stamp and
 * each file's SHA-256 and byte count (no file content, no free text). Nothing else is written and the charter is
 * not changed. A draft (a Fineness check fails) can be published; the event says so.
 *
 * 409 when `canonicalSha256` is given and the stored charter no longer matches it (it changed since it was viewed).
 */
export async function POST(req: Request): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    const { publishedBy, version, canonicalSha256 } = await readJson(req, publishRequestSchema);
    const meridian = getMeridian();
    const inputs = await loadDossierInputs(meridian, version);
    const dossier = buildDossier(inputs.charter, inputs.context);
    if (canonicalSha256 !== undefined && canonicalSha256 !== dossier.canonicalSha256) {
      throw new ConflictError(`Charter version ${dossier.charterVersion} no longer matches the hash that was reviewed; reload the Dossier page and publish again`);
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
