/**
 * Styles for the claim-file components that the shared class vocabulary (globals.css) does not cover.
 * Rendered by each component that needs it; React hoists one copy into <head> (deduped by `href`).
 */
export function ClaimStyles() {
  return (
    <style href="meridian-claim-ui" precedence="default">
      {CLAIM_CSS}
    </style>
  );
}

const CLAIM_CSS = `
.claim-nav { position: sticky; top: 0; z-index: 5; background: var(--bg); }
.claim-section { scroll-margin-top: 56px; }

.sr-rail { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 10px; }
.sr-step { display: flex; flex-direction: column; gap: 6px; min-width: 0; padding: 10px 12px 12px; border: 1px solid var(--border); border-top: 3px solid var(--border-strong); border-radius: var(--radius-sm, 7px); background: var(--panel); }
.sr-step[aria-current="step"] { box-shadow: var(--focus-ring); }
.sr-completed { border-top-color: var(--success); }
.sr-running { border-top-color: var(--info); }
.sr-waiting { border-top-color: var(--warning); background: color-mix(in srgb, var(--warning) 6%, var(--panel)); }
.sr-failed { border-top-color: var(--danger); background: color-mix(in srgb, var(--danger) 6%, var(--panel)); }
.sr-skipped { border-top-style: dashed; }
.sr-pending { opacity: 0.72; }
.sr-head { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.sr-index { flex: none; display: inline-grid; place-items: center; width: 20px; height: 20px; border-radius: 50%; background: var(--neutral-soft); color: var(--text-muted); font-size: 0.72rem; font-weight: 700; }
.sr-completed .sr-index { background: var(--success-soft); color: var(--success-fg); }
.sr-waiting .sr-index { background: var(--warning-soft); color: var(--warning-fg); }
.sr-failed .sr-index { background: var(--danger-soft); color: var(--danger-fg); }
.sr-running .sr-index { background: var(--info-soft); color: var(--info-fg); }
.sr-label { font-weight: 620; font-size: 0.875rem; line-height: 1.3; }
.sr-summary { margin: 0; color: var(--text-muted); display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.sr-error { margin: 0; color: var(--danger); font-weight: 550; overflow-wrap: anywhere; }

.db-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 12px; }
.db-head { display: flex; justify-content: space-between; gap: 12px; font-size: 0.86rem; }
.db-score { font-weight: 650; font-variant-numeric: tabular-nums; }
.db-findings { margin: 4px 0 0; padding-left: 18px; color: var(--text-muted); font-size: 0.78rem; }

.grade-block + .grade-block { border-top: 1px solid var(--border); padding-top: 18px; }
.plain-list { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; font-size: 0.875rem; }
.check-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; font-size: 0.875rem; }
.check-list li { display: flex; gap: 8px; align-items: flex-start; }
.check-mark { flex: none; display: inline-block; font-weight: 700; width: 1.2em; text-align: center; }
.score-chip { flex: none; display: inline-flex; justify-content: center; min-width: 2.75rem; }
.score-chip > .badge { min-width: 100%; justify-content: center; }
.sev-chip { flex: none; display: inline-flex; min-width: 4.75rem; }
.row-head-table tbody th { font-weight: 450; }
.row-head-table tbody tr:nth-child(even) th { background: color-mix(in srgb, var(--panel-2) 55%, transparent); }
.row-head-table tbody tr:hover th { background: var(--accent-soft); }
.row-head-table tbody tr.is-total th, .row-head-table tbody tr.is-total td { font-weight: 650; }
.kpi-text { display: block; font-size: 1.05rem; font-weight: 650; line-height: 1.3; overflow-wrap: anywhere; }
.kpi-break { overflow-wrap: anywhere; }
.grade-older > summary { cursor: pointer; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; padding: 4px 0; font-weight: 600; }
.grade-older[open] > summary { margin-bottom: 14px; }
.check-pass { color: var(--success); }
.check-fail { color: var(--danger); }
.prose-text { margin: 0; font-size: 0.875rem; line-height: 1.55; white-space: pre-line; }

.lt-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
.lt-item { border: 1px solid var(--border); border-radius: var(--radius-sm, 7px); background: var(--panel); }
.lt-item > summary { cursor: pointer; padding: 10px 14px; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; list-style: none; }
.lt-item > summary::-webkit-details-marker { display: none; }
.lt-item > summary::before { content: "▸"; color: var(--text-muted); transition: transform 0.15s ease; }
.lt-item[open] > summary::before { transform: rotate(90deg); }
.lt-item > summary:focus-visible { outline: none; box-shadow: var(--focus-ring); border-radius: var(--radius-sm, 7px); }
.lt-subject { font-weight: 600; min-width: 0; overflow-wrap: anywhere; flex: 1 1 260px; }
.lt-body { padding: 0 14px 14px; display: flex; flex-direction: column; gap: 12px; }

.rv-form { display: flex; flex-direction: column; gap: 18px; }
.rv-options { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px; }
.rv-option { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; border: 1px solid var(--border-strong); border-radius: var(--radius); background: var(--panel); cursor: pointer; }
.rv-option:has(input:checked) { border-color: var(--accent); background: var(--accent-soft); }
.rv-option:has(input:focus-visible) { box-shadow: var(--focus-ring); }
.rv-option input { margin-top: 3px; accent-color: var(--accent); }
.rv-option-title { font-weight: 620; font-size: 0.9rem; }
.rv-picks { display: flex; flex-direction: column; gap: 6px; }
.rv-pick { display: flex; gap: 10px; align-items: flex-start; justify-content: space-between; padding: 8px 10px; border: 1px dashed var(--border-strong); border-radius: var(--radius); font-size: 0.84rem; }
.rv-pick-text { min-width: 0; overflow-wrap: anywhere; }
.rv-errors { margin: 0; padding-left: 18px; }
.rv-errors a { color: inherit; text-decoration: underline; }

.cl-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
.cl-item { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px 16px; padding: 10px 12px; border: 1px solid var(--border); border-left: 4px solid var(--border-strong); border-radius: var(--radius); background: var(--panel); }
.cl-success { border-left-color: var(--success); }
.cl-warning { border-left-color: var(--warning); }
.cl-danger { border-left-color: var(--danger); }
.cl-info { border-left-color: var(--info); }
.cl-label { font-weight: 600; font-size: 0.875rem; }
.cl-state { text-align: right; font-size: 0.86rem; font-weight: 600; white-space: nowrap; }
.cl-meta { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 4px 14px; color: var(--text-muted); font-size: 0.78rem; }

.crm-fields { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 4px 6px; font-size: 0.8125rem; }
.crm-fields li { padding: 1px 8px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--panel-2); overflow-wrap: anywhere; }
.crm-fields .mono { font-size: 0.72rem; margin-right: 2px; }

.queue-stack { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; }
.queue-reasons-cell { min-width: 220px; }
.queue-reasons { margin: 0; padding-left: 16px; font-size: 0.8125rem; color: var(--text-muted); max-width: 46ch; }
.fact-sub { display: block; margin-top: 2px; font-size: 0.75rem; font-weight: 450; color: var(--text-muted); }
@media (max-width: 520px) {
  .cl-item { grid-template-columns: minmax(0, 1fr); }
  .cl-state { text-align: left; }
}
`;
