import { getMeridian } from "@/core/runtime";
import type { Metadata } from "next";
import { AuditFilters, isAuditCategory } from "@/components/audit/AuditFilters";
import { EventTable } from "@/components/audit/EventTable";
import { LedgerBanner } from "@/components/audit/LedgerBanner";
import { Card, KpiTile, PageHeader } from "@/components/ui";
import { formatDate, shortHash } from "@/lib/format";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Audit Ledger" };

const MAX_ROWS = 300;
const MAX_CLAIM_ID_LENGTH = 64;

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function firstParam(v: string | string[] | undefined): string | undefined {
  const s = Array.isArray(v) ? v[0] : v;
  const trimmed = s?.trim();
  return trimmed ? trimmed : undefined;
}

export default async function AuditLedgerPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const rawClaimId = firstParam(params.claimId);
  const claimId = rawClaimId && rawClaimId.length <= MAX_CLAIM_ID_LENGTH ? rawClaimId : undefined;
  const rawCategory = firstParam(params.category);
  const category = isAuditCategory(rawCategory) ? rawCategory : undefined;

  const svc = getMeridian();
  const [events, verification, claims, cohort] = await Promise.all([svc.listAudit(claimId ? { claimId } : undefined), svc.verifyLedger(), svc.listClaims(), svc.cohortStatus()]);
  const matching = category ? events.filter((e) => e.category === category) : events;
  const shown = matching.slice(-MAX_ROWS).reverse();
  const claimIds = claims.map((c) => c.id).sort();
  const scope = [claimId ? `claim ${claimId}` : "", category ? `category "${category}"` : ""].filter(Boolean).join(", ");
  // The Proving Cohort's clock ticks once a day at 12:00 UTC and stands still within a day (src/insights/cohort/plan.ts).
  const cohortRange = cohort.dayZero && cohort.endsAt ? ` (${formatDate(cohort.dayZero)} to ${formatDate(cohort.endsAt)})` : "";
  const cohortClock = cohort.loaded
    ? ` Cohort events carry the simulated clock, one tick per day at 12:00 UTC${cohortRange}, so many share a timestamp; their order is the ledger sequence.`
    : "";

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Governance"
        title="Audit Ledger"
        subtitle={`Append-only, SHA-256 hash-chained record of every step, decision, letter, payment and integration call (MDL-902 §4).${cohortClock}`}
      />

      <LedgerBanner verification={verification} brokenRowHref={verification.brokenAtSeq !== undefined ? `#evt-${verification.brokenAtSeq}` : undefined} />

      <div className="kpi-grid" role="list" aria-label="Ledger summary">
        <div role="listitem">
          <KpiTile label="Events in ledger" value={verification.count.toLocaleString("en-US")} tone="accent" />
        </div>
        <div role="listitem">
          <KpiTile label="Matching filters" value={matching.length.toLocaleString("en-US")} hint={scope || "no filters"} />
        </div>
        <div role="listitem">
          <KpiTile label="Shown" value={shown.length.toLocaleString("en-US")} hint={`latest ${MAX_ROWS}, newest first`} />
        </div>
        <div role="listitem">
          <KpiTile
            label="Chain"
            value={verification.ok ? "Intact" : "Broken"}
            hint={verification.ok ? `head ${shortHash(verification.headHash, 12)}` : `at seq ${verification.brokenAtSeq ?? "?"}`}
            tone={verification.ok ? "success" : "danger"}
          />
        </div>
      </div>

      <Card title="Filter events">
        <AuditFilters claimIds={claimIds} claimId={claimId} category={category} />
      </Card>

      <Card
        title="Events"
        subtitle={matching.length > MAX_ROWS ? `Showing the latest ${MAX_ROWS} of ${matching.length.toLocaleString("en-US")} matching events` : `${matching.length} matching event${matching.length === 1 ? "" : "s"}`}
      >
        <EventTable
          events={shown}
          showClaim
          highlightSeq={verification.ok ? undefined : verification.brokenAtSeq}
          anchorPrefix="evt"
          emptyMessage={scope ? `No events for ${scope}.` : "The ledger is empty — load demo claims from the Command Center."}
        />
      </Card>
    </div>
  );
}
