// Import the runtime first: it loads the agent registry, which must be the root of the agent import
// graph (see src/core/runtime.ts) before anything else from that graph is evaluated.
import { getMeridian } from "@/core/runtime";
import type { Metadata } from "next";
import Link from "next/link";
import { InsightsNav, SyntheticBanner } from "@/components/insights/frame";
import { RedlineTable } from "@/components/insights/RedlineTable";
import { VersionCohortStyles, VersionCohortsTable } from "@/components/insights/VersionCohortsTable";
import { Badge, Card, EmptyState, PageHeader } from "@/components/ui";
import type { ProcessCharter } from "@/core/types";
import { buildEventLog } from "@/insights/event-log";
import { MIN_RATE_N, isSyntheticClaim } from "@/insights/format";
import { diffCharters } from "@/insights/redline";
import { cohortSizes, compareVersionCohorts, latestPopulatedPair } from "@/insights/version-cohorts";
import { selectVersionPair } from "@/insights/versions";
import { formatDateTime } from "@/lib/format";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Charter Versions" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * /insights/versions?from=&to= — Charter Redline and Version Cohorts: every published charter version, what
 * changed between two of them and which accepted amendment stands behind each change, and the claims graded under
 * each version side by side. Two plain GET selects choose the pair (default: the last two versions). Read-only.
 */
