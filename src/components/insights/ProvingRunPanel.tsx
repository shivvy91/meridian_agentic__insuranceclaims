/**
 * Proving Run views (WP4): one run in full, the run history, the what-if form, and the block each charter
 * amendment card shows. Server components; the only client code is the shared ActionButton.
 *
 * Reading rules these components keep:
 *  - every rate is printed as counts through ShareText ("k of n"; a percentage only from 30);
 *  - a run that could not measure the change shows its reason and no numbers, never "0 affected";
 *  - the population (replayed, baseline mismatch, not replayable) and the synthetic share are always next to the result;
 *  - text from stored runs and amendments is rendered as text (React escapes it) and never as markup.
 */
import Link from "next/link";
import type { ReactElement, ReactNode } from "react";
import { formatThreshold, THRESHOLD_KEYS } from "@/agents/assayer/charter";
import { ActionButton } from "@/components/ActionButton";
import { describeProposalChange } from "@/components/charter/governance-view";
import { Badge, EmptyState } from "@/components/ui";
import type { CharterAmendment, FinenessCheck, ProcessCharter, ProvingRun, RoutingPolicy, RoutingThresholdKey } from "@/core/types";
import { THRESHOLD_META, hypotheticalCharter, isThresholdKey, sortRunsNewestFirst, type ProvingOutcome, type WhatIfQuery } from "@/insights/proving-run";
import { formatCents, formatDateTime } from "@/lib/format";
import { ShareText } from "./frame";
import { InsightStyles } from "./InsightStyles";

/** A stored run, or a live preview that has not been recorded (no id, time or requester yet). */
export type ProvingRunView = ProvingOutcome & Partial<Pick<ProvingRun, "id" | "at" | "requestedBy">>;

export function ProvingRunStyles(): ReactElement {
  return (
    <>
      <style href="meridian-insights-proving" precedence="default">
        {PROVING_CSS}
      </style>
      <InsightStyles />
    </>
  );
}

const PROVING_CSS = `
.pr-panel { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.pr-head { margin: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
.pr-scenario { font-weight: 600; color: var(--heading); overflow-wrap: anywhere; }
.pr-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 8px 12px; margin: 0; }
.pr-facts > div { min-width: 0; padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--panel-2); }
.pr-facts dt.section-title { margin: 0 0 2px; }
.pr-facts dd { margin: 0; font-size: 0.95rem; font-weight: 600; color: var(--heading); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.pr-hint { display: block; font-size: 0.78rem; font-weight: 400; color: var(--text-muted); }
.pr-reasons { margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 2px; min-width: 22ch; }
.pr-id { white-space: nowrap; }
.pr-table thead th { white-space: normal; }
.pr-table .mono { overflow-wrap: break-word; }
.pr-table tbody th { font-weight: 600; color: var(--heading); }
.pr-table tbody tr:nth-child(even) th { background: color-mix(in srgb, var(--panel-2) 55%, transparent); }
.pr-table tbody tr:hover th { background: var(--accent-soft); }
.pr-table tbody tr:last-child th { border-bottom: 0; }
.pr-notes { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; font-size: 0.8125rem; color: var(--text-muted); max-width: 96ch; overflow-wrap: anywhere; }
.pr-amendment { display: flex; flex-direction: column; gap: 8px; padding-top: 10px; border-top: 1px dashed var(--border-strong); }
.pr-amendment-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 12px; }
.pr-amendment-head .section-title { margin: 0; }
.pr-form { display: grid; grid-template-columns: minmax(220px, 1.2fr) minmax(180px, 1fr); gap: 12px 16px; align-items: start; }
.pr-form .form-actions { grid-column: 1 / -1; }
@media (max-width: 720px) { .pr-form { grid-template-columns: 1fr; } }
.pr-history { display: flex; flex-direction: column; gap: 8px; }
.pr-run { border: 1px solid var(--border); border-radius: var(--radius); background: var(--panel); }
.pr-run > summary { cursor: pointer; padding: 10px 12px; font-size: 0.875rem; list-style-position: inside; overflow-wrap: anywhere; }
.pr-run > summary > * { margin-left: 6px; }
.pr-run > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: var(--radius); }
.pr-run[open] > summary { border-bottom: 1px solid var(--border); }
.pr-run > .pr-panel { padding: 12px; }
.pr-caveats { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 6px; font-size: 0.875rem; max-width: 100ch; }
.pr-fineness > summary { cursor: pointer; font-size: 0.8125rem; font-weight: 560; color: var(--accent); list-style-position: inside; }
.pr-fineness > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: var(--radius); }
.pr-fineness-list { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-direction: column; gap: 6px; font-size: 0.8125rem; }
.pr-fineness-list li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; overflow-wrap: anywhere; }
.pr-provenance { margin: 0; padding: 8px 10px; border-left: 3px solid var(--accent-line); background: var(--panel-2); font-size: 0.8125rem; overflow-wrap: anywhere; }
`;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * "Straight-through payout limit $5,000.00 → $2,500.00" or "add control CTRL-X to step verify" (the control's full
 * wording is on the amendment card, not repeated in every run heading).
 */
