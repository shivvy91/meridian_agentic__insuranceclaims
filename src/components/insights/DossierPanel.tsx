/**
 * Charter Dossier — the panel for one charter version (WP6, server components; the only client code is the shared
 * ActionButton).
 *
 * DossierPanel shows the stamp, the canonical hash, the three generated files with their hashes and download links,
 * the version picker, the publish control and the publication record read back from the ledger.
 * ProcedurePreview shows the Markdown procedure as source text: nothing in it is rendered as markup, so charter text
 * cannot become live HTML on this page.
 *
 * Everything shown is regenerated from the store on each request. The files are never stored; publishing records
 * their hashes on the audit ledger and nothing else.
 */
import Link from "next/link";
import type { ReactElement, ReactNode } from "react";
import { ActionButton } from "@/components/ActionButton";
import { Badge } from "@/components/ui";
import type { FinenessReport } from "@/core/types";
import { DOSSIER_FORMAT_LABEL, uriComponent, type Dossier } from "@/insights/dossier";
import { GENERATED_NOTE } from "@/insights/dossier/canonical";
import type { DossierPublication, PublicationStanding } from "@/insights/dossier/publish";
import { formatDateTime } from "@/lib/format";
import { DossierStamp } from "./FinenessCard";
import { InsightStyles } from "./InsightStyles";

/** Handle recorded as the publisher from this page (POC: no per-user auth; the same handle resolves amendments). */
export const DOSSIER_PUBLISHER = "governance.lead";

const DOSSIER_CSS = `
.dz-panel { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.dz-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px 12px; margin: 0; }
.dz-facts > div { min-width: 0; padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--panel-2); }
.dz-facts > div.dz-wide { grid-column: 1 / -1; }
.dz-facts dt.section-title { margin: 0 0 2px; }
.dz-facts dd { margin: 0; font-size: 0.875rem; overflow-wrap: anywhere; }
.dz-hash { font-family: var(--font-mono); font-size: 0.8125rem; overflow-wrap: anywhere; word-break: break-all; }
.dz-versions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
.dz-versions .section-title { margin: 0 4px 0 0; }
.dz-table tbody th { font-weight: 600; color: var(--heading); }
.dz-table .dz-filename { overflow-wrap: break-word; min-width: 17ch; }
.dz-keepcase { text-transform: none; letter-spacing: 0.02em; }
.dz-table tbody tr:nth-child(even) th { background: color-mix(in srgb, var(--panel-2) 55%, transparent); }
.dz-table tbody tr:hover th { background: var(--accent-soft); }
.dz-table tbody tr:last-child th { border-bottom: 0; }
.dz-publish { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; }
.dz-publish-note { margin: 0; flex: 1 1 320px; font-size: 0.8125rem; color: var(--text-muted); max-width: 84ch; }
.dz-record { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; font-size: 0.8125rem; }
.dz-record li { padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--radius); display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; overflow-wrap: anywhere; }
.dz-preview { max-height: 560px; white-space: pre-wrap; overflow-wrap: anywhere; }
.dz-preview:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.dz-limits { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 6px; font-size: 0.875rem; max-width: 100ch; }
`;

export function DossierStyles(): ReactElement {
  return (
    <>
      <style href="meridian-insights-dossier" precedence="default">
        {DOSSIER_CSS}
      </style>
      <InsightStyles />
    </>
  );
}

const bytes = new Intl.NumberFormat("en-US");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Path of the Dossier page for a version (the active version needs no parameter). */
export function dossierHref(version: string, activeVersion: string): string {
  return version === activeVersion ? "/insights/dossier" : `/insights/dossier?version=${uriComponent(version)}`;
}

function Fact(props: { label: string; wide?: boolean; children: ReactNode }): ReactElement {
  return (
    <div className={props.wide ? "dz-wide" : undefined}>
      <dt className="section-title">{props.label}</dt>
      <dd>{props.children}</dd>
    </div>
  );
}

