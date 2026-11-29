/**
 * Form-value conversions shared by client forms (pure; safe in browser and server).
 */

/**
 * "3,180.50" / "$3180.5" / "3180" → integer cents. Returns undefined for blank input and null when the
 * text is not a non-negative amount with at most two decimals.
 */
export function dollarsToCents(input: string): number | null | undefined {
  const cleaned = input.replace(/[$,\s]/g, "");
  if (cleaned === "") return undefined;
  if (!/^\d+(\.\d{0,2})?$/.test(cleaned)) return null;
  const [whole, frac = ""] = cleaned.split(".");
  // String math avoids float rounding (e.g. 1.005 * 100).
  return Number(whole) * 100 + Number(frac.padEnd(2, "0"));
}

/** Integer cents → "3180.00" for an amount input; "" when absent. */
export function centsToDollarsInput(cents: number | undefined | null): string {
  if (cents === undefined || cents === null || !Number.isFinite(cents)) return "";
  return (cents / 100).toFixed(2);
}

/** ISO instant → "YYYY-MM-DD" (UTC) for a date input; "" when absent/invalid. */
export function isoToDateInput(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}

/** A `datetime-local` value (local wall time, no offset) → ISO instant; undefined when blank/invalid. */
export function localDateTimeToIso(value: string): string | undefined {
  if (value.trim() === "") return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** Maps API validation issues ({ path, message }) to the first message per top-level field. */
export function issuesByField(issues: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(issues)) return out;
  for (const issue of issues) {
    if (typeof issue !== "object" || issue === null) continue;
    const { path, message } = issue as { path?: unknown; message?: unknown };
    if (typeof path !== "string" || typeof message !== "string") continue;
    const field = path.split(".")[0] || "_form";
    out[field] ??= message;
  }
  return out;
}
