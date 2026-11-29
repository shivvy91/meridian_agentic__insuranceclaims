/**
 * Pure helpers for the Assayer page: duration formatting, heatmap tint scales and a defensive
 * human-readable rendering of charter amendments (whose `change` is an open record in the contract).
 */

/** Minutes → "< 1 s" / "42 s" / "12 min" / "3.2 h" / "2.1 d"; "—" for null. Sub-second precision is not meaningful here (inputs are rounded to 0.01 min). */
export function formatMinutes(mins: number | null | undefined): string {
  if (mins === null || mins === undefined || !Number.isFinite(mins)) return "—";
  const ms = mins * 60_000;
  if (ms < 1_000) return "< 1 s";
  if (mins < 1) return `${Math.round(ms / 1_000)} s`;
  if (mins < 60) return `${Math.round(mins)} min`;
  if (mins < 1_440) return `${(mins / 60).toFixed(1)} h`;
  return `${(mins / 1_440).toFixed(1)} d`;
}

export type HeatTone = "success" | "warning" | "danger";

export interface Heat {
  tone: HeatTone;
  /** 0..1 strength of the tint. */
  intensity: number;
}

/**
 * Average duration against the step's target: within target → green, up to 2× → amber, beyond → red.
 * Intensity grows with the ratio on a log scale so a 10× overrun reads darker than a 2.5× one.
 */
export function durationHeat(avgMins: number | null, expectedMins: number | undefined): Heat | undefined {
  if (avgMins === null || !expectedMins || expectedMins <= 0) return undefined;
  const ratio = avgMins / expectedMins;
  if (ratio <= 1) return { tone: "success", intensity: 0.35 + 0.25 * ratio };
  if (ratio <= 2) return { tone: "warning", intensity: 0.45 + 0.35 * (ratio - 1) };
  return { tone: "danger", intensity: Math.min(1, 0.5 + 0.5 * Math.log10(ratio)) };
}

/** Deviation count relative to the worst step (0 → no tint). */
export function deviationHeat(count: number, max: number): Heat | undefined {
  if (count <= 0 || max <= 0) return undefined;
  return { tone: "danger", intensity: 0.25 + 0.75 * (count / max) };
}

/** Inline background for a heat cell; tint capped so cell text keeps its contrast in both themes. */
export function heatStyle(heat: Heat | undefined): { background?: string } {
  if (!heat) return {};
  const pct = Math.round(6 + 30 * Math.min(1, Math.max(0, heat.intensity)));
  return { background: `color-mix(in srgb, var(--${heat.tone}) ${pct}%, transparent)` };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

function formatThresholdValue(key: string, v: unknown): string {
  if (typeof v !== "number") return String(v);
  if (/cents$/i.test(key)) return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(v / 100);
  return String(v);
}

/** One-line description of a proposal's change: add_control / adjust_threshold, else undefined (show raw JSON). */
export function describeProposalChange(change: Record<string, unknown>): string | undefined {
  const kind = str(change.kind);
  if (kind === "add_control" && isRecord(change.control)) {
    const c = change.control;
    const id = str(c.id) ?? "new control";
    const ref = str(c.regulatoryRef);
    return `Add control ${id}${str(c.kind) ? ` (${String(c.kind).replace(/_/g, " ")})` : ""} to step "${str(change.node) ?? "?"}"${str(c.description) ? `: ${c.description}` : ""}${ref ? ` [${ref}]` : ""}`;
  }
  if (kind === "adjust_threshold") {
    const key = str(change.key) ?? "threshold";
    return `Adjust ${key} from ${formatThresholdValue(key, change.from)} to ${formatThresholdValue(key, change.to)}`;
  }
  return undefined;
}
