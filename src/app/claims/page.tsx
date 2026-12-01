import type { Metadata } from "next";
import Link from "next/link";
import { ActionButton } from "@/components/ActionButton";
import { Badge, EmptyState, GradeBadge, Money, PageHeader, StatusBadge } from "@/components/ui";
import { getMeridian } from "@/core/runtime";
import type { ClaimRecord, ClaimStatus } from "@/core/types";
import { STATUS_LABELS, STATUS_ORDER, claimAmountCents, claimantName, isClaimStatus, latestGrade, lossType, nextDeadline, payoutCents, policyNumber } from "@/lib/claims-view";
import { displayClock, nowForClaim } from "@/lib/display-clock";
import { formatCountdown, formatDate, formatDateTime, formatRelative, titleCase } from "@/lib/format";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Claims" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

function matchesQuery(claim: ClaimRecord, q: string): boolean {
  const needle = q.toLowerCase();
  return [claim.id, claimantName(claim), policyNumber(claim), claim.submission.scenario, lossType(claim)]
    .filter((v): v is string => typeof v === "string")
    .some((v) => v.toLowerCase().includes(needle));
}

function filterHref(status: ClaimStatus | undefined, q: string): string {
  const params = new URLSearchParams();
  if (status) params.set("status", status);
  if (q) params.set("q", q);
  const qs = params.toString();
  return qs ? `/claims?${qs}` : "/claims";
}

function SlaCell({ claim, now }: { claim: ClaimRecord; now: Date }) {
  const clock = nextDeadline(claim, now);
  if (!clock) {
    const breached = claim.compliance.clocks.some((c) => c.status === "breached");
    return breached ? <Badge tone="danger">Breach on file</Badge> : <span className="small muted">All clocks met</span>;
  }
  const overdue = new Date(clock.dueAt).getTime() < now.getTime();
  const soon = !overdue && new Date(clock.dueAt).getTime() - now.getTime() < 3 * 86_400_000;
  return (
    <div className="stack-xs">
      <Badge tone={overdue ? "danger" : soon ? "warning" : "neutral"} title={`${clock.label} — due ${formatDateTime(clock.dueAt)}`}>
        {formatCountdown(clock.dueAt, now)}
      </Badge>
      <span className="small muted nowrap">{clock.regulatoryRef.replace("NAIC MDL-902 ", "")}</span>
    </div>
  );
}

export default async function ClaimsPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const statusParam = first(params.status);
  const status = isClaimStatus(statusParam) ? statusParam : undefined;
  const q = (first(params.q) ?? "").trim().slice(0, 100);
  const svc = getMeridian();
  const [all, cohort] = await Promise.all([svc.listClaims(), svc.cohortStatus()]);
  const clock = displayClock(new Date(), cohort, all);
  const searched = q ? all.filter((c) => matchesQuery(c, q)) : all;
  const claims = status ? searched.filter((c) => c.status === status) : searched;
  const counts = new Map<ClaimStatus, number>();
  for (const c of searched) counts.set(c.status, (counts.get(c.status) ?? 0) + 1);

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Operate"
        title="Claims"
        subtitle="Every claim file, newest first. Open one to see its run, charter overlay, grades, letters, payment, CRM records, and audit trail."
        actions={
          <Link href="/claims/new" className="btn btn-primary">
            File FNOL
          </Link>
        }
      />

      {all.length === 0 ? (
        <EmptyState title="No claims on file">
          <p>File a first notice of loss, or load the five demo scenarios to watch the agents work.</p>
          <div className="row row-center">
            <ActionButton endpoint="/api/demo/seed" label="Load demo claims" pendingLabel="Running agents…" variant="primary" />
            <Link href="/claims/new" className="btn btn-secondary">
              File FNOL
            </Link>
          </div>
        </EmptyState>
      ) : (
        <>
          <div className="row-between">
            <nav className="row row-tight" aria-label="Filter by status">
              <Link href={filterHref(undefined, q)} className="pill" aria-current={status ? undefined : "page"}>
                All <span className="pill-count">{searched.length}</span>
              </Link>
              {STATUS_ORDER.filter((s) => (counts.get(s) ?? 0) > 0 || s === status).map((s) => (
                <Link key={s} href={filterHref(s, q)} className="pill" aria-current={status === s ? "page" : undefined}>
                  {STATUS_LABELS[s]} <span className="pill-count">{counts.get(s) ?? 0}</span>
                </Link>
              ))}
            </nav>
            <form action="/claims" method="get" role="search" className="row row-tight">
              {status && <input type="hidden" name="status" value={status} />}
              <label htmlFor="claims-q" className="sr-only">
                Search claims
              </label>
              <input id="claims-q" name="q" type="search" className="input input-search" placeholder="Claim, claimant, policy…" defaultValue={q} />
              <button type="submit" className="btn btn-secondary btn-sm">
                Search
              </button>
            </form>
          </div>

          {claims.length === 0 ? (
            <EmptyState title="No claims match these filters">
              <Link href="/claims">Clear filters</Link>
            </EmptyState>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <caption className="sr-only">
                  {claims.length} claim{claims.length === 1 ? "" : "s"}
                  {status ? ` with status ${STATUS_LABELS[status]}` : ""}
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Claim</th>
                    <th scope="col">Claimant</th>
                    <th scope="col">Loss</th>
                    <th scope="col" className="num">
                      Estimate
                    </th>
                    <th scope="col" className="num">
                      Payout
                    </th>
                    <th scope="col">Status</th>
                    <th scope="col">Grade</th>
                    <th scope="col">Next SLA</th>
                    <th scope="col">Received</th>
                  </tr>
                </thead>
                <tbody>
                  {claims.map((claim) => {
                    const grade = latestGrade(claim);
                    const payout = payoutCents(claim);
                    const type = lossType(claim);
                    return (
                      <tr key={claim.id}>
                        <td>
                          <Link href={`/claims/${encodeURIComponent(claim.id)}`} className="mono nowrap">
                            {claim.id}
                          </Link>
                          {claim.submission.scenario && <div className="small muted">{claim.submission.scenario}</div>}
                        </td>
                        <td>
                          <div>{claimantName(claim)}</div>
                          <div className="small muted mono">{policyNumber(claim) ?? "no policy number"}</div>
                        </td>
                        <td>
                          <div>{type ? titleCase(type) : <span className="muted">Pending intake</span>}</div>
                          <div className="small muted nowrap">{formatDate(claim.intake?.lossDate ?? claim.submission.lossDate)}</div>
                        </td>
                        <td className="num">
                          <Money cents={claimAmountCents(claim)} />
                        </td>
                        <td className="num">
                          {payout ? (
                            <>
                              <Money cents={payout.cents} />
                              <div className="small muted">{payout.kind === "decided" ? "decided" : "recommended"}</div>
                            </>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td>
                          <StatusBadge status={claim.status} />
                        </td>
                        <td>
                          <GradeBadge letter={grade?.letter} score={grade?.overallScore} />
                        </td>
                        <td>
                          <SlaCell claim={claim} now={nowForClaim(clock, claim)} />
                        </td>
                        <td className="nowrap">
                          <time dateTime={claim.submission.receivedAt} title={formatDateTime(claim.submission.receivedAt)} className="small">
                            {formatRelative(claim.submission.receivedAt, nowForClaim(clock, claim))}
                          </time>
                          <div className="small muted">{titleCase(claim.submission.channel)}</div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
