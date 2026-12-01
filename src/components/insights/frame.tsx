/**
 * The frame every /insights page shares: section navigation, the synthetic-cohort banner, and the one way a rate
 * is printed (WP1). Server components.
 *
 * The banner is part of the honesty of every insight view: once the store holds the Proving Cohort, most of what
 * the pages measure is authored (scripted reviewers, planted late reviews and payout reversals), and a page that
 * drops the banner would present that as a finding. Pages render `<SyntheticBanner cohort={await cohortStatus()} />`
 * unconditionally; it renders nothing when no cohort is loaded.
 */
import Link from "next/link";
import type { ReactElement, ReactNode } from "react";
import { ActionButton } from "@/components/ActionButton";
import { Badge } from "@/components/ui";
import type { CohortStatus, Share } from "@/core/types";
import { MIN_RATE_N, formatShare } from "@/insights/format";
import { InsightStyles } from "./InsightStyles";

type InsightsSection = "paths" | "dwell" | "proving" | "versions" | "dossier" | "sourcebook";

/** The six insight pages, in navigation order. */
const INSIGHTS_SECTIONS: readonly { id: InsightsSection; label: string; href: string }[] = [
  { id: "paths", label: "Worked Paths", href: "/insights" },
  { id: "dwell", label: "Dwell & Rework", href: "/insights/dwell" },
  { id: "proving", label: "Proving Runs", href: "/insights/proving" },
  { id: "versions", label: "Versions", href: "/insights/versions" },
  { id: "dossier", label: "Dossier", href: "/insights/dossier" },
  { id: "sourcebook", label: "Sourcebook", href: "/insights/sourcebook" },
];

export function InsightsNav(props: { active: InsightsSection }): ReactElement {
  return (
    <nav className="tabs" aria-label="Process Insights">
      {INSIGHTS_SECTIONS.map((s) => (
        <Link key={s.id} href={s.href} aria-current={s.id === props.active ? "page" : undefined}>
          {s.label}
        </Link>
      ))}
    </nav>
  );
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/** "2026-11-30" for a readable ISO instant; undefined for anything else (the marker is data at rest, not trusted). */
function isoDay(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString().slice(0, 10);
}

const count = (n: number | undefined): number | undefined => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined);
const strings = (list: readonly string[] | undefined): string[] => (Array.isArray(list) ? list.filter((s): s is string => typeof s === "string" && s.trim() !== "") : []);

function Fact(props: { label: string; children: ReactNode }): ReactElement {
  return (
    <div>
      <dt className="section-title">{props.label}</dt>
      <dd>{props.children}</dd>
    </div>
  );
}

/**
 * Shown on every /insights page while the store holds the Proving Cohort: what it is, the seed, how many claims,
 * the simulated day range, and the planted effects. Renders nothing when no cohort marker exists.
 * `liveClaims` is the number of claims in the store that are NOT part of the cohort (mixed stores).
 */
