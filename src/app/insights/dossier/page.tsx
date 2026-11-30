// Import the runtime first: it loads the agent registry, which must be the root of the agent import
// graph (see src/core/runtime.ts) before anything else from that graph is evaluated.
import { getMeridian } from "@/core/runtime";
import type { Metadata } from "next";
import { DossierLimits, DossierPanel, ProcedurePreview, type DossierPublicationView } from "@/components/insights/DossierPanel";
import { FinenessCard } from "@/components/insights/FinenessCard";
import { HallmarkList, StepWarrantsTable } from "@/components/insights/HallmarkList";
import { InsightsNav, SyntheticBanner } from "@/components/insights/frame";
import { Badge, Card, PageHeader } from "@/components/ui";
import { NotFoundError, ValidationError } from "@/core/errors";
import { buildDossier, loadDossierInputs, type DossierInputs } from "@/insights/dossier";
import { dossierPublications, publicationStanding } from "@/insights/dossier/publish";
import { isSyntheticClaim } from "@/insights/format";
import { stepWarrants } from "@/insights/warrants";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Charter Dossier" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const first = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);

/**
 * /insights/dossier[?version=] — the Charter Dossier for the active charter or one past version: the generated
 * procedure (Markdown), diagram (BPMN 2.0 XML) and canonical JSON with their hashes, the Fineness Check that stamps
 * them draft or final, the Hallmarks (provenance per control) and the Step Warrants. Everything is regenerated from
 * the store on each request, by code; no model is called. The only write is the publish button, which appends one
 * ledger event with the file hashes.
 */
export default async function CharterDossierPage({ searchParams }: { searchParams: SearchParams }) {
  const requested = first((await searchParams).version)?.trim() || undefined;

  const svc = getMeridian();
  let inputs: DossierInputs;
  let notFound: string | undefined;
  try {
    inputs = await loadDossierInputs(svc, requested);
  } catch (err) {
    // An unknown or malformed version falls back to the active charter, and the page says so.
    if (!(err instanceof NotFoundError) && !(err instanceof ValidationError)) throw err;
    notFound = requested;
    inputs = await loadDossierInputs(svc);
  }
  const [cohort, claims] = await Promise.all([svc.cohortStatus(), svc.listClaims()]);
  const liveClaims = claims.filter((c) => !isSyntheticClaim(c)).length;

  const { charter, context, isActive, activeVersion, versions } = inputs;
  const dossier = buildDossier(charter, context);
  const procedure = dossier.files.find((f) => f.format === "md");
  const publications: DossierPublicationView[] = dossierPublications(inputs.events, dossier.charterVersion).map((p) => ({ ...p, standing: publicationStanding(p, dossier.manifest) }));

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Governance · Process Insights"
        title="Charter Dossier"
        subtitle="The documents of a charter version, generated from the charter by code: a written procedure, a BPMN 2.0 diagram and the canonical JSON, with the checks that stamp them draft or final and the provenance of every control."
        actions={
          <span className="row row-tight">
            <Badge tone="accent" keepCase>
              v{activeVersion}
            </Badge>
            <span className="small muted">active charter</span>
          </span>
        }
      />

      <InsightsNav active="dossier" />

      <SyntheticBanner cohort={cohort} liveClaims={liveClaims} />

      {notFound !== undefined && (
        <p className="callout callout-warning" role="alert">
          Charter version <span className="mono">{notFound.slice(0, 40)}</span> was not found. Showing the active charter, v{activeVersion}, instead.
        </p>
      )}

      <Card
        id="dossier"
        title={`Dossier for charter v${dossier.charterVersion}`}
        subtitle="Regenerated on every load from the stored charter. The same charter version and context give the same bytes, so the hashes below can be compared with a publication on the ledger."
      >
        <DossierPanel dossier={dossier} fineness={context.fineness} versions={versions} activeVersion={activeVersion} isActive={isActive} publications={publications} />
      </Card>

      <DossierLimits />

      <FinenessCard report={context.fineness} isActive={isActive} />

      <Card id="hallmarks" title="Hallmarks" subtitle="Where each control came from, who verified it, what it cites and whether anything checks it. Read from version snapshots, the changelog and the amendment records.">
        <HallmarkList hallmarks={context.hallmarks} charter={charter} />
      </Card>

      <Card id="warrants" title="Step Warrants" subtitle="Who is entitled to decide each step. Derived from the charter and the code's wiring; not stored on the charter.">
        <StepWarrantsTable rows={stepWarrants(charter)} />
      </Card>

      {procedure && (
        <Card id="procedure" title="Procedure preview" subtitle="The generated Markdown procedure for this version.">
          <ProcedurePreview markdown={procedure.content} filename={procedure.filename} />
        </Card>
      )}
    </div>
  );
}
