/**
 * Styles for the audit-ledger components beyond the shared class vocabulary (hoisted + deduped by React).
 */
export function AuditStyles() {
  return (
    <style href="meridian-audit-ui" precedence="default">
      {AUDIT_CSS}
    </style>
  );
}

const AUDIT_CSS = `
.at-table td { vertical-align: top; }
.at-table tr:target td { background: var(--accent-soft); }
.at-table tbody tr.at-flagged td { background: var(--danger-soft); }
.at-broken { display: block; margin-top: 2px; font-family: var(--font-sans); font-size: 0.7rem; font-weight: 650; color: var(--danger); white-space: nowrap; }
.at-time { display: block; color: var(--text-muted); font-family: var(--font-mono); font-size: 0.75rem; }
.at-actor { display: flex; flex-direction: column; gap: 1px; }
.at-actor .mono { overflow-wrap: normal; white-space: nowrap; }
.at-badges { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; }
.at-actor-type { font-size: 0.72rem; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.04em; }
.at-action { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; min-width: 170px; }
.at-step { font-size: 0.75rem; color: var(--text-muted); }
.at-refs { display: flex; flex-wrap: wrap; gap: 4px; max-width: 150px; }
.at-seq { display: block; font-weight: 650; font-variant-numeric: tabular-nums; }
.at-hash { display: flex; align-items: center; gap: 5px; margin-top: 2px; font-size: 0.78rem; }
.at-filters { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px 16px; }
.at-filters .field { min-width: 200px; flex: 1 1 200px; max-width: 320px; }
.at-banner-hash { overflow-wrap: anywhere; }
`;
