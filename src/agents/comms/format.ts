/** Pure formatting helpers for claimant correspondence (deterministic: UTC dates, en-US currency). */
import type { Cents, ISODate } from "@/core/types";

const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const LONG_DATE = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" });

/** 318000 → "$3,180.00" (non-finite → "$0.00"). */
export function formatUsd(cents: Cents): string {
  return USD.format((Number.isFinite(cents) ? cents : 0) / 100);
}

/** "2026-11-29T15:04:00.000Z" → "November 29, 2026" (UTC). Unparseable input is returned trimmed. */
export function formatLetterDate(iso: ISODate | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso.trim() : LONG_DATE.format(d);
}

/** Keeps only the last 4 alphanumerics of a policy number: "AUTO-TX-100245" → "••••0245". */
export function maskPolicyNumber(policyNumber: string | undefined): string {
  const alnum = (policyNumber ?? "").replace(/[^A-Za-z0-9]/g, "");
  if (!alnum) return "Not yet confirmed";
  return alnum.length <= 4 ? "••••" : `••••${alnum.slice(-4).toUpperCase()}`;
}

/** Collapses whitespace/control characters into single spaces and bounds the length (claimant text is untrusted). */
export function oneLine(text: string | undefined, max = 300): string {
  // eslint-disable-next-line no-control-regex
  const flat = (text ?? "").replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** Whole calendar days from `from` to `to` (floored, never negative). */
export function calendarDaysBetween(from: ISODate, to: ISODate): number {
  const ms = new Date(to).getTime() - new Date(from).getTime();
  return Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 86_400_000)) : 0;
}

/** Adds Mon–Fri days (UTC) — used for payment arrival estimates, not regulatory deadlines. */
export function addBusinessDays(iso: ISODate, days: number): ISODate {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  let added = 0;
  while (added < days) {
    d.setUTCDate(d.getUTCDate() + 1);
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) added++;
  }
  return d.toISOString();
}

const LOSS_LABELS: Record<string, string> = {
  collision: "collision",
  water_damage: "water damage",
  theft: "theft",
  fire: "fire",
  wind_hail: "wind and hail damage",
  vandalism: "vandalism",
  glass: "glass damage",
};

/** "water_damage" → "water damage"; unknown/other → "loss". */
export function lossLabel(lossType: string | undefined): string {
  return LOSS_LABELS[lossType ?? ""] ?? "loss";
}

/** "the collision on November 27, 2026" / "the loss". */
export function lossPhrase(lossType: string | undefined, lossDate: ISODate | undefined): string {
  const date = formatLetterDate(lossDate);
  return `the ${lossLabel(lossType)}${date ? ` on ${date}` : ""}`;
}

/** "21 days" or "21 business days" for the claim's regulatory profile. */
export function regulatoryDays(n: number, counting: "calendar" | "business"): string {
  return `${n} ${counting === "business" ? "business " : ""}day${n === 1 ? "" : "s"}`;
}
