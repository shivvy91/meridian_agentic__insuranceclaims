/**
 * Fineness Check — the checklist card (WP6, server component).
 *
 * Lists every check of a FinenessReport in its group, with its result, the sentence the check produced and the
 * subjects it points at. There is no score and no pass rate: the card states which checks fail and which warn, and
 * the stamp rule (draft while any check fails; warnings do not block a final stamp).
 *
 * Each result carries a text label and a glyph; colour only reinforces it. All charter-derived text (subjects,
 * details) is rendered as text, never as markup.
 */
import type { ReactElement } from "react";
import { Badge, type BadgeTone, Card } from "@/components/ui";
import type { FinenessCheck, FinenessReport } from "@/core/types";
import { FINENESS_QUESTIONS, type FinenessCheckId } from "@/insights/fineness";
import { InsightStyles } from "./InsightStyles";

const FINENESS_CSS = `
.fc-table tbody th { font-weight: 400; min-width: 220px; max-width: 360px; }
.fc-table tbody tr:not(.fc-group):nth-child(even) th { background: color-mix(in srgb, var(--panel-2) 55%, transparent); }
.fc-table tbody tr:not(.fc-group):hover th { background: var(--accent-soft); }
.fc-table tbody tr:last-child th { border-bottom: 0; }
.fc-table tbody tr.fc-group th { padding: 7px 14px; background: var(--panel-2); border-top: 1px solid var(--border-strong); font-size: 0.8125rem; font-weight: 600; color: var(--heading); max-width: none; }
.fc-table tbody:first-of-type tr.fc-group th { border-top: 0; }
.fc-group-note { display: block; font-weight: 400; color: var(--text-muted); }
.fc-question { display: block; color: var(--heading); font-weight: 560; }
.fc-id { display: block; margin-top: 2px; color: var(--text-muted); }
.fc-table td.fc-result { white-space: nowrap; }
.table.fc-table tbody tr.fc-fail td, .table.fc-table tbody tr.fc-fail th { background: var(--danger-soft); }
.fc-table tbody tr.fc-warn td.fc-result, .fc-table tbody tr.fc-fail td.fc-result { font-weight: 600; }
.fc-subjects { margin: 6px 0 0; padding-left: 18px; display: flex; flex-direction: column; gap: 2px; font-size: 0.8125rem; overflow-wrap: anywhere; }
.fc-more > summary { cursor: pointer; margin-top: 6px; font-size: 0.8125rem; font-weight: 560; color: var(--accent); list-style-position: inside; }
.fc-more > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: var(--radius); }
.fc-stamp { margin: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
.fc-limits { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 6px; font-size: 0.875rem; max-width: 100ch; }
`;

export function FinenessStyles(): ReactElement {
  return (
    <>
      <style href="meridian-insights-fineness" precedence="default">
        {FINENESS_CSS}
      </style>
      <InsightStyles />
    </>
  );
}

const GROUPS: readonly { id: FinenessCheck["group"]; label: string; note: string }[] = [
  { id: "structure", label: "Structure", note: "Is the charter a connected flow with one start and one end?" },
  { id: "controls", label: "Controls", note: "Do the controls cite what they claim, and does the charter say which of them anything checks?" },
  { id: "provenance", label: "Provenance", note: "Is every statement real text, and can every change be traced to a person who accepted it?" },
  { id: "integrity", label: "Integrity", note: "Does the stored active document agree with its published snapshot and with the ledger?" },
];

const STATUS: Readonly<Record<FinenessCheck["status"], { label: string; glyph: string; tone: BadgeTone }>> = {
  pass: { label: "Pass", glyph: "✓", tone: "success" },
  warn: { label: "Warn", glyph: "!", tone: "warning" },
  fail: { label: "Fail", glyph: "✕", tone: "danger" },
};

/** Subjects listed before the rest fold into a disclosure (the report itself caps them at 50 per check). */
const MAX_SUBJECTS_INLINE = 12;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function FinenessStatus({ status }: { status: FinenessCheck["status"] }): ReactElement {
  const meta = STATUS[status] ?? STATUS.fail;
  return (
    <Badge tone={meta.tone}>
      <span aria-hidden="true">{meta.glyph}</span>
      {meta.label}
    </Badge>
  );
}

