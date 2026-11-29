/**
 * Styles for the Assayer page components beyond the shared class vocabulary (hoisted + deduped).
 * Includes the claim-component sheet, whose small text utilities (fact-sub, plain-list) are reused here.
 */
import { ClaimStyles } from "@/components/claim/ClaimStyles";

export function CharterStyles() {
  return (
    <>
      <ClaimStyles />
      <style href="meridian-charter-ui" precedence="default">
        {CHARTER_UI_CSS}
      </style>
    </>
  );
}

const CHARTER_UI_CSS = `
.node-card { border-top: 3px solid var(--lane-color, var(--border-strong)); }
.node-meta { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 0.78rem; color: var(--text-muted); }
.node-desc { margin: 0; font-size: 0.86rem; line-height: 1.5; }
.ctrl-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.ctrl-item { padding: 8px 10px; border: 1px solid var(--border); border-radius: 4px; background: var(--panel-2); font-size: 0.8125rem; }
.ctrl-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; margin-bottom: 3px; }
.heat-cell { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
.heat-legend { display: flex; flex-wrap: wrap; gap: 6px 16px; font-size: 0.75rem; color: var(--text-muted); }
.heat-legend span { display: inline-flex; align-items: center; gap: 6px; }
.heat-swatch { width: 14px; height: 14px; border-radius: 3px; border: 1px solid var(--border); }
.agree-yes { color: var(--success); font-weight: 700; }
.agree-no { color: var(--danger); font-weight: 700; }
.proposal-card { scroll-margin-top: 16px; }
.proposal-card:target { box-shadow: var(--focus-ring); }
.proposal-change { margin: 0; padding: 10px 12px; border-radius: 4px; background: var(--panel-2); border: 1px dashed var(--border-strong); font-size: 0.8125rem; }
.evidence-list { display: flex; flex-wrap: wrap; gap: 6px; list-style: none; margin: 0; padding: 0; }
`;
