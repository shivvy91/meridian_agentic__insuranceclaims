// Import the runtime first: it loads the agent registry, which must be the root of the agent import
// graph (see src/core/runtime.ts) before anything else from that graph is evaluated.
import { getMeridian } from "@/core/runtime";
import type { Metadata } from "next";
import Link from "next/link";
import { ActionButton } from "@/components/ActionButton";
import { GOVERNANCE_REVIEWER } from "@/components/charter/AmendmentList";
import { InsightsNav, SyntheticBanner } from "@/components/insights/frame";
import { HypotheticalFinenessList, ProvingRunHistory, ProvingRunPanel, ProvingRunStyles, WhatIfForm, assessHypothetical } from "@/components/insights/ProvingRunPanel";
import { Badge, Card, PageHeader } from "@/components/ui";
import { ValidationError } from "@/core/errors";
import type { ProcessCharter } from "@/core/types";
import { isSyntheticClaim } from "@/insights/format";
import { computeProvingRun, gradedVersions, parseWhatIfQuery, type ProvingOutcome, type WhatIfQuery } from "@/insights/proving-run";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Proving Runs" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * /insights/proving — Proving Runs: an ad-hoc what-if on one of the three governed routing thresholds, previewed
 * live from the store (a plain GET, nothing written), with buttons to record the run or file it as a proposed
 * amendment, and the history of recorded runs. Nothing on this page changes the charter: a filed what-if is a
 * proposal that a person accepts or rejects on the Process Charter page.
 */