const STANDING: Readonly<Record<PublicationStanding, { label: string; tone: "success" | "info" | "danger"; text: string }>> = {
  identical: { label: "Matches", tone: "success", text: "The hashes recorded are the hashes of the files generated now." },
  same_charter: {
    label: "Same charter, files differ",
    tone: "info",
    text: "The canonical hash is unchanged, so the charter content is the same. A generated file differs because what it prints beside the charter has changed: the routing in force, the Fineness results, whether this version is active, or the generator itself.",
  },
  different_charter: {
    label: "Charter differs",
    tone: "danger",
    text: "The canonical hash recorded is not the hash of the stored document for this version: the document has changed since it was published.",
  },
};

export interface DossierPublicationView extends DossierPublication {
  standing: PublicationStanding;
}

export function DossierPanel({
  dossier,
  fineness,
  versions,
  activeVersion,
  isActive,
  publications,
}: {
  dossier: Dossier;
  fineness: FinenessReport;
  /** Selectable versions, oldest first. */
  versions: readonly string[];
  activeVersion: string;
  isActive: boolean;
  /** Publication events for this version, newest first, each compared with the files generated now. */
  publications: readonly DossierPublicationView[];
}): ReactElement {
  const version = dossier.charterVersion;
  const exportHref = (format: string) => `/api/charter/export?format=${format}&version=${uriComponent(version)}`;

  return (
    <div className="dz-panel">
      <DossierStyles />

      <nav className="dz-versions" aria-label="Charter version">
        <span className="section-title">Version</span>
        {versions.map((v) => (
          <Link key={v} href={dossierHref(v, activeVersion)} className="pill badge-keepcase" aria-current={v === version ? "page" : undefined}>
            v{v}
            {v === activeVersion ? " · active" : ""}
          </Link>
        ))}
      </nav>

      <dl className="dz-facts">
        <Fact label="Charter version">
          <Badge tone="accent" keepCase>
            v{version}
          </Badge>{" "}
          {isActive ? "the active charter" : `a past version, read from its snapshot (the active charter is v${activeVersion})`}
        </Fact>
        <Fact label="Stamp">
          <DossierStamp report={fineness} />
        </Fact>
        <Fact label="Canonical SHA-256" wide>
          <span className="dz-hash">{dossier.canonicalSha256}</span>
          <span className="small muted"> · the hash of the charter content in canonical JSON (sorted keys, no whitespace). It identifies the content; it is not a signature.</span>
        </Fact>
      </dl>

      <div className="table-wrap ins-scroll">
        <table className="table dz-table">
          <caption>
            The three files generated from charter v{version}. Each opens with the version, the canonical hash and the line &ldquo;{GENERATED_NOTE}&rdquo;
          </caption>
          <thead>
            <tr>
              <th scope="col">File</th>
              <th scope="col">Name</th>
              <th scope="col" className="num">
                Size
              </th>
              <th scope="col">SHA-256 of the file</th>
              <th scope="col">Download</th>
            </tr>
          </thead>
          <tbody>
            {dossier.files.map((file) => (
              <tr key={file.format}>
                <th scope="row">{DOSSIER_FORMAT_LABEL[file.format]}</th>
                <td className="mono dz-filename">{file.filename}</td>
                <td className="num">{bytes.format(file.bytes)} bytes</td>
                <td>
                  <span className="dz-hash">{file.sha256}</span>
                </td>
                <td>
                  <a className="btn btn-secondary btn-sm" href={exportHref(file.format)} download={file.filename}>
                    Download .{file.format}
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="dz-publish">
        <ActionButton
          endpoint="/api/charter/dossier/publish"
          body={{
            publishedBy: DOSSIER_PUBLISHER,
            version,
            canonicalSha256: dossier.canonicalSha256,
            // What this page showed: the server refuses (409) if the stamp or any file differs by the time of the click.
            shown: { stamp: dossier.stamp, files: dossier.files.map((f) => ({ format: f.format, sha256: f.sha256 })) },
          }}
          label={dossier.stamp === "final" ? "Publish this dossier" : "Publish this draft"}
          pendingLabel="Recording…"
          variant={dossier.stamp === "final" ? "primary" : "secondary"}
          size="sm"
          confirm={
            dossier.stamp === "final"
              ? `Record the dossier for charter v${version} as published? One event with the three file hashes is appended to the audit ledger.`
              : `This dossier is stamped DRAFT because a Fineness check fails. Record it as a published draft anyway? One event with the three file hashes is appended to the audit ledger.`
          }
        />
        <p className="dz-publish-note">
          Publishing appends one <code className="mono">charter.dossier.published</code> event to the audit ledger with the version, the stamp and each file&rsquo;s hash and size, recorded
          as <span className="mono">{DOSSIER_PUBLISHER}</span>. No file is stored or sent anywhere, and the charter is not changed.
        </p>
      </div>

      <section aria-labelledby="dz-record-title" className="stack-xs">
        <h3 className="section-title" id="dz-record-title">
          Publication record for <span className="dz-keepcase">v{version}</span>
        </h3>
        {publications.length === 0 ? (
          <p className="small muted">No publication of this version is on the ledger.</p>
        ) : (
          <ul className="dz-record">
            {publications.map((p) => {
              const standing = STANDING[p.standing];
              return (
                <li key={p.seq}>
                  <span>
                    Ledger event <span className="mono">#{p.seq}</span>
                  </span>
                  {Number.isNaN(Date.parse(p.at)) ? <span className="muted">time not readable</span> : <time dateTime={new Date(p.at).toISOString()}>{formatDateTime(p.at)}</time>}
                  <span>
                    by <span className="mono">{p.publishedBy}</span>
                  </span>
                  <Badge tone={p.stamp === "final" ? "success" : "danger"}>{p.stamp === "final" ? "Final" : "Draft"}</Badge>
                  <Badge tone={standing.tone}>{standing.label}</Badge>
                  <span className="muted">{standing.text}</span>
                </li>
              );
            })}
          </ul>
        )}
        {publications.length > 0 && <p className="small muted">{plural(publications.length, "publication")} on the ledger for this version, newest first. The ledger holds hashes, not files.</p>}
      </section>
    </div>
  );
}

/** The Markdown procedure as source text in a scrollable block. Rendered as text only. */
export function ProcedurePreview({ markdown, filename }: { markdown: string; filename: string }): ReactElement {
  const lines = markdown.length === 0 ? 0 : markdown.trimEnd().split("\n").length;
  return (
    <div className="stack-sm">
      <DossierStyles />
      <p className="small muted">
        The Markdown source of <span className="mono">{filename}</span>, {plural(lines, "line")}, shown as text exactly as it downloads. It is not rendered: nothing in it becomes markup on
        this page.
      </p>
      {/* A scrollable region must be reachable by keyboard. */}
      <pre className="json-pre dz-preview" tabIndex={0} role="region" aria-label="Markdown source of the generated procedure">
        {markdown}
      </pre>
    </div>
  );
}

/** What the Dossier's files are and are not. Shown on the page whatever the stamp. */
export function DossierLimits(): ReactElement {
  return (
    <div className="callout callout-info" role="note">
      <DossierStyles />
      <p className="callout-title">What these files are, and what they are not</p>
      <ul className="dz-limits">
        <li>
          <strong>Generated; not legally reviewed.</strong> The procedure is rendered from the Process Charter by code and carries that banner. Deadlines come from the NAIC model text in the
          regulatory registry; the state profiles other than the model keep their <code className="mono">needs_legal_review</code> flag and are printed with it.
        </li>
        <li>
          <strong>Descriptive, not executable.</strong> Nothing runs from these files. The pipeline runs from code and reads the charter in the store; changing a downloaded file changes
          nothing. Change the charter through an amendment, then regenerate.
        </li>
        <li>
          <strong>The BPMN is structurally checked, not schema-validated.</strong> Tests check that ids are unique, every reference resolves and the element counts match the charter. The file
          has not been validated against the BPMN 2.0 schema; open it in a modeler before calling it interoperable.
        </li>
        <li>
          <strong>The BPMN flattens the review gate.</strong> A straight-through approval recorded by policy and a decision made by a person are one user task in the diagram.
        </li>
        <li>
          <strong>Declared-only controls are printed as such.</strong> Six baseline controls and every control added by an amendment have no evaluator. The procedure and the diagram label
          each control replayed or declared-only so the documents do not overstate what is enforced.
        </li>
        <li>
          <strong>A final stamp is about form.</strong> It means no Fineness check failed, not that the process is right.
        </li>
      </ul>
    </div>
  );
}
