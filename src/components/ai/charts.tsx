/**
 * CSS-only charts for AI telemetry. Each chart is a sized-element bar with a text equivalent (legend or
 * aria-label), so the numbers are readable without the visuals and the markup renders server-side.
 */
import type { LatencyStats, ModeMix } from "@/core/telemetry";
import type { LetterGrade } from "@/core/types";
import { formatMs, widthPct } from "./format";

export type SegmentTone = "llm" | "offline" | "fallback" | "success" | "info" | "warning" | "danger" | "neutral" | "accent";

export interface Segment {
  label: string;
  value: number;
  tone: SegmentTone;
}

/** A horizontal 100% stacked bar with a legend. Zero-value segments are omitted from the bar but kept in the legend. */
export function StackedBar({ segments, label, large, legend = true }: { segments: Segment[]; label: string; large?: boolean; legend?: boolean }) {
  const total = segments.reduce((s, x) => s + x.value, 0);
  const text = segments.map((s) => `${s.label} ${s.value}`).join(", ");
  return (
    <div>
      <div className={`ai-stack${large ? " ai-stack-lg" : ""}`} role="img" aria-label={`${label}: ${total === 0 ? "no data" : text}`}>
        {segments
          .filter((s) => s.value > 0)
          .map((s) => (
            <span key={s.label} className={`ai-seg ai-seg-${s.tone}`} style={{ width: `${widthPct(s.value, total)}%` }} title={`${s.label}: ${s.value}`} />
          ))}
      </div>
      {legend && (
        <ul className="ai-legend" aria-hidden="true">
          {segments.map((s) => (
            <li key={s.label}>
              <span className={`ai-swatch ai-seg-${s.tone}`} />
              {s.label} <strong className="tabular">{s.value}</strong>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function modeSegments(mix: ModeMix): Segment[] {
  return [
    { label: "Claude", value: mix.llm, tone: "llm" },
    { label: "Offline (rules engine)", value: mix.offline, tone: "offline" },
    { label: "Fallback", value: mix.fallback, tone: "fallback" },
  ];
}

/** Compact mode mix for table cells: bar + "2 Claude · 1 fallback · 3 offline". */
export function ModeMixCell({ mix }: { mix: ModeMix }) {
  const parts = [mix.llm > 0 && `${mix.llm} Claude`, mix.fallback > 0 && `${mix.fallback} fallback`, mix.offline > 0 && `${mix.offline} offline`].filter(Boolean);
  return (
    <div className="ai-mix">
      <StackedBar segments={modeSegments(mix)} label="Execution mode mix" legend={false} />
      <span className="ai-mix-text">{parts.join(" · ") || "—"}</span>
    </div>
  );
}

const GRADE_TONES: Record<LetterGrade, SegmentTone> = { A: "success", B: "info", C: "warning", D: "warning", F: "danger" };

export function GradeDistributionBar({ distribution }: { distribution: Record<LetterGrade, number> }) {
  const segments = (Object.keys(GRADE_TONES) as LetterGrade[]).map((l) => ({ label: `Grade ${l}`, value: distribution[l], tone: GRADE_TONES[l] }));
  return <StackedBar segments={segments} label="Headline grade distribution" large />;
}

/** p50 / p95 latency per row, scaled to the largest p95 in the set. */
export function LatencyBars({ rows }: { rows: { key: string; label: string; latency: LatencyStats }[] }) {
  const scale = Math.max(0, ...rows.map((r) => r.latency.p95Ms ?? 0));
  return (
    <ul className="ai-bars">
      {rows.map((r) => (
        <li key={r.key} className="ai-bar-row">
          <span className="ai-bar-label">
            {r.label}
            <span className="muted small"> · {r.latency.samples} call{r.latency.samples === 1 ? "" : "s"}</span>
          </span>
          <div className="ai-bar-pair">
            {(["p50", "p95"] as const).map((p) => {
              const v = p === "p50" ? r.latency.p50Ms : r.latency.p95Ms;
              // A visible sliver even at 0 ms so the row is not mistaken for missing data.
              const width = scale === 0 ? 1.5 : Math.max(1.5, widthPct(v ?? 0, scale));
              return (
                <div key={p} className="ai-bar-line">
                  <span>{p}</span>
                  <div className="bar-track" aria-hidden="true">
                    <div className={`bar-fill ai-fill-${p}`} style={{ width: `${width}%` }} />
                  </div>
                  <span className="ai-bar-value">{formatMs(v)}</span>
                </div>
              );
            })}
          </div>
        </li>
      ))}
    </ul>
  );
}
