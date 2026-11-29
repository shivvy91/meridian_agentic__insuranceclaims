/**
 * Display formatting for AI telemetry values (latency, tokens, estimated cost). Pure; server and client safe.
 */
const EMPTY = "—";
const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const usdPrecise = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 });

/** 0 → "0 ms", 850 → "850 ms", 12_400 → "12.4 s"; "—" when absent. */
export function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return EMPTY;
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}

/** 12345 → "12,345". */
export function formatCount(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return EMPTY;
  return integer.format(n);
}

/** Estimated USD with up to 4 decimals (LLM costs per claim are often fractions of a cent). */
export function formatUsdEstimate(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return EMPTY;
  if (usd > 0 && usd < 0.0001) return "< $0.0001";
  return usdPrecise.format(usd);
}

/** "0.92" → "0.92"; "—" when absent. Confidences stay on the 0..1 scale the agents report. */
export function formatScore(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return EMPTY;
  return v.toFixed(digits);
}

/** Share of a total as a CSS width percentage (0 when the total is 0). */
export function widthPct(part: number, total: number): number {
  return total <= 0 ? 0 : Math.max(0, Math.min(100, (part / total) * 100));
}
