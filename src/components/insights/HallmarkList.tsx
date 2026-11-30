/**
 * Hallmarks and Step Warrants (WP6, server components).
 *
 * HallmarkList: one line per charter control with its origin, the version that first carried its present wording,
 * its verifier, the authority it cites, the evidence claims behind it, and whether any evaluator replays it.
 * StepWarrantsTable: the derived label per step (who is entitled to decide it) with the model tasks behind the label.
 *
 * Reading rules these components keep:
 *  - a verifier is only ever the person recorded as accepting the amendment that wrote the control; a baseline
 *    control is printed as unattested, never given a name;
 *  - an authority is printed only for a reference the regulatory registry holds; any other reference is withheld;
 *  - every control is labelled replayed or declared-only, in words;
 *  - charter and amendment text is rendered as text, never as markup.
 */
import Link from "next/link";
import type { ReactElement } from "react";
import { Badge, type BadgeTone } from "@/components/ui";
import type { AmendmentSource, CharterControl, Hallmark, ProcessCharter, StepWarrant } from "@/core/types";
import { enforcementNote } from "@/insights/control-coverage";
import { uriComponent } from "@/insights/dossier";
import { UNKNOWN_VERSION, verifierLabel } from "@/insights/hallmarks";
import { WARRANT_LABEL, type StepWarrantRow } from "@/insights/warrants";
import { InsightStyles } from "./InsightStyles";

const HALLMARK_CSS = `
.hm-summary { margin: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; font-size: 0.875rem; }
.hm-table th, .hm-table td { padding-left: 10px; padding-right: 10px; }
.hm-table tbody th { font-weight: 400; min-width: 200px; max-width: 360px; }
.hm-scroll:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.hm-table .mono { overflow-wrap: break-word; }
.hm-table .hm-nowrap { white-space: nowrap; overflow-wrap: normal; }
.hm-since { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; margin-top: 4px; font-size: 0.8125rem; color: var(--text-muted); }
.hm-table tbody tr:nth-child(even) th { background: color-mix(in srgb, var(--panel-2) 55%, transparent); }
.hm-table tbody tr:hover th { background: var(--accent-soft); }
.hm-table tbody tr:last-child th { border-bottom: 0; }
.hm-id { display: block; color: var(--heading); font-weight: 600; }
.hm-sub { display: block; margin-top: 2px; font-size: 0.8125rem; color: var(--text-muted); overflow-wrap: break-word; }
.hm-table td { overflow-wrap: break-word; }
.hm-notes { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 6px; font-size: 0.875rem; max-width: 100ch; }
.hm-tasks { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; }
`;

export function HallmarkStyles(): ReactElement {
  return (
    <>
      <style href="meridian-insights-hallmarks" precedence="default">
        {HALLMARK_CSS}
      </style>
      <InsightStyles />
    </>
  );
}

