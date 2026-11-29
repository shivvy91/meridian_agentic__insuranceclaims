import { describe, expect, it } from "vitest";
import { isAllowedPayoutTransition } from "@/core/runtime";

describe("isAllowedPayoutTransition (out-of-order Stripe webhooks never regress a payout)", () => {
  it("lets processing advance to any terminal state", () => {
    for (const to of ["posted", "failed", "returned", "canceled"] as const) expect(isAllowedPayoutTransition("processing", to)).toBe(true);
  });
  it("only allows a posted payout to be returned", () => {
    expect(isAllowedPayoutTransition("posted", "returned")).toBe(true);
    expect(isAllowedPayoutTransition("posted", "processing")).toBe(false);
    expect(isAllowedPayoutTransition("posted", "failed")).toBe(false);
  });
  it("treats failed, returned and canceled as terminal", () => {
    for (const from of ["failed", "returned", "canceled"] as const) {
      for (const to of ["processing", "posted", "failed", "returned", "canceled"] as const) expect(isAllowedPayoutTransition(from, to)).toBe(false);
    }
  });
});