export function SyntheticBanner(props: { cohort: CohortStatus; liveClaims?: number }): ReactElement | null {
  const { cohort } = props;
  if (!cohort || cohort.loaded !== true) return null;

  const claims = count(cohort.claims);
  const seed = count(cohort.seed);
  const waves = count(cohort.waves);
  const from = isoDay(cohort.dayZero);
  const to = isoDay(cohort.endsAt);
  const versions = strings(cohort.charterVersions);
  const planted = strings(cohort.plantedEffects);
  const notes = strings(cohort.notes);
  const crossClaim = count(cohort.crossClaimSignals);
  const live = count(props.liveClaims) ?? 0;
  const routing = cohort.routing;

  return (
    <aside className="callout callout-warning insights-banner" aria-label="Synthetic cohort">
      <InsightStyles />
      <p className="callout-title insights-banner-head">
        <span>Synthetic cohort</span>
        {seed !== undefined && <Badge keepCase>seed {seed}</Badge>}
        {cohort.generator && <Badge keepCase>{cohort.generator}</Badge>}
      </p>
      <p className="insights-banner-lede">
        {claims ?? "The"} synthetic FNOLs (development-split evaluation cases and demo scenarios) run through the real pipeline on a simulated clock with scripted reviewer
        decisions{seed !== undefined ? ` (seed ${seed})` : ""}. Reviewer behaviour, delays, late reviews and payout reversals are authored. These views demonstrate the
        measurements; they are not findings.
      </p>
      <dl className="insights-facts">
        {claims !== undefined && <Fact label="Synthetic claims">{waves !== undefined ? `${claims} in ${waves === 1 ? "1 wave" : `${waves} waves`}` : claims}</Fact>}
        {from && to && (
          <Fact label="Simulated clock">
            day 0 <time dateTime={from}>{from}</time> to <time dateTime={to}>{to}</time>
          </Fact>
        )}
        {versions.length > 0 && (
          <Fact label="Charter versions graded under">
            {versions.map((v) => (
              <span key={v}>
                <Badge keepCase>{v}</Badge>{" "}
              </span>
            ))}
          </Fact>
        )}
        {routing && (
          <Fact label="Operator routing while seeding">
            {routing.mode === "risk_based" ? "risk-based" : "always human"}, limit {usd.format(routing.autoApproveLimitCents / 100)}, grade at least {routing.minGradeScore}, fraud score at
            most {routing.maxFraudScore}; where the Process Charter in force sets a stricter threshold, the charter&apos;s applies
          </Fact>
        )}
        {crossClaim !== undefined && <Fact label="Duplicate / split-claim indicators">{crossClaim} across cohort claims (five synthetic policies are shared by every claimant)</Fact>}
        {live > 0 && <Fact label="Other claims in this store">{live} not part of the cohort; views that separate the two say so</Fact>}
      </dl>
      <details>
        <summary>
          Planted effects ({planted.length})
        </summary>
        {planted.length > 0 ? (
          <ul className="insights-list">
            {planted.map((effect, i) => (
              <li key={i}>{effect}</li>
            ))}
          </ul>
        ) : (
          <p className="insights-list">The cohort marker lists no planted effects. Treat every number on this page as authored until the cohort is reloaded.</p>
        )}
      </details>
      {notes.length > 0 && (
        <details>
          <summary>
            Notes and limits ({notes.length})
          </summary>
          <ul className="insights-list">
            {notes.map((note, i) => (
              <li key={i}>{note}</li>
            ))}
          </ul>
        </details>
      )}
    </aside>
  );
}

/** A rate as counts: "hits of n", with a percentage only when n >= MIN_RATE_N. */
export function ShareText(props: { share: Share }): ReactElement {
  const small = !(props.share.n >= MIN_RATE_N);
  return (
    <span className="tabular" title={small ? `Fewer than ${MIN_RATE_N} cases: shown as a count, without a percentage` : undefined}>
      {formatShare(props.share)}
    </span>
  );
}

/**
 * Not part of the shared contract: a ready-made control for the page that hosts cohort loading (the insights hub
 * or the Command Center). It posts to the admin route; the copy carries the limits the route has.
 */
export function CohortLoader(props: { cohort: CohortStatus }): ReactElement {
  const loaded = props.cohort?.loaded === true;
  return (
    <div className="insights-loader">
      <InsightStyles />
      <ActionButton
        endpoint="/api/demo/cohort"
        label={loaded ? "Reload the Proving Cohort" : "Load the Proving Cohort"}
        pendingLabel="Seeding about 70 claims…"
        confirm="This wipes every claim, the audit ledger, charter versions and mock systems in this store, then loads the synthetic Proving Cohort. Continue?"
        variant="secondary"
      />
      <p className="insights-loader-note">
        Resets this store, then runs about 70 synthetic claims through the real pipeline on a simulated clock. It takes about a minute locally and may exceed a serverless time limit;
        from a terminal, <code className="mono">npm run cohort</code> does the same. Refused unless every integration is mock.
      </p>
    </div>
  );
}