export default async function VersionsPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const svc = getMeridian();
  // The active charter first: on a fresh store this is what publishes version 1.0.0.
  const active = await svc.getCharter();
  const [versions, claims, calibrations, amendments, events, runs, cohort] = await Promise.all([
    svc.listCharterVersions(),
    svc.listClaims(),
    svc.listCalibrations(),
    svc.listAmendments(),
    svc.listAudit(),
    svc.listProvingRuns(),
    svc.cohortStatus(),
  ]);
  const liveClaims = claims.filter((c) => !isSyntheticClaim(c)).length;
  const sizes = cohortSizes(claims);

  const pair = selectVersionPair(versions, params.from, params.to);
  const snapshot = async (version: string | undefined): Promise<ProcessCharter | undefined> => {
    if (version === undefined) return undefined;
    const charter = await svc.getCharterVersion(version);
    return charter && charter.version === version ? charter : undefined;
  };
  const [older, newer] = await Promise.all([snapshot(pair.from), snapshot(pair.to)]);

  const redline = older && newer ? diffCharters(older, newer, amendments) : undefined;
  const comparison =
    older && newer && pair.from !== undefined && pair.to !== undefined
      ? compareVersionCohorts(claims, calibrations, buildEventLog(claims, events, active), pair.from, pair.to, runs, { charter: newer, amendments })
      : undefined;
  const single = versions.length < 2;
  // Right after an acceptance no claim has been graded under the new version yet. Point at the pair that has data.
  const populated = latestPopulatedPair(
    versions.map((v) => v.version),
    sizes,
  );
  const suggested =
    populated && comparison && (comparison.from.gradedClaims === 0 || comparison.to.gradedClaims === 0) && !(populated.from === pair.from && populated.to === pair.to) ? populated : undefined;

  return (
    <div className="stack">
      <VersionCohortStyles />
      <PageHeader
        eyebrow="Governance · Process Insights"
        title="Charter Versions"
        subtitle="What changed between two versions of the Process Charter, which accepted amendment and which person stand behind each change, and how the claims graded under each version compare."
        actions={
          <span className="row row-tight">
            <Badge tone="accent" keepCase>
              v{active.version}
            </Badge>
            <span className="small muted">active charter</span>
          </span>
        }
      />

      <InsightsNav active="versions" />

      <SyntheticBanner cohort={cohort} liveClaims={liveClaims} />

      <Card id="versions" title="Published versions" subtitle="Every accepted amendment publishes the next minor version and keeps a snapshot of it. Oldest first.">
        {versions.length === 0 ? (
          <EmptyState title="No published version can be read">
            The store holds no readable charter snapshot. The redline compares snapshots, so there is nothing to compare; the active charter is v{active.version}.
          </EmptyState>
        ) : (
          <div className="table-wrap ins-scroll">
            <table className="table vc-versions">
              <caption>
                {plural(versions.length, "published charter version")}. &ldquo;Graded claims&rdquo; counts claims whose latest pre-decision grade was made under the version.
              </caption>
              <thead>
                <tr>
                  <th scope="col">Version</th>
                  <th scope="col">Published</th>
                  <th scope="col">Changelog entry</th>
                  <th scope="col">Amendment</th>
                  <th scope="col" className="num">
                    Graded claims
                  </th>
                </tr>
              </thead>
              <tbody>
                {versions.map((v) => (
                  <tr key={v.version}>
                    <th scope="row">
                      <span className="row row-tight">
                        <Badge tone={v.active ? "accent" : "neutral"} keepCase>
                          v{v.version}
                        </Badge>
                        {v.active && <Badge tone="success">Active</Badge>}
                      </span>
                    </th>
                    <td className="vc-when">{v.publishedAt ? <time dateTime={v.publishedAt}>{formatDateTime(v.publishedAt)}</time> : <span className="muted">not recorded</span>}</td>
                    <td className="vc-change">{v.change ?? <span className="muted">no changelog entry for this version</span>}</td>
                    <td>
                      {v.proposalId ? (
                        <Link href={`/charter#proposal-${encodeURIComponent(v.proposalId)}`} className="mono vc-id">
                          {v.proposalId}
                        </Link>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td className="num">{sizes.get(v.version) ?? 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {versions.length > 0 && (
        <Card id="compare" title="Compare two versions" subtitle="A plain link: the choice is in the address, so a comparison can be shared. Nothing is written.">
          <div className="stack-sm">
            <form method="get" action="/insights/versions" className="vc-form">
              <div className="field">
                <label className="label" htmlFor="versions-from">
                  From (older)
                </label>
                <select className="select" id="versions-from" name="from" defaultValue={pair.from}>
                  {versions.map((v) => (
                    <option key={v.version} value={v.version}>
                      v{v.version}
                      {v.active ? " (active)" : ""}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label className="label" htmlFor="versions-to">
                  To (newer)
                </label>
                <select className="select" id="versions-to" name="to" defaultValue={pair.to}>
                  {versions.map((v) => (
                    <option key={v.version} value={v.version}>
                      v{v.version}
                      {v.active ? " (active)" : ""}
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-actions">
                <button type="submit" className="btn btn-primary">
                  Compare
                </button>
              </div>
            </form>
            {pair.unknown.length > 0 && (
              <p className="callout callout-warning" role="alert">
                {pair.unknown.length === 1 ? "Version " : "Versions "}
                {pair.unknown.map((v, i) => (
                  <span key={i}>
                    {i > 0 && ", "}
                    <span className="mono">{v}</span>
                  </span>
                ))}{" "}
                {pair.unknown.length === 1 ? "is" : "are"} not a published charter version. Showing v{pair.from} to v{pair.to} instead.
              </p>
            )}
            {pair.swapped && (
              <p className="callout" role="note">
                The newer version was given first. The pair is shown oldest to newest (v{pair.from} to v{pair.to}), because a change can only be attributed to an amendment accepted after the older
                version.
              </p>
            )}
            {single && (
              <p className="callout" role="note">
                Only one charter version has been published, so there is nothing to compare yet. Accepting an amendment on the <Link href="/charter#proposals-title">Process Charter page</Link>{" "}
                publishes the next version.
              </p>
            )}
          </div>
        </Card>
      )}

      {redline && (
        <Card
          id="redline"
          title={redline.from === redline.to ? `Charter redline: v${redline.to}` : `Charter redline: v${redline.from} to v${redline.to}`}
          subtitle="Steps, controls, governed thresholds and flows that differ. A change is attributed by replaying the accepted amendments the changelog names, not by matching descriptions."
        >
          <RedlineTable redline={redline} charter={newer} />
        </Card>
      )}

      {comparison && (
        <Card
          id="cohorts"
          title="Version cohorts"
          subtitle={`The claims graded under each version, side by side. A cohort needs ${MIN_RATE_N} graded claims before any rate is printed for the pair.`}
        >
          <div className="stack-sm">
            {suggested && (
              <p className="callout" role="note">
                One side of this pair has no graded claims yet. The latest two versions that both have graded claims are v{suggested.from} and v{suggested.to}:{" "}
                <Link href={`/insights/versions?from=${encodeURIComponent(suggested.from)}&to=${encodeURIComponent(suggested.to)}#cohorts`}>compare those</Link>.
              </p>
            )}
            <VersionCohortsTable comparison={comparison} />
          </div>
        </Card>
      )}

      <div className="callout callout-info" role="note">
        <p className="callout-title">What this page can and cannot tell you</p>
        <ul className="vc-caveats">
          <li>
            <strong>Before and after are different claims.</strong> A difference between two version cohorts is confounded by claim mix. With one version bump on live data the newer cohort may be a
            single claim, so the verdict is usually &ldquo;insufficient data&rdquo;, and that is the correct output.
          </li>
          <li>
            <strong>Only two kinds of change exist.</strong> An amendment can add a control or adjust a governed routing threshold. Nothing can be removed through an amendment, so a removal can only
            appear here if a stored document was edited outside the amendment route, and then it is listed as unattributed.
          </li>
          <li>
            <strong>&ldquo;Added&rdquo; in the changelog can read &ldquo;changed&rdquo; here.</strong> Acceptance replaces a control that already has the same id (a second move of the same
            threshold, for example). The changelog entry still says added or adjusted; the redline reports what happened to the document.
          </li>
          <li>
            <strong>There is no change-point test and no alerting.</strong> The cohorts are set side by side. Nothing here detects drift on its own or notifies anyone.
          </li>
          <li>
            <strong>There is no restore.</strong> Going back to an earlier version would be a new amendment, accepted by a person, and it would publish a new version.
          </li>
          <li>
            <strong>The redline checks structure, not truth.</strong> An attributed change is one an accepted amendment produces when replayed. Whether the amendment was a good idea is the
            reviewer&rsquo;s judgement, recorded with their name.
          </li>
        </ul>
      </div>
    </div>
  );
}