function describeChange(change: Record<string, unknown>): string {
  if (change.kind === "adjust_threshold" && isThresholdKey(change.key) && typeof change.from === "number" && typeof change.to === "number") {
    return `${THRESHOLD_META[change.key].label} ${formatThreshold(change.key, change.from)} → ${formatThreshold(change.key, change.to)}`;
  }
  const control: unknown = change.control;
  if (change.kind === "add_control" && typeof change.node === "string" && typeof control === "object" && control !== null && typeof (control as { id?: unknown }).id === "string") {
    return `add control ${(control as { id: string }).id} to step ${change.node}`;
  }
  return describeProposalChange(change) ?? "change not recognised";
}

function scenarioLabel(run: ProvingRunView): string {
  return run.scenario.kind === "what_if" ? `What-if: ${describeChange(run.change)}` : `Amendment ${run.scenario.amendmentId}: ${describeChange(run.change)}`;
}

/** The result in a few words, for a history row or a summary line. */
function resultLabel(run: ProvingRunView): ReactNode {
  if (!run.measurable) return "Not measurable";
  if (run.population.replayed === 0) return "No claim could be replayed";
  const before = run.straightThrough.before.hits;
  if (before === 0) return "No replayed claim is straight-through today, so nothing can change";
  return (
    <>
      <ShareText share={{ hits: run.flippedCount, n: before }} /> straight-through {before === 1 ? "claim" : "claims"} would have been routed to a person
    </>
  );
}

function Fact(props: { label: string; hint?: string; children: ReactNode }): ReactElement {
  return (
    <div>
      <dt className="section-title">{props.label}</dt>
      <dd>
        {props.children}
        {props.hint && <span className="pr-hint">{props.hint}</span>}
      </dd>
    </div>
  );
}

/**
 * One proving run in full. `activeVersion` (when given) flags a run computed against an earlier charter version.
 */
