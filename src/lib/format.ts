/**
 * Display formatting shared by every page and component (server and client).
 *
 * Dates render in UTC: regulatory clocks are computed in UTC, and a fixed zone keeps server-rendered
 * markup identical to client re-renders (no hydration mismatches across time zones).
 */

const DAY_MS = 86_400_000;
const EMPTY = "—";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const dateFmt = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
const dateTimeFmt = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});
const relativeFmt = new Intl.RelativeTimeFormat("en-US", { numeric: "always" });

function parseInstant(iso: string | undefined | null): Date | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/** Integer cents → "$1,234.56"; "—" when absent. */
export function formatCents(cents?: number | null): string {
  if (cents === undefined || cents === null || !Number.isFinite(cents)) return EMPTY;
  return usd.format(cents / 100);
}

/** "Nov 29, 2026" (UTC); "—" when absent or unparseable. */
export function formatDate(iso?: string): string {
  const d = parseInstant(iso);
  return d ? dateFmt.format(d) : EMPTY;
}

/** "Nov 29, 2026, 14:05 UTC"; "—" when absent or unparseable. */
export function formatDateTime(iso?: string): string {
  const d = parseInstant(iso);
  return d ? `${dateTimeFmt.format(d)} UTC` : EMPTY;
}

const RELATIVE_UNITS: { unit: Intl.RelativeTimeFormatUnit; ms: number; upTo: number }[] = [
  { unit: "minute", ms: 60_000, upTo: 60 * 60_000 },
  { unit: "hour", ms: 3_600_000, upTo: DAY_MS },
  { unit: "day", ms: DAY_MS, upTo: 60 * DAY_MS },
  { unit: "month", ms: 30 * DAY_MS, upTo: 365 * DAY_MS },
  { unit: "year", ms: 365 * DAY_MS, upTo: Number.POSITIVE_INFINITY },
];

/** Humanized offset from `now`: "in 12 days", "3 hours ago", "just now". "—" when unparseable. */
export function formatRelative(iso: string, now: Date = new Date()): string {
  const d = parseInstant(iso);
  if (!d) return EMPTY;
  const diff = d.getTime() - now.getTime();
  const abs = Math.abs(diff);
  if (abs < 45_000) return "just now";
  const { unit, ms } = RELATIVE_UNITS.find((u) => abs < u.upTo) ?? RELATIVE_UNITS[RELATIVE_UNITS.length - 1];
  const value = Math.max(1, Math.round(abs / ms));
  return relativeFmt.format(diff < 0 ? -value : value, unit);
}

/**
 * Whole days until `iso` (negative = overdue), rounded up like the regulatory `daysRemaining`:
 * a deadline 11.2 days out still has "12 days" on the clock. NaN when unparseable.
 */
export function daysUntil(iso: string, now: Date = new Date()): number {
  const d = parseInstant(iso);
  if (!d) return Number.NaN;
  const days = Math.ceil((d.getTime() - now.getTime()) / DAY_MS);
  return days === 0 ? 0 : days; // normalize -0
}

const ACRONYMS = new Set(["api", "crm", "fnol", "fsc", "hitl", "id", "llm", "mdl", "naic", "siu", "sla", "url", "usd"]);

/** "awaiting_human" / "data-quality" → "Awaiting Human" / "Data Quality" (known acronyms upper-cased). */
export function titleCase(s: string): string {
  return s
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((w) => (ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
    .join(" ");
}

/** First `n` characters of a hash, for compact display next to a full-hash tooltip. */
export function shortHash(h: string, n = 10): string {
  return h.length <= n ? h : h.slice(0, n);
}

/** 0..1 ratio → "87%" ("—" for null). */
export function formatPercent(ratio: number | null | undefined, digits = 0): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return EMPTY;
  return `${(ratio * 100).toFixed(digits)}%`;
}

/** Elapsed time between two instants: "850 ms", "42 s", "3 min", "2 h 5 min", "3 d 4 h". "—" if incomplete. */
export function formatDuration(startIso?: string, endIso?: string): string {
  const start = parseInstant(startIso);
  const end = parseInstant(endIso);
  if (!start || !end) return EMPTY;
  const ms = Math.max(0, end.getTime() - start.getTime());
  if (ms < 1_000) return `${ms} ms`;
  if (ms < 60_000) return `${Math.round(ms / 1_000)} s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  if (ms < DAY_MS) {
    const h = Math.floor(ms / 3_600_000);
    const m = Math.round((ms % 3_600_000) / 60_000);
    return m > 0 ? `${h} h ${m} min` : `${h} h`;
  }
  const d = Math.floor(ms / DAY_MS);
  const h = Math.round((ms % DAY_MS) / 3_600_000);
  return h > 0 ? `${d} d ${h} h` : `${d} d`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "Due in 12 days" / "Overdue by 3 days" / "Overdue (< 1 day)" — the SLA countdown phrasing used across the UI. */
export function formatCountdown(dueIso: string, now: Date = new Date()): string {
  const due = parseInstant(dueIso);
  if (!due) return EMPTY;
  const diff = due.getTime() - now.getTime();
  if (diff >= 0) return `Due in ${plural(Math.max(1, Math.ceil(diff / DAY_MS)), "day")}`;
  const overdueDays = Math.floor(-diff / DAY_MS);
  return overdueDays === 0 ? "Overdue (< 1 day)" : `Overdue by ${plural(overdueDays, "day")}`;
}
