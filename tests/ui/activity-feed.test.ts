/**
 * The Command Center's "Latest activity" feed (src/components/dashboard/ActivityFeed.tsx): events on real claims show
 * their age, while events marked `absolute` (cohort history on the simulated clock) show their date, never "just now".
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ActivityFeed } from "@/components/dashboard/ActivityFeed";
import type { AuditEvent } from "@/core/types";
import { displayClock, nowForEvent } from "@/lib/display-clock";

const wall = new Date("2026-12-01T12:00:00.000Z");
const endsAt = "2027-01-20T12:00:00.000Z";

function event(id: string, ts: string, claimId?: string): AuditEvent {
  return { seq: 1, id, ts, claimId, actor: { type: "system", id: "orchestrator" }, action: "claim.received", category: "workflow", mode: "system", detail: {}, prevHash: "0", hash: "1" };
}

const times = (html: string) => [...html.matchAll(/<time class="feed-time"[^>]*>([^<]*)<\/time>/g)].map((m) => m[1]);

describe("ActivityFeed", () => {
  it("shows the date of events on the simulated clock and the age of everything else", () => {
    const clock = displayClock(wall, { loaded: true, endsAt }, [{ id: "CLM-SYN", submission: { scenario: "cohort:clean-auto" } } as never]);
    const events = [
      event("e1", endsAt), // cohort-level event stamped at the cohort's end, no claim
      event("e2", "2027-01-19T09:00:00.000Z", "CLM-SYN"), // on a synthetic claim
      event("e3", "2026-12-01T10:00:00.000Z", "CLM-REAL"), // on a claim filed through the app
    ];
    const html = renderToStaticMarkup(
      createElement(ActivityFeed, {
        events,
        agents: [],
        nowFor: (e: AuditEvent) => nowForEvent(clock, e),
        absolute: (e: AuditEvent) => nowForEvent(clock, e).getTime() !== clock.wall.getTime(),
      }),
    );
    expect(times(html)).toEqual(["Jan 20, 2027", "Jan 19, 2027", "2 hours ago"]);
    expect(html).not.toContain("just now");
    expect(html).toContain('title="Jan 20, 2027, 12:00 UTC"');
  });

  it("keeps relative ages when no predicate is given", () => {
    const html = renderToStaticMarkup(createElement(ActivityFeed, { events: [event("e1", "2026-12-01T11:59:50.000Z")], agents: [], nowFor: () => wall }));
    expect(times(html)).toEqual(["just now"]);
  });
});