export function ProvingRunPanel({ run, activeVersion }: { run: ProvingRunView; activeVersion?: string }): ReactElement {
  const stale = activeVersion !== undefined && run.charterVersion !== activeVersion;
  const { population, straightThrough, flipped, flippedCount, evidence, synthetic } = run;
  const before = straightThrough.before.hits;
  return (
    <div className="pr-panel">
      <ProvingRunStyles />
      <p className="pr-head">
        {run.id ? (
          <Badge tone="accent" keepCase>
            {run.id}
          </Badge>
        ) : (
          <Badge tone="info">Preview, not recorded</Badge>
        )}
        <span className="pr-scenario">{scenarioLabel(run)}</span>
        <Badge keepCase title="Active charter version the run was computed against">
          v{run.charterVersion}
        </Badge>
        {run.at && (
          <span className="small muted">
            recorded {formatDateTime(run.at)}
            {run.requestedBy ? (
              <>
                {" "}
                by <span className="mono">{run.requestedBy}</span>
              </>
            ) : null}
          </span>
        )}
      </p>

      {stale && (
        <p className="callout callout-warning" role="note">
          This run was computed against v{run.charterVersion}; the active charter is v{activeVersion}. The routing in force may no longer be what it measured.
        </p>
      )}

      {!run.measurable ? (
        <div className="callout" role="note">
          <p className="callout-title">Not measurable</p>
          <p>{run.notMeasurableReason ?? "The change cannot be measured by replay."}</p>
        </div>
      ) : (
        <>
          <dl className="pr-facts">
            <Fact label="Would be routed to a person" hint="of the claims that are straight-through under the routing in force">
              {before === 0 ? "None: no replayed claim is straight-through today" : <ShareText share={{ hits: flippedCount, n: before }} />}
            </Fact>
            <Fact label="Straight-through before" hint="of replayed claims, routing in force">
              {population.replayed === 0 ? "No claim replayed" : <ShareText share={straightThrough.before} />}
            </Fact>
            <Fact label="Straight-through after" hint="of replayed claims, proposed value">
              {population.replayed === 0 ? "No claim replayed" : <ShareText share={straightThrough.after} />}
            </Fact>
            <Fact label="Claims replayed" hint="of the claims in the store">
              <ShareText share={{ hits: population.replayed, n: population.claims }} />
            </Fact>
            <Fact label="Baseline mismatch" hint="stored routing did not reproduce; excluded from every count">
              {population.baselineMismatch}
            </Fact>
            <Fact label="Not replayable" hint="no pre-decision grade, no snapshot of its charter version, or a file that could not be read">
              {population.notReplayable}
            </Fact>
            <Fact label="Synthetic" hint="of replayed claims, from the Proving Cohort">
              {population.replayed === 0 ? "No claim replayed" : <ShareText share={synthetic} />}
            </Fact>
            {evidence && (
              <Fact label="This amendment's evidence claims" hint={`${evidence.alreadyGated} already went to a person under the routing in force`}>
                {evidence.claims === 0 ? "None on file" : <ShareText share={{ hits: evidence.flipped, n: evidence.claims }} />}
                {evidence.claims > 0 ? " would have been routed differently" : ""}
              </Fact>
            )}
          </dl>

          {flipped.length > 0 && (
            <div className="table-wrap ins-scroll">
              <table className="table pr-table">
                <caption>
                  Claims that would have been routed to a person instead of straight through
                  {flipped.length < flippedCount ? `: the first ${flipped.length} of the ${flippedCount}, by claim id` : ""}. The added reasons are the routing rules&rsquo; own wording under
                  the proposed value.
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Claim</th>
                    <th scope="col">Graded under</th>
                    <th scope="col" className="num">
                      Payout
                    </th>
                    <th scope="col" className="num">
                      Fraud score
                    </th>
                    <th scope="col" className="num">
                      Grade
                    </th>
                    <th scope="col">Added reasons</th>
                  </tr>
                </thead>
                <tbody>
                  {flipped.map((f) => (
                    <tr key={f.claimId}>
                      <th scope="row">
                        <Link href={`/claims/${encodeURIComponent(f.claimId)}`} className="mono pr-id">
                          {f.claimId}
                        </Link>
                      </th>
                      <td>
                        <Badge keepCase>v{f.charterVersion}</Badge>
                      </td>
                      <td className="num">{formatCents(f.payoutCents)}</td>
                      <td className="num">{Number.isFinite(f.fraudScore) ? f.fraudScore.toFixed(2) : "—"}</td>
                      <td className="num">{Number.isFinite(f.gradeScore) ? f.gradeScore : "—"}</td>
                      <td>
                        <ul className="pr-reasons">
                          {f.addedReasons.map((reason, i) => (
                            <li key={i}>{reason}</li>
                          ))}
                        </ul>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {run.notes.length > 0 && (
        <ul className="pr-notes" aria-label="Notes on this run">
          {run.notes.map((note, i) => (
            <li key={i}>{note}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ───────────────────────────── Fineness Check on the changed charter ───────────────────────────── */

/** The well-formedness checks that can be asked of a charter that exists only in memory. */
export type HypotheticalFineness = { status: "ok"; checks: FinenessCheck[] } | { status: "unavailable" };

/**
 * Runs the Fineness Check on an in-memory copy of the charter with `change` applied, keeping the structure and
 * control checks. Provenance and integrity checks are left out on purpose: they describe a published version (its
 * resolver, its snapshot, its ledger events), and this charter has none of those yet.
 *
 * Returns undefined when the change cannot be applied (nothing to assess) and `unavailable` when the check itself
 * could not run, so a page can say so instead of showing nothing. The module is loaded on demand: a proving run does
 * not depend on it.
 */
export async function assessHypothetical(active: ProcessCharter, change: unknown, amendments: readonly CharterAmendment[]): Promise<HypotheticalFineness | undefined> {
  const hypothetical = hypotheticalCharter(active, change);
  if (!hypothetical) return undefined;
  try {
    const { assessCharter } = await import("@/insights/fineness");
    const report = assessCharter(hypothetical, { snapshots: new Map([[active.version, active]]), amendments, events: [], isActive: false });
    return { status: "ok", checks: report.checks.filter((c) => c.group === "structure" || c.group === "controls") };
  } catch {
    return { status: "unavailable" };
  }
}

const CHECK_TONE = { pass: "success", warn: "warning", fail: "danger" } as const;
const CHECK_WORD = { pass: "Pass", warn: "Warning", fail: "Fail" } as const;

export function HypotheticalFinenessList({ fineness }: { fineness: HypotheticalFineness | undefined }): ReactElement | null {
  if (!fineness) return null;
  if (fineness.status === "unavailable") return <p className="small muted">The Fineness Check for the changed charter is not available.</p>;
  const count = (status: FinenessCheck["status"]) => fineness.checks.filter((c) => c.status === status).length;
  const attention = fineness.checks.filter((c) => c.status !== "pass");
  return (
    <details className="pr-fineness" open={count("fail") > 0}>
      <summary>
        Fineness Check if accepted: {count("fail")} failing, {plural(count("warn"), "warning")}, {count("pass")} passing (structure and control checks)
      </summary>
      <ul className="pr-fineness-list">
        {(attention.length > 0 ? attention : fineness.checks).map((check) => (
          <li key={check.id}>
            <Badge tone={CHECK_TONE[check.status]}>{CHECK_WORD[check.status]}</Badge>
            <span className="mono">{check.id}</span>
            <span>{check.detail}</span>
            {check.subjects.length > 0 && <span className="small muted mono">{check.subjects.join(", ")}</span>}
          </li>
        ))}
      </ul>
      <p className="small muted">
        Run on an in-memory copy of the charter with this change applied{attention.length > 0 ? "; passing checks are not listed" : ""}. Provenance and integrity checks are left out: they
        describe a published version. Passing means well-formed, not correct.
      </p>
    </details>
  );
}

const HISTORY_LIMIT = 20;

/** Recorded runs, newest first; each row opens to the full run. */
export function ProvingRunHistory({ runs, activeVersion }: { runs: readonly ProvingRun[]; activeVersion: string }): ReactElement {
  if (runs.length === 0) {
    return (
      <EmptyState title="No proving runs recorded yet">
        Preview a what-if above and record it, or run a proving run on a proposed amendment from the Process Charter page. A preview that is not recorded leaves no trace.
      </EmptyState>
    );
  }
  const ordered = sortRunsNewestFirst(runs);
  const shown = ordered.slice(0, HISTORY_LIMIT);
  return (
    <div className="pr-history">
      <ProvingRunStyles />
      {ordered.length > shown.length && (
        <p className="small muted">
          Showing the latest {shown.length} of {plural(ordered.length, "recorded run")}. Every run is returned by <code className="mono">GET /api/charter/proving-runs</code>.
        </p>
      )}
      {shown.map((run) => (
        <details key={run.id} className="pr-run">
          <summary>
            <Badge tone="accent" keepCase>
              {run.id}
            </Badge>
            <span className="pr-scenario">{scenarioLabel(run)}</span>
            <span>{resultLabel(run)}</span>
            {run.charterVersion !== activeVersion && <span className="small muted">(computed against v{run.charterVersion})</span>}
          </summary>
          <ProvingRunPanel run={run} />
        </details>
      ))}
    </div>
  );
}

/**
 * The block a charter amendment card shows: the latest proving run on file, or "No proving run on file", and, while
 * the amendment is still proposed, the button that records one.
 */
export function AmendmentProvingRun({
  proposal,
  run,
  activeVersion,
  requestedBy,
  fineness,
}: {
  proposal: Pick<CharterAmendment, "id" | "status">;
  run: ProvingRun | undefined;
  activeVersion: string;
  requestedBy: string;
  /** Fineness Check of the charter as it would read with this amendment accepted (open amendments only). */
  fineness?: HypotheticalFineness;
}): ReactElement {
  const open = proposal.status === "proposed";
  const stale = open && run !== undefined && run.charterVersion !== activeVersion;
  return (
    <section className="pr-amendment" aria-label={`Proving run for ${proposal.id}`}>
      <ProvingRunStyles />
      <div className="pr-amendment-head">
        <h3 className="section-title">Proving run</h3>
        {open && (
          <ActionButton
            endpoint={`/api/charter/amendments/${encodeURIComponent(proposal.id)}/proving-run`}
            body={{ requestedBy }}
            label={run ? "Run proving run again" : "Run proving run"}
            pendingLabel="Replaying past claims…"
            size="sm"
          />
        )}
      </div>
      {run ? (
        <ProvingRunPanel run={run} activeVersion={open ? activeVersion : undefined} />
      ) : (
        <p className="small muted">
          No proving run on file{open ? ". Replay the stored claims against this change before deciding; the run is cited in the ledger when the amendment is accepted." : " for this amendment."}
        </p>
      )}
      {stale && <p className="small muted">Only a run computed against the active charter version is cited at acceptance. Run it again to have current evidence on file.</p>}
      {open && <HypotheticalFinenessList fineness={fineness} />}
    </section>
  );
}

/** The ad-hoc what-if: a plain GET form, so a preview is a link that can be shared and leaves no record. */
export function WhatIfForm({ query, routing }: { query: WhatIfQuery; routing: { operator: RoutingPolicy; effective: RoutingPolicy; charterVersion: string } }): ReactElement {
  const selected: RoutingThresholdKey = query.status !== "none" && query.key ? query.key : "routing.autoApproveLimitCents";
  const raw = query.status === "none" ? "" : (query.raw ?? "");
  const error = query.status === "invalid" ? query.message : undefined;
  const value = (policy: RoutingPolicy, key: RoutingThresholdKey) =>
    key === "routing.autoApproveLimitCents" ? policy.autoApproveLimitCents : key === "routing.minGradeScore" ? policy.minGradeScore : policy.maxFraudScore;
  return (
    <div className="stack-sm">
      <ProvingRunStyles />
      <div className="table-wrap ins-scroll">
        <table className="table pr-table">
          <caption>
            Routing in force under charter v{routing.charterVersion}: the stricter of the operator configuration and the charter&rsquo;s governed thresholds. Operator mode:{" "}
            {routing.operator.mode === "always_human" ? "always human (every claim goes to a person)" : "risk-based"}.
          </caption>
          <thead>
            <tr>
              <th scope="col">Governed threshold</th>
              <th scope="col" className="num">
                Operator configuration
              </th>
              <th scope="col" className="num">
                In force
              </th>
              <th scope="col">A tighter value is</th>
            </tr>
          </thead>
          <tbody>
            {THRESHOLD_KEYS.map((key) => (
              <tr key={key}>
                <th scope="row">
                  {THRESHOLD_META[key].label} <span className="small muted mono">{key}</span>
                </th>
                <td className="num">{formatThreshold(key, value(routing.operator, key))}</td>
                <td className="num">{formatThreshold(key, value(routing.effective, key))}</td>
                <td>{THRESHOLD_META[key].stricter === "lower" ? "lower" : "higher"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <form method="get" action="/insights/proving" className="pr-form">
        <div className="field">
          <label className="label" htmlFor="whatif-key">
            Threshold
          </label>
          <select className="select" id="whatif-key" name="key" defaultValue={selected}>
            {THRESHOLD_KEYS.map((key) => (
              <option key={key} value={key}>
                {THRESHOLD_META[key].label}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label className="label" htmlFor="whatif-value">
            Proposed value
          </label>
          <input
            className="input"
            id="whatif-value"
            name="value"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            maxLength={24}
            required
            defaultValue={raw}
            aria-describedby={error ? "whatif-help whatif-error" : "whatif-help"}
            aria-invalid={error ? true : undefined}
          />
          <p className="help" id="whatif-help">
            Payout limit in whole dollars (2500), minimum grade from 0 to 100, fraud score from 0 to 1. Only a tighter value can be measured.
          </p>
          {error && (
            <p className="field-error" id="whatif-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <div className="form-actions">
          <button type="submit" className="btn btn-primary">
            Preview
          </button>
          <Link href="/insights/proving" className="btn btn-ghost">
            Clear
          </Link>
          <span className="small muted">A preview reads the store and writes nothing.</span>
        </div>
      </form>
    </div>
  );
}
