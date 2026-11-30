// Import the runtime first: it loads the agent registry, which must be the root of the agent import
// graph (see src/core/runtime.ts) before anything else from that graph is evaluated.
import { getMeridian } from "@/core/runtime";
import { uriComponent } from "@/insights/dossier";
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactElement } from "react";
import { ActionButton } from "@/components/ActionButton";
import { InsightsNav, SyntheticBanner } from "@/components/insights/frame";
import { AddSourceForm } from "@/components/insights/SourcebookPanel";
import { Badge, type BadgeTone, Card, EmptyState, PageHeader } from "@/components/ui";
import type { CharterAmendment, CharterControl, DraftRejection, DraftingRun, FindingKind, ProcessCharter, SourceDocument, SourceFinding, SourceKind, StepId } from "@/core/types";
import { MAX_SOURCE_TEXT_CHARS, MAX_SOURCE_TITLE_CHARS, SOURCE_KINDS } from "@/insights/sourcebook";
import { formatDateTime } from "@/lib/format";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Sourcebook" };

/**
 * Handle recorded for adding, drafting and filing from this page (POC: no per-user sign-in). It is deliberately not
 * the handle that decides amendments on the Process Charter page, so the ledger shows two different names.
 */
const SOURCEBOOK_HANDLE = "process.analyst";

const SOURCE_KIND_LABEL: Record<SourceKind, string> = {
  procedure: "Procedure",
  interview_notes: "Interview notes",
  policy_memo: "Policy memo",
  regulation_excerpt: "Regulation excerpt",
};

const FINDING_KIND_LABEL: Record<FindingKind, string> = { control: "Control", exception_path: "Exception path", open_question: "Open question" };
const FINDING_KIND_TONE: Record<FindingKind, BadgeTone> = { control: "accent", exception_path: "warning", open_question: "info" };

const CONTROL_KIND_LABEL: Record<CharterControl["kind"], string> = {
  precondition: "precondition",
  sla: "deadline",
  four_eyes: "four-eyes",
  evidence: "evidence",
  segregation_of_duties: "segregation of duties",
};

/** A Record, so a new rejection reason cannot be shown without a label. */
const REJECTION_LABEL: Record<DraftRejection, string> = {
  quote_not_found: "quote not found in source",
  ungrounded_number: "number not in quote",
  unsafe_text: "unsafe text",
  duplicate_in_run: "duplicate",
  over_limit: "over limit",
  invalid_step: "invalid step",
};
const REJECTION_ORDER = Object.keys(REJECTION_LABEL) as DraftRejection[];

const AMENDMENT_STATUS_TEXT: Record<CharterAmendment["status"], string> = {
  proposed: "proposed, awaiting a decision",
  accepted: "accepted",
  rejected: "rejected",
};

const whole = new Intl.NumberFormat("en-US");
const plural = (n: number, one: string, many: string) => `${whole.format(n)} ${n === 1 ? one : many}`;
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const draftEndpoint = (sourceId: string) => `/api/sourcebook/sources/${encodeURIComponent(sourceId)}/draft`;
const fileEndpoint = (runId: string, findingId: string) => `/api/sourcebook/drafts/${encodeURIComponent(runId)}/findings/${encodeURIComponent(findingId)}/file`;
const amendmentHref = (id: string) => `/charter#proposal-${uriComponent(id)}`;
const anchor = (prefix: string, id: string) => `${prefix}-${id.replace(/[^A-Za-z0-9_-]/g, "-")}`;

function SourcebookStyles(): ReactElement {
  return (
    <style href="meridian-insights-sourcebook" precedence="default">
      {SOURCEBOOK_CSS}
    </style>
  );
}

