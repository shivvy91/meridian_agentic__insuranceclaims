import { handleError } from "@/app/api/_lib/http";
// Runtime before anything else from the agent graph (the dossier modules import the charter module).
import { getMeridian } from "@/core/runtime";
import { buildDossier, loadDossierInputs, parseDossierFormat } from "@/insights/dossier";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/charter/export?format=md|bpmn|json[&version=] — one file of the Charter Dossier, as a download: the
 * Markdown procedure, the BPMN 2.0 XML or the canonical JSON, generated from the active charter or, with `version`,
 * from that version's snapshot. Generated on every request by code (no model call); the same charter version gives
 * the same bytes. `format` is validated before the store is read (400); an unknown version is 404.
 *
 * The response headers carry the canonical hash of the charter, the SHA-256 of this file and the draft / final
 * stamp, so a client can compare them with a `charter.dossier.published` ledger event without parsing the body.
 * The BPMN is structurally checked by tests, not validated against the BPMN schema.
 */
export async function GET(req: Request): Promise<Response> {
  try {
    const url = new URL(req.url);
    const format = parseDossierFormat(url.searchParams.get("format"));
    const inputs = await loadDossierInputs(getMeridian(), url.searchParams.get("version"));
    const dossier = buildDossier(inputs.charter, inputs.context);
    const file = dossier.files.find((f) => f.format === format);
    if (!file) throw new Error(`dossier has no ${format} file`);
    return new Response(file.content, {
      status: 200,
      headers: {
        "Content-Type": file.contentType,
        // The file name is built from a sanitised version string; charter text never reaches a header.
        "Content-Disposition": `attachment; filename="${file.filename}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "X-Meridian-Canonical-Sha256": dossier.canonicalSha256,
        "X-Meridian-File-Sha256": file.sha256,
        "X-Meridian-Dossier-Stamp": dossier.stamp,
      },
    });
  } catch (err) {
    return handleError(err);
  }
}
