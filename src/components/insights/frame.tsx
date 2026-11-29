/**
 * The frame every /insights page shares: section navigation, the synthetic-cohort banner, and the one way a rate
 * is printed (WP1). Server components.
 *
 * PHASE 0 STUB: prop signatures are final; WP1 replaces the bodies. These render real (minimal) markup rather than
 * throwing, so other packages' pages can be rendered in tests before WP1 lands.
 */
import Link from "next/link";
import type { ReactElement } from "react";
import type { CohortStatus, Share } from "@/core/types";
import { formatShare } from "@/insights/format";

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

/** Shown on every /insights page when the store holds the synthetic cohort (WP1 fills this in; the stub shows nothing). */
export function SyntheticBanner(props: { cohort: CohortStatus; liveClaims?: number }): ReactElement | null {
  return null;
}

/** A rate as counts: "hits of n", with a percentage only when n >= MIN_RATE_N. */
export function ShareText(props: { share: Share }): ReactElement {
  return <span className="tabular">{formatShare(props.share)}</span>;
}
