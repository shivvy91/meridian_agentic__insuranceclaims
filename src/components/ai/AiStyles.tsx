/**
 * Styles for the AI-observability components (AI Operations page, per-claim AI trace) that the shared class
 * vocabulary in globals.css does not cover. React hoists one copy into <head> (deduped by `href`).
 * CSS-only charts: every bar is a sized element with a text equivalent next to it (no canvas, no JS).
 */
export function AiStyles() {
  return (
    <style href="meridian-ai-ui" precedence="default">
      {AI_CSS}
    </style>
  );
}

const AI_CSS = `
.ai-callout-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.ai-mode-card { padding: 12px 14px; border: 1px solid var(--border); border-radius: var(--radius-sm, 7px); background: var(--panel); }
.ai-mode-card[data-active="true"] { border-color: var(--accent); box-shadow: var(--focus-ring); }
.ai-mode-card h3 { margin: 0 0 4px; font-size: 0.9rem; font-weight: 640; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ai-mode-card p { color: var(--text-muted); }

.ai-stack { display: flex; width: 100%; height: 10px; border-radius: 999px; overflow: hidden; background: var(--neutral-soft); }
.ai-stack-lg { height: 14px; }
.ai-seg { height: 100%; min-width: 0; }
.ai-seg + .ai-seg { box-shadow: inset 1px 0 0 var(--panel); }
.ai-seg-llm { background: var(--accent); }
.ai-seg-offline { background: var(--border-strong); }
.ai-seg-fallback { background: var(--warning); }
.ai-seg-success { background: var(--success); }
.ai-seg-info { background: var(--info); }
.ai-seg-warning { background: var(--warning); }
.ai-seg-danger { background: var(--danger); }
.ai-seg-neutral { background: var(--border-strong); }
.ai-seg-accent { background: var(--accent); }
.ai-legend { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: 0.78rem; color: var(--text-muted); }
.ai-legend li { display: inline-flex; align-items: center; gap: 6px; }
.ai-swatch { width: 10px; height: 10px; border-radius: 3px; flex: none; }

.ai-mix { display: flex; flex-direction: column; gap: 4px; min-width: 120px; }
.ai-mix-text { font-size: 0.74rem; color: var(--text-muted); white-space: nowrap; }

.ai-bars { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 12px; }
.ai-bar-row { display: grid; grid-template-columns: minmax(120px, 220px) minmax(0, 1fr); gap: 6px 14px; align-items: center; }
.ai-bar-label { font-size: 0.82rem; min-width: 0; overflow-wrap: anywhere; }
.ai-bar-pair { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.ai-bar-line { display: grid; grid-template-columns: 34px minmax(0, 1fr) 72px; gap: 8px; align-items: center; font-size: 0.74rem; color: var(--text-muted); }
.ai-bar-line .bar-track { margin-top: 0; }
.ai-bar-value { text-align: right; font-variant-numeric: tabular-nums; color: var(--text); }
.bar-fill.ai-fill-p50 { background: color-mix(in srgb, var(--accent) 45%, transparent); }
.bar-fill.ai-fill-p95 { background: var(--accent); }

.ai-grade-legend li strong { color: var(--text); font-variant-numeric: tabular-nums; }
.ai-mini-kpis { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 12px; }
.ai-mini-kpis .kpi-value { font-size: 1.3rem; }

.ai-reason-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
.ai-reason-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 0.84rem; }

.ai-trace-summary { display: flex; flex-wrap: wrap; gap: 6px 8px; align-items: center; }
.ai-outputs { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; }
.ai-output { padding: 10px 12px; border: 1px solid var(--border); border-radius: var(--radius-sm, 7px); background: var(--panel-2); min-width: 0; }
.ai-output h3 { margin: 0 0 6px; font-size: 0.84rem; font-weight: 640; display: flex; justify-content: space-between; gap: 8px; align-items: center; flex-wrap: wrap; }
.ai-output p { margin: 0; font-size: 0.8rem; color: var(--text-muted); }
.ai-output .ai-figure { color: var(--text); font-weight: 650; font-variant-numeric: tabular-nums; }
.ai-who { white-space: nowrap; }
.ai-eval-meta { display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center; }
.ai-code { font-family: var(--font-mono); font-size: 0.8em; padding: 1px 5px; border-radius: 4px; background: var(--neutral-soft); }

@media (max-width: 900px) {
  .ai-callout-grid { grid-template-columns: minmax(0, 1fr); }
  .ai-bar-row { grid-template-columns: minmax(0, 1fr); }
}
`;
