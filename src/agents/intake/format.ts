import type { Cents } from "@/core/types";

const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/** 318000 → "$3,180.00" */
export function formatUsd(cents: Cents): string {
  return USD.format((Number.isFinite(cents) ? cents : 0) / 100);
}