// The source table scrolls sideways on a narrow screen: the same rule as the shared ins-scroll (InsightStyles), kept in this
// page's own sheet so the page ships one stylesheet whether or not the cohort banner renders.
const SOURCEBOOK_CSS = `
.sb-scroll { position: relative; container-type: inline-size; }
.sb-scroll > table > caption { position: sticky; left: 0; max-width: 100cqi; box-sizing: border-box; }
.sb-caveats { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 5px; max-width: 100ch; line-height: 1.5; }
.sb-sub { display: block; font-size: 0.78rem; font-weight: 400; color: var(--text-muted); }
.sb-title { font-size: 0.86rem; font-weight: 600; color: var(--heading); overflow-wrap: anywhere; }
.sb-nowrap { white-space: nowrap; }
.sb-table tbody th { font-weight: 600; color: var(--heading); min-width: 170px; }
.sb-run-cell { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; }
.sb-table tbody tr:nth-child(even) th { background: color-mix(in srgb, var(--panel-2) 55%, transparent); }
.sb-table tbody tr:hover th { background: var(--accent-soft); }
.sb-table tbody tr:last-child th { border-bottom: 0; }
.sb-run-head { margin: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
.sb-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(128px, 1fr)); gap: 8px 12px; margin: 0; }
.sb-facts > div { min-width: 0; display: flex; flex-direction: column; justify-content: space-between; padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--panel-2); }
.sb-facts dt.section-title { margin: 0 0 2px; }
.sb-facts dd { margin: 0; font-size: 0.95rem; font-weight: 600; color: var(--heading); font-variant-numeric: tabular-nums; }
.sb-step { margin: 0; display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; font-size: 0.9rem; font-weight: 650; color: var(--heading); }
.sb-step .mono { font-weight: 400; color: var(--text-muted); font-size: 0.78rem; }
.sb-findings { list-style: none; margin: 6px 0 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.sb-finding { padding: 10px 12px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--panel); display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.sb-finding-head { margin: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
.sb-statement { margin: 0; color: var(--text); line-height: 1.5; overflow-wrap: anywhere; }
.sb-quote { margin: 0; padding: 6px 10px; border-left: 3px solid var(--accent-line); background: var(--panel-2); border-radius: 0 var(--radius) var(--radius) 0; font-size: 0.8125rem; line-height: 1.5; }
.sb-quote p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.sb-quote footer { margin-top: 3px; font-size: 0.74rem; color: var(--text-muted); }
.sb-hint { margin: 0; font-size: 0.78rem; color: var(--text-muted); max-width: 96ch; }
.sb-rejected { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px 12px; margin: 0; }
@media (max-width: 640px) { .sb-rejected { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.sb-rejected > div { display: flex; justify-content: space-between; gap: 10px; padding: 5px 9px; border: 1px solid var(--border); border-radius: var(--radius); font-size: 0.8125rem; }
.sb-rejected dt { color: var(--text-muted); }
.sb-rejected dd { margin: 0; font-weight: 650; font-variant-numeric: tabular-nums; color: var(--text-muted); }
.sb-rejected .sb-hit dt { color: var(--text); }
.sb-rejected .sb-hit dd { color: var(--danger); }
.sb-notes { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 3px; font-size: 0.8125rem; color: var(--text-muted); max-width: 100ch; }
.sb-textarea { min-height: 220px; font-family: var(--font-mono, ui-monospace, monospace); font-size: 0.8125rem; }
.sb-over { color: var(--danger); font-weight: 650; }
`;

/* ───────────────────────────── Source list ───────────────────────────── */

