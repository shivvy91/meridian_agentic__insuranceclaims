/** Small pure helpers shared by the assayer files. */
import type { Cents } from "@/core/types";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function formatCents(cents: Cents): string {
  return usd.format((Number.isFinite(cents) ? cents : 0) / 100);
}

export function clamp(n: number, lo: number, hi: number): number {
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo;
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export const MINUTE_MS = 60_000;
export const DAY_MS = 86_400_000;

/** Whole-or-fractional days between two instants, one decimal. */
export function daysBetween(fromIso: string, toIso: string): number {
  return round1((new Date(toIso).getTime() - new Date(fromIso).getTime()) / DAY_MS);
}

/**
 * Whole calendar days (UTC) by which `atIso` is past `dueIso`, at least 1 when it is late at all. Deadlines run to
 * the END of their due day, so lateness is counted in days, not hours: due 2026-12-14, satisfied on 2026-12-17 at
 * any time = 3 days late.
 */
export function calendarDaysLate(dueIso: string, atIso: string): number {
  const due = Date.parse(`${isoDay(new Date(dueIso).toISOString())}T00:00:00.000Z`);
  const at = Date.parse(`${isoDay(new Date(atIso).toISOString())}T00:00:00.000Z`);
  if (!Number.isFinite(due) || !Number.isFinite(at)) return 0;
  const days = Math.round((at - due) / DAY_MS);
  return new Date(atIso).getTime() > new Date(dueIso).getTime() ? Math.max(1, days) : 0;
}

export function isoDay(iso: string): string {
  return iso.slice(0, 10);
}

/** "1 claim" / "3 claims". */
export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Normalizes a free-form reason code to UPPER_SNAKE (max 48 chars); "" when nothing usable remains. */
export function normalizeCode(code: string | undefined): string {
  return (code ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
}
