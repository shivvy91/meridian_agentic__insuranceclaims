/**
 * Styles for the shared insights frame (the synthetic-cohort banner and the cohort loader) beyond the global class
 * vocabulary. Hoisted and deduplicated by React through `href` + `precedence`, so every component that needs them
 * can render this without the sheet appearing twice. Umber tokens only: no new colours, 4px radius, no shadows.
 */
import type { ReactElement } from "react";

export function InsightStyles(): ReactElement {
  return (
    <style href="meridian-insights-frame" precedence="default">
      {INSIGHTS_FRAME_CSS}
    </style>
  );
}

const INSIGHTS_FRAME_CSS = `
.insights-banner { margin: 0 0 16px; }
.insights-banner-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
.insights-banner-lede { margin: 0; max-width: 92ch; line-height: 1.5; }
.insights-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 8px 18px; margin: 0; }
.insights-facts > div { min-width: 0; }
.insights-facts dt.section-title { margin: 0 0 2px; }
.insights-facts dd { margin: 0; font-size: 0.8125rem; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.insights-banner details > summary { cursor: pointer; font-size: 0.8125rem; font-weight: 560; color: var(--accent); list-style-position: inside; }
.insights-banner details > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: var(--radius); }
.insights-list { margin: 6px 0 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; font-size: 0.8125rem; line-height: 1.5; max-width: 96ch; overflow-wrap: anywhere; }
.insights-loader { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; }
.insights-loader-note { margin: 0; flex: 1 1 320px; font-size: 0.8125rem; color: var(--text-muted); max-width: 80ch; }
`;