function SourceTable({ sources, latest, runCounts }: { sources: SourceDocument[]; latest: Map<string, DraftingRun>; runCounts: Map<string, number> }): ReactElement {
  return (
    <div className="table-wrap sb-scroll">
      <table className="table sb-table">
        <caption>
          {plural(sources.length, "source document", "source documents")}, oldest first. The fingerprint is the first 12 hex characters of the SHA-256 of the stored text.
        </caption>
        <thead>
          <tr>
            <th scope="col">Source</th>
            <th scope="col">Kind</th>
            <th scope="col" className="num">
              Characters
            </th>
            <th scope="col">SHA-256</th>
            <th scope="col">Origin</th>
            <th scope="col">Added</th>
            <th scope="col">Latest run</th>
          </tr>
        </thead>
        <tbody>
          {sources.map((source) => {
            const run = latest.get(source.id);
            const runs = runCounts.get(source.id) ?? 0;
            return (
              <tr key={source.id}>
                <th scope="row">
                  <span className="mono sb-nowrap">{source.id}</span>
                  <span className="sb-sub sb-title">{source.title}</span>
                </th>
                <td>{SOURCE_KIND_LABEL[source.kind] ?? String(source.kind)}</td>
                <td className="num">{whole.format(count(source.chars))}</td>
                <td>
                  <code className="mono sb-nowrap" title={source.sha256}>
                    {String(source.sha256).slice(0, 12)}
                  </code>
                </td>
                <td>{source.synthetic ? <Badge tone="warning" title="Written for this repository; not a real procedure">Synthetic</Badge> : <Badge title="Pasted by a user">Pasted</Badge>}</td>
                <td>
                  <span className="mono sb-nowrap">{source.addedBy}</span>
                  <span className="sb-sub">
                    <time dateTime={source.addedAt}>{formatDateTime(source.addedAt)}</time>
                  </span>
                </td>
                <td>
                  <div className="sb-run-cell">
                    {run ? (
                      <span>
                        <Link href={`#${anchor("draft", source.id)}`} className="mono sb-nowrap">
                          {run.id}
                        </Link>
                        <span className="sb-sub">
                          {plural(run.findings.length, "finding", "findings")} kept{runs > 1 ? `, ${plural(runs, "run", "runs")} on file` : ""}
                        </span>
                      </span>
                    ) : (
                      <span className="muted">Not drafted yet</span>
                    )}
                    <ActionButton
                      endpoint={draftEndpoint(source.id)}
                      body={{ requestedBy: SOURCEBOOK_HANDLE }}
                      label={run ? "Draft again" : "Draft findings"}
                      pendingLabel="Drafting…"
                      variant="secondary"
                      size="sm"
                    />
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/* ───────────────────────────── One finding ───────────────────────────── */

function FindingStatus({ finding, amendment }: { finding: SourceFinding; amendment: CharterAmendment | undefined }): ReactElement {
  if (finding.status === "already_covered") {
    return (
      <Badge keepCase title="Near-identical wording to a control the charter already declares">
        already covered by {finding.coveredBy ?? "an existing control"}
      </Badge>
    );
  }
  if (finding.status === "filed") {
    return (
      <>
        <Badge tone="success" keepCase>
          filed as {finding.amendmentId ?? "an amendment"}
        </Badge>
        {finding.amendmentId && (
          <Link href={amendmentHref(finding.amendmentId)} className="small">
            {amendment ? `${AMENDMENT_STATUS_TEXT[amendment.status] ?? amendment.status}${amendment.resolvedBy ? ` by ${amendment.resolvedBy}` : ""}` : "open on the Process Charter page"}
          </Link>
        )}
      </>
    );
  }
  return (
    <Badge tone="info" title="Not in the charter and not filed">
      New
    </Badge>
  );
}

function FindingItem({ run, source, finding, amendment }: { run: DraftingRun; source: SourceDocument; finding: SourceFinding; amendment: CharterAmendment | undefined }): ReactElement {
  const fileable = finding.kind === "control" && finding.status === "new";
  const uncitedDeadline = fileable && finding.controlKind === "sla" && !finding.regulatoryRef;
  return (
    <li className="sb-finding" id={anchor("finding", `${run.id}-${finding.id}`)}>
      <p className="sb-finding-head">
        <span className="mono">{finding.id}</span>
        <Badge tone={FINDING_KIND_TONE[finding.kind] ?? "neutral"}>{FINDING_KIND_LABEL[finding.kind] ?? String(finding.kind)}</Badge>
        {finding.kind === "control" && finding.controlKind && <Badge>{CONTROL_KIND_LABEL[finding.controlKind] ?? String(finding.controlKind)}</Badge>}
        <FindingStatus finding={finding} amendment={amendment} />
        {finding.regulatoryRef && (
          <Badge tone="neutral" keepCase title="Attached by code because the quotation cites this entry of the regulatory registry; never taken from the model">
            {finding.regulatoryRef}
          </Badge>
        )}
      </p>
      <p className="sb-statement">{finding.statement}</p>
      <blockquote className="sb-quote">
        <p>{finding.quote}</p>
        <footer>
          Quoted from <span className="mono">{source.id}</span>, characters <span className="tabular">{count(finding.start)}</span>–<span className="tabular">{count(finding.end)}</span>. Found in the
          document by code.
        </footer>
      </blockquote>
      {uncitedDeadline && <p className="sb-hint">A deadline with no entry of the regulatory registry behind it: a company deadline. If accepted, the Fineness Check reports a deadline control without a registry reference.</p>}
      {finding.kind !== "control" && <p className="sb-hint">Shown for the reader. Only a control finding can be filed as an amendment.</p>}
      {fileable && (
        <div className="row row-tight">
          <ActionButton
            endpoint={fileEndpoint(run.id, finding.id)}
            body={{ proposedBy: SOURCEBOOK_HANDLE }}
            label="File as amendment"
            pendingLabel="Filing…"
            variant="secondary"
            size="sm"
            confirm="File this finding as a proposed charter amendment? Nothing changes until someone accepts it on the Process Charter page, and an accepted control is declared only."
          />
        </div>
      )}
    </li>
  );
}

/* ───────────────────────────── One drafting run ───────────────────────────── */

function RejectedSummary({ run }: { run: DraftingRun }): ReactElement {
  const byReason = new Map((Array.isArray(run.rejected) ? run.rejected : []).map((r) => [r.reason, count(r.count)]));
  const total = [...byReason.values()].reduce((sum, n) => sum + n, 0);
  return (
    <div className="stack-xs">
      <h3 className="section-title">Rejected by the checks</h3>
      <p className="sb-hint">
        {total === 0
          ? "No drafted entry was rejected in this run."
          : `${plural(total, "drafted entry was", "drafted entries were")} rejected and ${total === 1 ? "is" : "are"} not shown. Each is counted under the first check it failed.`}
      </p>
      <dl className="sb-rejected">
        {REJECTION_ORDER.map((reason) => {
          const n = byReason.get(reason) ?? 0;
          return (
            <div key={reason} className={n > 0 ? "sb-hit" : undefined}>
              <dt>{REJECTION_LABEL[reason]}</dt>
              <dd>{whole.format(n)}</dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}

function DraftingRunCard({
  source,
  run,
  earlier,
  charter,
  amendments,
}: {
  source: SourceDocument;
  run: DraftingRun;
  earlier: number;
  charter: ProcessCharter;
  amendments: Map<string, CharterAmendment>;
}): ReactElement {
  const findings = Array.isArray(run.findings) ? run.findings : [];
  const groups: { key: string; label: string; step: StepId | null; findings: SourceFinding[] }[] = charter.nodes
    .map((node) => ({ key: node.id, label: node.label, step: node.id as StepId | null, findings: findings.filter((f) => f.step === node.id) }))
    .filter((g) => g.findings.length > 0);
  const known = new Set(charter.nodes.map((n) => n.id as string));
  const stepless = findings.filter((f) => f.step === null || !known.has(f.step));
  if (stepless.length > 0) groups.push({ key: "none", label: "No charter step", step: null, findings: stepless });

  const n = (test: (f: SourceFinding) => boolean) => findings.filter(test).length;
  const simulated = run.mode !== "llm";
  const stale = run.charterVersion !== charter.version;
  const changed = run.sourceSha256 !== source.sha256;

  return (
    <Card
      id={anchor("draft", source.id)}
      title={
        <>
          Latest drafting run for <span className="mono">{source.id}</span>
        </>
      }
      subtitle={source.title}
    >
      <div className="stack-sm">
        <p className="sb-run-head">
          <span className="mono">{run.id}</span>
          <Badge tone={simulated ? "neutral" : "accent"} keepCase title={simulated ? "Drafted by fixed patterns, not by a model. Recall is limited." : "Drafted by the configured model"}>
            {simulated ? "simulated (rule-based extractor)" : "llm"}
          </Badge>
          <Badge keepCase>charter v{run.charterVersion}</Badge>
          <span className="small muted">
            requested by <span className="mono">{run.requestedBy}</span>, <time dateTime={run.at}>{formatDateTime(run.at)}</time>
            {earlier > 0 ? `; ${plural(earlier, "earlier run", "earlier runs")} on file` : ""}
          </span>
        </p>

        {run.injectionSuspected && (
          <p className="callout callout-warning" role="note">
            <strong>Injection suspected.</strong> This document contains text that reads like instructions to a model. It was treated as data: drafting still ran, and nothing a document says can
            do more than produce findings that pass the checks below. Read the findings with that in mind.
          </p>
        )}
        {stale && (
          <p className="callout callout-info" role="note">
            Drafted against charter v{run.charterVersion}; the active charter is v{charter.version}. &ldquo;New&rdquo; and &ldquo;already covered&rdquo; were decided then. Draft again to compare
            with the controls in force now; filing re-checks against the active charter either way.
          </p>
        )}
        {changed && (
          <p className="callout callout-danger" role="note">
            The stored document no longer matches the hash this run was drafted from. A finding of this run cannot be filed; draft again.
          </p>
        )}

        <dl className="sb-facts">
          <div>
            <dt className="section-title">Findings kept</dt>
            <dd>{whole.format(findings.length)}</dd>
          </div>
          <div>
            <dt className="section-title">New</dt>
            <dd>{whole.format(n((f) => f.status === "new"))}</dd>
          </div>
          <div>
            <dt className="section-title">Already covered</dt>
            <dd>{whole.format(n((f) => f.status === "already_covered"))}</dd>
          </div>
          <div>
            <dt className="section-title">Filed</dt>
            <dd>{whole.format(n((f) => f.status === "filed"))}</dd>
          </div>
          <div>
            <dt className="section-title">Controls</dt>
            <dd>{whole.format(n((f) => f.kind === "control"))}</dd>
          </div>
          <div>
            <dt className="section-title">Exception paths</dt>
            <dd>{whole.format(n((f) => f.kind === "exception_path"))}</dd>
          </div>
          <div>
            <dt className="section-title">Open questions</dt>
            <dd>{whole.format(n((f) => f.kind === "open_question"))}</dd>
          </div>
        </dl>

        {groups.length === 0 ? (
          <p className="small muted">No finding was kept from this document. That can mean it states no obligations in a form the drafter recognises; it is not evidence that it contains none.</p>
        ) : (
          groups.map((group) => (
            <section key={group.key} aria-label={`Findings for ${group.label}`}>
              <h3 className="sb-step">
                {group.label}
                {group.step && <span className="mono">{group.step}</span>}
                <span className="small muted">{plural(group.findings.length, "finding", "findings")}</span>
              </h3>
              <ul className="sb-findings">
                {group.findings.map((finding) => (
                  <FindingItem key={finding.id} run={run} source={source} finding={finding} amendment={finding.amendmentId ? amendments.get(finding.amendmentId) : undefined} />
                ))}
              </ul>
            </section>
          ))
        )}

        <RejectedSummary run={run} />

        {Array.isArray(run.notes) && run.notes.length > 0 && (
          <div className="stack-xs">
            <h3 className="section-title">Notes on this run</h3>
            <ul className="sb-notes">
              {run.notes.map((note, i) => (
                <li key={i}>{note}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Card>
  );
}

/* ───────────────────────────── Page ───────────────────────────── */

/**
 * /insights/sourcebook — Sourcebook: pasted documents as evidence, findings drafted from them by one audited task
 * and verified in code, and a button that files one control finding as a PROPOSED charter amendment. Nothing on this
 * page changes the charter: an amendment is accepted or rejected by a person on the Process Charter page.
 */
export default async function SourcebookPage() {
  const svc = getMeridian();
  const [sources, runs, charter, cohort, amendmentList] = await Promise.all([svc.listSources(), svc.listDraftingRuns(), svc.getCharter(), svc.cohortStatus(), svc.listAmendments()]);

  // Runs arrive newest first: the first one seen for a source is its latest.
  const latest = new Map<string, DraftingRun>();
  const runCounts = new Map<string, number>();
  for (const run of runs) {
    if (!latest.has(run.sourceId)) latest.set(run.sourceId, run);
    runCounts.set(run.sourceId, (runCounts.get(run.sourceId) ?? 0) + 1);
  }
  const amendments = new Map(amendmentList.map((a) => [a.id, a] as const));
  const drafted = sources.filter((s) => latest.has(s.id));

  return (
    <div className="stack">
      <SourcebookStyles />
      <PageHeader
        eyebrow="Governance · Process Insights"
        title="Sourcebook"
        subtitle="Paste a procedure memo or interview notes. One audited task drafts findings from the text, code checks each finding against the document, and a person files a finding as a proposed charter amendment."
        actions={
          <span className="row row-tight">
            <Badge tone="accent" keepCase>
              v{charter.version}
            </Badge>
            <span className="small muted">active charter</span>
          </span>
        }
      />

      <InsightsNav active="sourcebook" />

      <SyntheticBanner cohort={cohort} />

      <div className="callout callout-info" role="note">
        <p className="callout-title">What a finding is, and what it is not</p>
        <ul className="sb-caveats">
          <li>
            <strong>A finding is a draft.</strong> Drafting changes nothing. Nothing in the charter changes until a person files a finding as an amendment <em>and</em> a person accepts that
            amendment on the <Link href="/charter#proposals-title">Process Charter page</Link>. Actions on this page are recorded as <span className="mono">{SOURCEBOOK_HANDLE}</span>; the POC has no
            per-user sign-in.
          </li>
          <li>
            <strong>A verified quotation proves the sentence is in the document, not that the document is right.</strong> Code checks that the quoted text occurs in the stored document and that
            every number in a statement is in its quotation. It does not check that the statement follows from the quotation; the two are shown together so a person can.
          </li>
          <li>
            <strong>A control accepted from the Sourcebook is declared only.</strong> It becomes text in the charter. No evaluator checks claims against it until someone writes one, and it never
            moves a routing threshold: a finding can only become an added control.
          </li>
          <li>
            <strong>Without a model, the drafter is a rule-based extractor with limited recall.</strong> It keeps sentences that match fixed patterns (must, shall, never, only after, within N
            days, if, unless, a question mark) and copies them; anything phrased differently is missed, and a sentence about two steps is assigned to one. Every such run is labelled{" "}
            <span className="mono">simulated (rule-based extractor)</span>.
          </li>
          <li>
            <strong>The checks are conservative.</strong> &ldquo;Already covered&rdquo; catches near-identical wording only, so a reworded duplicate shows as new. The text screen was written for
            letters to claimants and also rejects ordinary procedure wording about payee changes, fees or routing terms; those sentences are counted as unsafe text and cannot be filed from this page.
          </li>
          <li>
            <strong>Text is pasted.</strong> There is no interview agent, no screen recording and no file upload. A regulatory reference is attached only when the quotation itself cites an entry
            of the regulatory registry; it is never taken from the model.
          </li>
        </ul>
      </div>

      <Card
        id="sources"
        title="Source documents"
        subtitle="Each document is stored as pasted, with a SHA-256 of its text. The audit ledger records the id, the hash and the size, never the text."
        actions={
          <ActionButton endpoint="/api/sourcebook/samples" body={{ addedBy: SOURCEBOOK_HANDLE }} label="Load sample sources" pendingLabel="Loading…" variant="secondary" size="sm" />
        }
      >
        {sources.length === 0 ? (
          <EmptyState title="No source documents yet">
            <p>Load the two synthetic sample documents, or paste a document below. The samples are written for this repository as the practice of a fictional claims desk.</p>
          </EmptyState>
        ) : (
          <SourceTable sources={sources} latest={latest} runCounts={runCounts} />
        )}
      </Card>

      <Card id="add-source" title="Add source" subtitle={`A title, a kind and the text, up to ${whole.format(MAX_SOURCE_TEXT_CHARS)} characters. Adding a document drafts nothing.`}>
        <AddSourceForm addedBy={SOURCEBOOK_HANDLE} kinds={SOURCE_KINDS.map((value) => ({ value, label: SOURCE_KIND_LABEL[value] }))} maxTitleChars={MAX_SOURCE_TITLE_CHARS} maxTextChars={MAX_SOURCE_TEXT_CHARS} />
      </Card>

      {drafted.map((source) => {
        const run = latest.get(source.id);
        return run ? <DraftingRunCard key={source.id} source={source} run={run} earlier={(runCounts.get(source.id) ?? 1) - 1} charter={charter} amendments={amendments} /> : null;
      })}

      {sources.length > 0 && drafted.length === 0 && (
        <p className="small muted">No document has been drafted from yet. Use &ldquo;Draft findings&rdquo; on a source above; the result appears here.</p>
      )}
    </div>
  );
}