/** "DRAFT" or "FINAL", with the rule that produced it. */
export function DossierStamp({ report }: { report: Pick<FinenessReport, "stamp" | "failed" | "warned"> }): ReactElement {
  const final = report.stamp === "final";
  return (
    <span className="fc-stamp">
      <Badge tone={final ? "success" : "danger"}>{final ? "Final" : "Draft"}</Badge>
      <span className="small">
        {final
          ? `No check fails${report.warned > 0 ? `; ${plural(report.warned, "check")} ${report.warned === 1 ? "warns" : "warn"}` : ""}.`
          : `${plural(report.failed, "check")} ${report.failed === 1 ? "fails" : "fail"}${report.warned > 0 ? `; ${plural(report.warned, "check")} ${report.warned === 1 ? "warns" : "warn"}` : ""}.`}
      </span>
    </span>
  );
}

function Subjects({ subjects }: { subjects: readonly string[] }): ReactElement | null {
  if (subjects.length === 0) return null;
  const list = (
    <ul className="fc-subjects">
      {subjects.map((s, i) => (
        <li key={i}>{s}</li>
      ))}
    </ul>
  );
  if (subjects.length <= MAX_SUBJECTS_INLINE) return list;
  return (
    <details className="fc-more">
      <summary>{subjects.length} listed</summary>
      {list}
    </details>
  );
}

/**
 * The Fineness Check for one charter version. `isActive` says whether the charter assessed is the active document
 * (the integrity comparison applies only to it).
 */
export function FinenessCard({ report, isActive }: { report: FinenessReport; isActive: boolean }): ReactElement {
  const known = new Set<string>(GROUPS.map((g) => g.id));
  const groups = [
    ...GROUPS.map((g) => ({ ...g, checks: report.checks.filter((c) => c.group === g.id) })),
    // A group this card does not know is still shown, never dropped.
    { id: "other" as const, label: "Other", note: "", checks: report.checks.filter((c) => !known.has(c.group)) },
  ].filter((g) => g.checks.length > 0);

  return (
    <Card
      id="fineness"
      title="Fineness Check"
      subtitle="A well-formedness checklist for this charter version. Each check is listed with its result; there is no score."
      actions={<DossierStamp report={report} />}
    >
      <FinenessStyles />
      <div className="stack-sm">
        <div className="table-wrap ins-scroll">
          <table className="table fc-table">
            <caption>
              Fineness Check for charter v{report.charterVersion}: {plural(report.checks.length, "check")} in {plural(groups.length, "group")}, each with its result and what it found.
              {isActive ? " This is the active charter." : " This is a past version's snapshot, so the active-document comparison does not apply to it."}
            </caption>
            <thead>
              <tr>
                <th scope="col">Check</th>
                <th scope="col">Result</th>
                <th scope="col">What it found</th>
              </tr>
            </thead>
            {groups.map((group) => (
              <tbody key={group.id}>
                <tr className="fc-group">
                  <th colSpan={3} scope="rowgroup">
                    {group.label}
                    {group.note && <span className="fc-group-note">{group.note}</span>}
                  </th>
                </tr>
                {group.checks.map((check) => {
                  const question = Object.hasOwn(FINENESS_QUESTIONS, check.id) ? FINENESS_QUESTIONS[check.id as FinenessCheckId] : undefined;
                  return (
                    <tr key={check.id} className={`fc-${check.status}`}>
                      <th scope="row">
                        {question && <span className="fc-question">{question}</span>}
                        <code className="mono fc-id">{check.id}</code>
                      </th>
                      <td className="fc-result">
                        <FinenessStatus status={check.status} />
                      </td>
                      <td>
                        {check.detail}
                        <Subjects subjects={check.subjects} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            ))}
          </table>
        </div>

        <ul className="fc-limits">
          <li>
            <strong>Passing means well-formed, not correct.</strong> No check can tell whether a control is the right control or whether the process is a good one. The checks are shown one
            by one and are never added up into a score.
          </li>
          <li>
            <strong>The stamp follows the failures.</strong> The Dossier is stamped draft while any check fails. A warning does not block a final stamp; it is something a reader should know.
          </li>
          <li>
            <strong>A matched regulatory reference is not legal verification.</strong> It means the reference is an entry of the registry in <code className="mono">src/core/regulatory.ts</code>.
            Nobody has confirmed that the control says what the cited section says.
          </li>
          <li>
            <strong>The integrity checks read; they do not guard.</strong> They catch an edit of the active charter document at rest. They do not catch someone who rewrites the active document
            and its snapshot together, and they do not make the pipeline fail closed: claims keep running on whatever document is stored.
          </li>
        </ul>
      </div>
    </Card>
  );
}