/** Where an amendment came from. A Record, so a new AmendmentSource cannot go unlabelled. */
const SOURCE_LABEL: Readonly<Record<AmendmentSource, string>> = {
  human_correction: "from human corrections",
  conformance_pattern: "from a conformance pattern",
  impact_study: "from an impact study",
  sourcebook: "from the Sourcebook",
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Only an https URL from the registry becomes a link. */
const safeHttps = (url: string | undefined): string | undefined => (typeof url === "string" && /^https:\/\/[^\s"'<>]+$/.test(url) ? url : undefined);

function findControl(charter: ProcessCharter, node: string, controlId: string): CharterControl | undefined {
  const nodes = Array.isArray(charter.nodes) ? charter.nodes : [];
  return nodes.find((n) => n.id === node)?.controls?.find((c) => c.id === controlId);
}

function Origin({ hallmark }: { hallmark: Hallmark }): ReactElement {
  if (hallmark.origin === "baseline") {
    return (
      <>
        Baseline
        {hallmark.sinceVersion === UNKNOWN_VERSION && <span className="hm-sub">assumed: a version snapshot is missing</span>}
      </>
    );
  }
  if (!hallmark.amendmentId) {
    return (
      <>
        Changed after the baseline
        <span className="hm-sub">no amendment on file names this control</span>
      </>
    );
  }
  return (
    <>
      Amendment{" "}
      <Link href={`/charter#proposal-${uriComponent(hallmark.amendmentId)}`} className="mono">
        {hallmark.amendmentId}
      </Link>
      <span className="hm-sub">
        {hallmark.amendmentSource ? SOURCE_LABEL[hallmark.amendmentSource] : "origin not recorded"}
        {hallmark.sourceId ? `, drafted from ${hallmark.sourceId}` : ""}
      </span>
    </>
  );
}

function Authority({ hallmark, control }: { hallmark: Hallmark; control: CharterControl | undefined }): ReactElement {
  if (hallmark.authority) {
    const url = safeHttps(hallmark.authority.sourceUrl);
    return (
      <>
        {hallmark.authority.ref}
        <span className="hm-sub">
          registry entry{hallmark.authority.verification ? `, flag ${hallmark.authority.verification}` : ""}
          {url && (
            <>
              {" · "}
              <a href={url} rel="noreferrer noopener" aria-label={`Registry source for ${hallmark.authority.ref}`}>
                source
              </a>
            </>
          )}
        </span>
      </>
    );
  }
  const cites = typeof control?.regulatoryRef === "string" && control.regulatoryRef.trim() !== "";
  if (cites) {
    return (
      <>
        Reference withheld
        <span className="hm-sub">the control cites a reference the regulatory registry does not hold</span>
      </>
    );
  }
  return <span className="muted">none cited</span>;
}

function Enforcement({ hallmark }: { hallmark: Hallmark }): ReactElement {
  const note = enforcementNote(hallmark.controlId);
  return (
    <>
      {hallmark.enforcement === "replayed" ? <Badge tone="success">Replayed</Badge> : <Badge tone="warning">Declared-only</Badge>}
      {hallmark.enforcement !== "replayed" && note && <span className="hm-sub">{note}</span>}
    </>
  );
}

/** One line per control of `charter`, in charter order. `hallmarks` come from `hallmarksFor` for the same charter. */
export function HallmarkList({ hallmarks, charter }: { hallmarks: readonly Hallmark[]; charter: ProcessCharter }): ReactElement {
  const labelOf = new Map((Array.isArray(charter.nodes) ? charter.nodes : []).map((n) => [n.id as string, n.label]));
  const replayed = hallmarks.filter((h) => h.enforcement === "replayed").length;
  const unattested = hallmarks.filter((h) => h.verifier === null).length;
  const fromAmendments = hallmarks.filter((h) => h.origin === "amendment").length;

  return (
    <div className="stack-sm">
      <HallmarkStyles />
      <p className="hm-summary">
        <span>
          {plural(hallmarks.length, "control")} on charter v{charter.version}:
        </span>
        <Badge tone="success">{replayed} replayed</Badge>
        <Badge tone="warning">{hallmarks.length - replayed} declared-only</Badge>
        <Badge>{unattested} unattested</Badge>
        <Badge tone="info">{fromAmendments} from amendments</Badge>
      </p>

      {hallmarks.length === 0 ? (
        <p className="small muted">This charter version declares no controls.</p>
      ) : (
        <div className="table-wrap ins-scroll hm-scroll" role="region" aria-label="Hallmarks, one line per control (scrolls sideways on a narrow screen)" tabIndex={0}>
          <table className="table hm-table">
            <caption>
              Hallmarks: one line per control, with whether any evaluator replays it, where it came from and since which version, who verified it, what authority it cites, and how many claims
              its amendment rested on.
            </caption>
            <thead>
              <tr>
                <th scope="col">Control</th>
                <th scope="col">Step</th>
                <th scope="col">Enforcement</th>
                <th scope="col">Origin and since</th>
                <th scope="col">Verifier</th>
                <th scope="col">Authority</th>
                <th scope="col" className="num">
                  <abbr title="Evidence claims: the claims the amendment rested on">Evidence</abbr>
                </th>
              </tr>
            </thead>
            <tbody>
              {hallmarks.map((h) => {
                const control = findControl(charter, h.node, h.controlId);
                return (
                  <tr key={`${h.node}|${h.controlId}`}>
                    <th scope="row">
                      <code className="mono hm-id">{h.controlId}</code>
                      {control && (
                        <span className="hm-sub">
                          {control.kind}: {control.description}
                        </span>
                      )}
                    </th>
                    <td>
                      {labelOf.get(h.node) ?? h.node}
                      <code className="mono hm-sub hm-nowrap">{h.node}</code>
                    </td>
                    <td>
                      <Enforcement hallmark={h} />
                    </td>
                    <td>
                      <Origin hallmark={h} />
                      <span className="hm-since">
                        since {h.sinceVersion === UNKNOWN_VERSION ? <Badge title="A version snapshot needed to establish this is missing">unknown</Badge> : <Badge keepCase>v{h.sinceVersion}</Badge>}
                      </span>
                    </td>
                    <td>{h.verifier ? <span className="mono">{h.verifier}</span> : verifierLabel(h)}</td>
                    <td>
                      <Authority hallmark={h} control={control} />
                    </td>
                    <td className="num">{h.origin === "amendment" && h.amendmentId ? h.evidenceClaims : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <ul className="hm-notes">
        <li>
          <strong>Baseline controls are unattested.</strong> They were seeded with the charter and no named person verified them. A verifier is only ever the person recorded as accepting the
          amendment that wrote the control; nothing here infers one.
        </li>
        <li>
          <strong>An authority is a registry match, not a legal verification.</strong> It is shown only when the control&rsquo;s reference is an entry of the regulatory registry, with that
          registry&rsquo;s source and flag. A reference the registry does not hold is withheld.
        </li>
        <li>
          <strong>Replayed or declared-only.</strong> Replayed: the conformance check evaluates the control against a claim and can raise a deviation. Declared-only: the charter states the
          control and no evaluator checks a claim against it. The code may still do what such a control describes (the payout arithmetic and the routing rules are code); what is missing is
          a check that would report a deviation. That holds for six baseline controls and for every control an amendment adds, until someone writes an evaluator.
        </li>
        <li>
          <strong>Evidence claims count claims, not proof.</strong> They are the claims attached to the amendment and its Calibration Log entries; a baseline control has none because no
          amendment produced it.
        </li>
      </ul>
    </div>
  );
}

const WARRANT_TONE: Readonly<Record<StepWarrant, BadgeTone>> = { human: "info", rule_automated: "neutral", agent_under_gate: "accent", agent: "warning" };

/** The Step Warrants table: one row per charter step, from `stepWarrants(charter)`. */
export function StepWarrantsTable({ rows }: { rows: readonly StepWarrantRow[] }): ReactElement {
  return (
    <div className="stack-sm">
      <HallmarkStyles />
      <div className="table-wrap ins-scroll">
        <table className="table hm-table">
          <caption>Step Warrants: who is entitled to decide each step as the code is wired today, and the model tasks behind that label.</caption>
          <thead>
            <tr>
              <th scope="col">Step</th>
              <th scope="col">Performed by</th>
              <th scope="col">Warrant</th>
              <th scope="col">Model tasks</th>
              <th scope="col">What that means</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.step}>
                <th scope="row">
                  <span className="hm-id">{row.label}</span>
                  <code className="mono hm-sub hm-nowrap">{row.step}</code>
                </th>
                <td>{row.agent === "human" ? "a person" : <code className="mono">{row.agent}</code>}</td>
                <td>
                  <Badge tone={WARRANT_TONE[row.warrant] ?? "neutral"}>{WARRANT_LABEL[row.warrant] ?? row.warrant}</Badge>
                </td>
                <td>
                  {row.tasks.length + row.sideTasks.length === 0 ? (
                    <span className="muted">none</span>
                  ) : (
                    <ul className="hm-tasks">
                      {row.tasks.map((task) => (
                        <li key={task}>
                          <code className="mono">{task}</code>
                        </li>
                      ))}
                      {row.sideTasks.map((task) => (
                        <li key={task}>
                          <code className="mono">{task}</code> <span className="muted">(a letter, not the step&rsquo;s output)</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </td>
                <td>{row.basis}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="hm-notes">
        <li>
          <strong>Warrants describe today&rsquo;s wiring.</strong> They are derived from the charter&rsquo;s agents and flows and from a code-owned list of which steps call a model, which a test
          pins to the source. They are not stored on the charter, and nothing here proposes widening an agent&rsquo;s authority.
        </li>
        <li>
          <strong>&ldquo;Under the gate&rdquo; means under the gate&rsquo;s rules.</strong> The review gate records a straight-through approval without a person when every routing condition
          holds, so a claim under the gate is not always seen by one.
        </li>
      </ul>
    </div>
  );
}
