/**
 * The Regulatory page states how Meridian implements MDL-902; its copy must match the engine
 * (REGULATORY_PROFILES and the comms/compliance behavior), not an earlier version of it.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { createElement, type ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { REGULATORY_PROFILES, clockCounting, formatRegulatoryDays } from "@/core/regulatory";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => undefined, replace: () => undefined }) }));

async function renderPage(): Promise<string> {
  const Page = (await import("@/app/regulatory/page")).default as () => ReactElement;
  // Collapse whitespace and decode the entities React emits so assertions read like the page.
  return renderToStaticMarkup(Page())
    .replace(/&#x27;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

describe("Regulatory page", () => {
  it("says the acknowledgment links the forms and that a notation is not an acknowledgment", async () => {
    const html = await renderPage();
    expect(html).not.toMatch(/encloses/i);
    expect(html).toContain("links to the proof-of-loss form");
    expect(html).toContain("WRITTEN_DELIVERY_PENDING");
    expect(html).toContain("does not satisfy the clock");
  });

  it("describes §7B with the more-time notice and the extension rule", async () => {
    const html = await renderPage();
    expect(html).toContain("more-time notice");
    expect(html).toContain("extends the decision clock");
    expect(html).toContain("a cycle already missed stays breached");
  });

  it("shows every profile's windows with that clock's own day counting", async () => {
    const html = await renderPage();
    for (const p of REGULATORY_PROFILES) {
      for (const text of [
        formatRegulatoryDays(p.ackDays, clockCounting(p, "ack_15d")),
        formatRegulatoryDays(p.decisionDays, clockCounting(p, "decision_21d")),
        formatRegulatoryDays(p.statusIntervalDays, clockCounting(p, "status_45d")),
      ]) {
        expect(html).toContain(`>${text}<`);
      }
    }
    // Delaware: business-day acknowledgment, calendar-day decision and status windows.
    expect(html).toContain("Business days (ack, reply); calendar days (decision, status)");
    expect(html).toContain(">15 business days<");
    expect(html).toContain(">21 days<");
    expect(html).toContain(">21 business days<");
  });
});

describe("SLA sweep form", () => {
  it("does not hard-code day counts that vary by profile, and its status-letter preset sends letters on time", async () => {
    const { SlaSweepForm } = await import("@/components/forms/SlaSweepForm");
    const html = renderToStaticMarkup(createElement(SlaSweepForm));
    expect(html).not.toMatch(/\((15|21|45) days\)/);
    expect(html).toContain("+44 days");
    expect(html).not.toContain("+46 days");
  });
});