export default async function ProvingRunsPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const parsed = parseWhatIfQuery({ key: params.key, value: params.value });

  const svc = getMeridian();
  const [claims, charter, routing, cohort, runs, policies, amendments] = await Promise.all([
    svc.listClaims(),
    svc.getCharter(),
    svc.routingInForce(),
    svc.cohortStatus(),
    svc.listProvingRuns(),
    svc.policies(),
    svc.listAmendments(),
  ]);
  const liveClaims = claims.filter((c) => !isSyntheticClaim(c)).length;

  let query: WhatIfQuery = parsed;
  let preview: ProvingOutcome | undefined;
  if (parsed.status === "ok") {
    try {
      const charters = new Map<string, ProcessCharter>();
      for (const version of gradedVersions(claims)) {
        const snapshot = await svc.getCharterVersion(version);
        if (snapshot) charters.set(version, snapshot);
      }
      // `at` only stamps the in-memory copy of the charter; the preview is never stored.
      preview = computeProvingRun({ scenario: { kind: "what_if", key: parsed.key, to: parsed.to }, active: charter, charters, operator: routing.operator, claims, policies, at: charter.updatedAt });
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      query = { status: "invalid", key: parsed.key, raw: parsed.raw, message: err.message };
    }
  }
  const scenario = parsed.status === "ok" && preview ? { key: parsed.key, to: parsed.to } : undefined;
  const fineness = preview?.measurable ? await assessHypothetical(charter, preview.change, amendments) : undefined;
  const alreadyProposed = scenario
    ? amendments.find((p) => p.status === "proposed" && p.source === "impact_study" && p.change.kind === "adjust_threshold" && p.change.key === scenario.key && p.change.to === scenario.to)
    : undefined;

  return (
    <div className="stack">
      <ProvingRunStyles />
      <PageHeader
        eyebrow="Governance · Process Insights"
        title="Proving Runs"
        subtitle="Replay past claims against a proposed change to the routing thresholds before anyone decides on it: which claims that go straight through today would have waited for a person."
        actions={
          <span className="row row-tight">
            <Badge tone="accent" keepCase>
              v{charter.version}
            </Badge>
            <span className="small muted">active charter</span>
          </span>
        }
      />

      <InsightsNav active="proving" />

      <SyntheticBanner cohort={cohort} liveClaims={liveClaims} />

      <Card id="what-if" title="What-if on a routing threshold" subtitle="Pick one governed threshold and a tighter value. The preview is computed from the stored claims on every load and writes nothing.">
        <WhatIfForm query={query} routing={routing} />
      </Card>

      {preview && scenario && (
        <Card
          id="preview"
          title="Preview"
          subtitle={
            preview.measurable
              ? "Not recorded. Record it to keep the result and an audit event, or file it as a proposed amendment."
              : "Not recorded. This value cannot be measured by replay, so there is nothing to record or file from here."
          }
          actions={
            preview.measurable ? (
              <>
                <ActionButton
                  endpoint="/api/charter/proving-runs"
                  body={{ key: scenario.key, to: scenario.to, requestedBy: GOVERNANCE_REVIEWER }}
                  label="Record this proving run"
                  pendingLabel="Recording…"
                  variant="secondary"
                  size="sm"
                />
                {!alreadyProposed && (
                  <ActionButton
                    endpoint="/api/charter/impact-amendments"
                    body={{ key: scenario.key, to: scenario.to, proposedBy: GOVERNANCE_REVIEWER }}
                    label="File as proposed amendment"
                    pendingLabel="Filing…"
                    variant="primary"
                    size="sm"
                    confirm="File this what-if as a proposed charter amendment? The proving run is recorded with it. Nothing changes until someone accepts the amendment on the Process Charter page."
                  />
                )}
              </>
            ) : undefined
          }
        >
          <div className="stack-sm">
            <ProvingRunPanel run={preview} />
            <HypotheticalFinenessList fineness={fineness} />
            {alreadyProposed && (
              <p className="callout callout-info" role="note">
                <Link href={`/charter#proposal-${encodeURIComponent(alreadyProposed.id)}`} className="mono">
                  {alreadyProposed.id}
                </Link>{" "}
                already proposes this change and is awaiting a decision on the Process Charter page.
              </p>
            )}
            {preview.measurable && (
              <p className="small muted">
                Filing creates a proposed amendment of origin &ldquo;impact study&rdquo; with the recorded run attached. It is decided on the{" "}
                <Link href="/charter#proposals-title">Process Charter page</Link>, by a person; accepting it there publishes the next charter version and cites the run in the ledger.
              </p>
            )}
          </div>
        </Card>
      )}

      <Card id="runs" title="Recorded proving runs" subtitle="Newest first. Each run stores its population, the claims that would change routing and its own notes; the ledger holds counts only.">
        <ProvingRunHistory runs={runs} activeVersion={charter.version} />
      </Card>

      <div className="callout callout-info" role="note">
        <p className="callout-title">What a proving run can and cannot tell you</p>
        <ul className="pr-caveats">
          <li>
            <strong>It replays routing, not decisions.</strong> A flip means a claim that goes straight through today would have waited for a person. What that person would have decided is not
            known and is not estimated.
          </li>
          <li>
            <strong>It reads today&rsquo;s claim file</strong> (verification, intake, submission), not a snapshot of what the gate saw. The guard is the reproduction check: a claim is replayed
            only if its stored routing, decision and reasons, comes out the same under the charter version it was graded under. The number that fail is shown as baseline mismatch and they are
            excluded from every count.
          </li>
          <li>
            <strong>Operator configuration is assumed unchanged.</strong> The thresholds and operator settings in force when a claim was graded are not recorded with the grade. If they have
            changed since, the affected claims surface as baseline mismatch rather than as flips.
          </li>
          <li>
            <strong>Stored scores are reused as stored.</strong> When grading ran with a live model, the score can include the model&rsquo;s bounded deductions. The replay does not re-grade.
          </li>
          <li>
            <strong>&ldquo;0 of n&rdquo; is not evidence of safety.</strong> It says only that none of these claims falls between the value in force and the proposed one. The population, a
            small-sample note below 30 claims and the synthetic share are shown with every result.
          </li>
          <li>
            <strong>Only the three governed thresholds move results.</strong> A declared control has no evaluator, so an amendment that adds one is reported as not measurable. A value that does
            not tighten the routing in force is not measurable either, because effective routing takes the stricter of operator configuration and charter.
          </li>
          <li>
            <strong>This is not a simulation.</strong> There is no arrival, staffing or queue model: the run cannot say how much reviewer time a tighter threshold would cost.
          </li>
        </ul>
      </div>
    </div>
  );
}
