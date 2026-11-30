import { handleError, json } from "@/app/api/_lib/http";
// Runtime before anything else from the agent graph (the dossier modules import the charter module).
import { getMeridian } from "@/core/runtime";
import { loadDossierInputs } from "@/insights/dossier";
import { FINENESS_QUESTIONS } from "@/insights/fineness";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/charter/fineness[?version=] — the Fineness Check for the active charter, or for one version's snapshot:
 * every check with its status (pass | warn | fail), the subjects it points at and a sentence of detail, plus the
 * counts of failed and warned checks and the draft / final stamp. There is no score. Passing means the charter is
 * well-formed, not that it is correct. The integrity checks compare the active document with its version snapshot
 * and with the ledger; for an older version they do not apply and say so. Unknown version: 404.
 */
export async function GET(req: Request): Promise<Response> {
  try {
    const version = new URL(req.url).searchParams.get("version");
    const inputs = await loadDossierInputs(getMeridian(), version);
    return json({ activeVersion: inputs.activeVersion, isActive: inputs.isActive, report: inputs.context.fineness, questions: FINENESS_QUESTIONS });
  } catch (err) {
    return handleError(err);
  }
}
