import { describe, expect, it } from "vitest";
import {
  daysUntil,
  formatCents,
  formatCountdown,
  formatDate,
  formatDateTime,
  formatDuration,
  formatPercent,
  formatRelative,
  shortHash,
  titleCase,
} from "@/lib/format";

const NOW = new Date("2026-11-29T12:00:00.000Z");
const DAY = 86_400_000;
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

describe("formatCents", () => {
  it("formats integer cents as USD", () => {
    expect(formatCents(268_000)).toBe("$2,680.00");
    expect(formatCents(5)).toBe("$0.05");
    expect(formatCents(0)).toBe("$0.00");
    expect(formatCents(-1_250)).toBe("-$12.50");
  });
  it("renders an em dash for nullish or non-finite input", () => {
    expect(formatCents(undefined)).toBe("—");
    expect(formatCents(null)).toBe("—");
    expect(formatCents(Number.NaN)).toBe("—");
  });
});

describe("formatDate / formatDateTime", () => {
  it("formats in UTC regardless of the host time zone", () => {
    expect(formatDate("2026-11-29T23:30:00.000Z")).toBe("Nov 29, 2026");
    expect(formatDateTime("2026-11-29T23:30:00.000Z")).toBe("Nov 29, 2026, 23:30 UTC");
  });
  it("accepts date-only strings", () => {
    expect(formatDate("2026-01-05")).toBe("Jan 5, 2026");
  });
  it("returns an em dash for missing or invalid input", () => {
    expect(formatDate()).toBe("—");
    expect(formatDate("not a date")).toBe("—");
    expect(formatDateTime(undefined)).toBe("—");
  });
});

describe("formatRelative", () => {
  it("describes future and past offsets", () => {
    expect(formatRelative(at(12 * DAY), NOW)).toBe("in 12 days");
    expect(formatRelative(at(-3 * 3_600_000), NOW)).toBe("3 hours ago");
    expect(formatRelative(at(-5 * 60_000), NOW)).toBe("5 minutes ago");
    expect(formatRelative(at(1 * DAY), NOW)).toBe("in 1 day");
  });
  it("switches to months and years for long spans", () => {
    expect(formatRelative(at(90 * DAY), NOW)).toBe("in 3 months");
    expect(formatRelative(at(-400 * DAY), NOW)).toBe("1 year ago");
  });
  it("says 'just now' within 45 seconds and handles bad input", () => {
    expect(formatRelative(at(10_000), NOW)).toBe("just now");
    expect(formatRelative("garbage", NOW)).toBe("—");
  });
});

describe("daysUntil", () => {
  it("rounds up partial days like the regulatory countdown", () => {
    expect(daysUntil(at(11.2 * DAY), NOW)).toBe(12);
    expect(daysUntil(at(15 * DAY), NOW)).toBe(15);
  });
  it("is negative when overdue and never -0", () => {
    expect(daysUntil(at(-2.5 * DAY), NOW)).toBe(-2);
    expect(Object.is(daysUntil(at(-0.4 * DAY), NOW), 0)).toBe(true);
  });
  it("is NaN for an invalid date", () => {
    expect(daysUntil("nope", NOW)).toBeNaN();
  });
});

describe("formatCountdown", () => {
  it("phrases SLA countdowns", () => {
    expect(formatCountdown(at(14.5 * DAY), NOW)).toBe("Due in 15 days");
    expect(formatCountdown(at(2 * 3_600_000), NOW)).toBe("Due in 1 day");
    expect(formatCountdown(at(-3 * 3_600_000), NOW)).toBe("Overdue (< 1 day)");
    expect(formatCountdown(at(-3.2 * DAY), NOW)).toBe("Overdue by 3 days");
    expect(formatCountdown(at(-1.5 * DAY), NOW)).toBe("Overdue by 1 day");
  });
});

describe("titleCase", () => {
  it("converts snake and kebab case", () => {
    expect(titleCase("awaiting_human")).toBe("Awaiting Human");
    expect(titleCase("data-quality")).toBe("Data Quality");
    expect(titleCase("water_damage")).toBe("Water Damage");
    expect(titleCase("  multiple__separators--here ")).toBe("Multiple Separators Here");
  });
  it("upper-cases known acronyms", () => {
    expect(titleCase("crm_open")).toBe("CRM Open");
    expect(titleCase("llm")).toBe("LLM");
  });
});

describe("shortHash", () => {
  it("truncates to n characters (default 10)", () => {
    const h = "a".repeat(20) + "b".repeat(44);
    expect(shortHash(h)).toBe("aaaaaaaaaa");
    expect(shortHash(h, 4)).toBe("aaaa");
    expect(shortHash("abc")).toBe("abc");
  });
});

describe("formatPercent / formatDuration", () => {
  it("formats ratios", () => {
    expect(formatPercent(0.875)).toBe("88%");
    expect(formatPercent(0.875, 1)).toBe("87.5%");
    expect(formatPercent(null)).toBe("—");
  });
  it("formats elapsed time between instants", () => {
    const start = NOW.toISOString();
    expect(formatDuration(start, at(850))).toBe("850 ms");
    expect(formatDuration(start, at(42_000))).toBe("42 s");
    expect(formatDuration(start, at(3 * 60_000))).toBe("3 min");
    expect(formatDuration(start, at(2 * 3_600_000 + 5 * 60_000))).toBe("2 h 5 min");
    expect(formatDuration(start, at(3 * DAY + 4 * 3_600_000))).toBe("3 d 4 h");
    expect(formatDuration(start, undefined)).toBe("—");
  });
});
