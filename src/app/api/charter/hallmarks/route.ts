import { handleError, json } from "@/app/api/_lib/http";
// Runtime before anything else from the agent graph (the dossier modules import the charter module).
import { getMeridian } from "@/core/runtime";
import { loadDossierInputs } from "@/insights/dossier";
import { stepWarrants } from "@/insights/warrants";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/charter/hallmarks[?version=] — one provenance line per control of the active charter (or of one
 * version's snapshot): origin (baseline | amendment), the version that first carried the present wording, the
 * verifier (the person who accepted the amendment; null for a seeded baseline control, which is unattested), the
 * authority when the control cites an entry of the regulatory registry, the number of evidence claims, and whether
 * an evaluator replays the control (replayed | declared_only). Also returns the Step Warrants: the derived label per
 * step (rule_automated | agent | agent_under_gate | human) with the model tasks behind it. Unknown version: 404.
 *
 * A listed authority means the reference exists in the registry; it is not a legal verification of the control.
 */
export async function GET(req: Request): Promise<Response> {
  try {
    const version = new URL(req.url).searchParams.get("version");
    const inputs = await loadDossierInputs(getMeridian(), version);
    return json({
      charterVersion: String(inputs.charter.version),
      activeVersion: inputs.activeVersion,
      isActive: inputs.isActive,
      hallmarks: inputs.context.hallmarks,
      warrants: stepWarrants(inputs.charter),
    });
  } catch (err) {
    return handleError(err);
  }
}
