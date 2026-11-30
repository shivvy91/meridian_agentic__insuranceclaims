/**
 * Proving Run end to end, through the facade only: the five demo scenarios with their scripted reviews on a moving
 * clock, a proving run on the amendment the reviews produced, a what-if at a lower straight-through limit, filing it
 * as an impact-study amendment, acceptance by a person, charter 1.1.0, and an intact ledger carrying the citation.
 * The two pages this package owns are rendered against the same store at each stage, and the demo section is run
 * against a second store.
 */
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createMeridian } from "@/core/runtime";
import { ValidationError } from "@/core/errors";
import type { MeridianService } from "@/core/service";
import type { CharterAmendment, ClaimRecord, ProvingRun } from "@/core/types";
import { DEMO_SCENARIOS, reviewSchedule } from "@/data/scenarios";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemoIo } from "../../scripts/demo-sections/io";
import { demoSection } from "../../scripts/demo-sections/proving";

const state = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock("@/core/runtime", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/core/runtime")>()), getMeridian: () => state.service }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined, replace: () => undefined, back: () => undefined, prefetch: () => undefined }),
  usePathname: () => "/insights/proving",
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

const DAY = 86_400_000;
const T0 = new Date();
const LIMIT = "routing.autoApproveLimitCents" as const;

/** The five demo scenarios with their scripted reviews applied on their days (no SLA sweeps: routing does not need them). */
async function playDemoTimeline(): Promise<{ meridian: MeridianService; ids: Record<string, string>; setDay: (day: number) => void }> {
  let clock = T0.getTime();
  const meridian = createMeridian({ dataDir: mkdtempSync(join(tmpdir(), "meridian-proving-e2e-")), now: () => new Date(clock), config: { llm: { mode: "simulated" } } });
  const ids: Record<string, string> = {};
  for (const scenario of DEMO_SCENARIOS) ids[scenario.id] = (await meridian.submitClaim(scenario.buildSubmission(T0))).id;
  const schedule = DEMO_SCENARIOS.flatMap((s) => reviewSchedule(s).map((r) => ({ scenario: s.id, ...r }))).sort((a, b) => a.afterDays - b.afterDays);
  for (const step of schedule) {
    clock = T0.getTime() + step.afterDays * DAY;
    await meridian.recordHumanReview(ids[step.scenario], step.review);
  }
  return { meridian, ids, setDay: (day) => (clock = T0.getTime() + day * DAY) };
}

async function renderProving(params: Record<string, string | string[]> = {}): Promise<string> {
  const Page = (await import("@/app/insights/proving/page")).default as (props: { searchParams: Promise<Record<string, string | string[] | undefined>> }) => Promise<ReactElement>;
  return renderToStaticMarkup(await Page({ searchParams: Promise.resolve(params) }));
}
async function renderCharter(): Promise<string> {
  const Page = (await import("@/app/charter/page")).default as () => Promise<ReactElement>;
  return renderToStaticMarkup(await Page());
}
/** Page text without stylesheets (CSS legitimately contains "%"). */
const withoutStyles = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "");
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(?:<span[^>]*><\/span>)?([^<]*)<\/button>/g)].map((m) => m[1]);

let meridian: MeridianService;
let ids: Record<string, string>;
let setDay: (day: number) => void;
let betterment: CharterAmendment;
let whatIf: ProvingRun;
let filed: CharterAmendment;

beforeAll(async () => {
  ({ meridian, ids, setDay } = await playDemoTimeline());
  state.service = meridian;
});

describe("Proving Run, end to end over the five demo scenarios", () => {
  it("starts from the demo's end state: charter 1.0.0, one proposed amendment from a reviewer correction, no runs", async () => {
    expect((await meridian.getCharter()).version).toBe("1.0.0");
    const amendments = await meridian.listAmendments();
    expect(amendments.map((a) => [a.id, a.status, a.source])).toEqual([["AMD-BETTERMENT_REMOVED-001", "proposed", "human_correction"]]);
    betterment = amendments[0];
    expect(await meridian.listProvingRuns()).toEqual([]);
    expect((await meridian.listClaims()).length).toBe(5);
  });

  it("/charter shows 'No proving run on file' with the run button, and one link to Process Insights", async () => {
    const html = withoutStyles(await renderCharter());
    expect(html).toContain("No proving run on file");
    expect(buttons(html)).toEqual(["Accept", "Reject", "Run proving run"]);
    expect(html.match(/href="\/insights"/g)).toHaveLength(1);
    expect(html).toContain("From human corrections");
    expect(html).toContain("not what that person would have");
  });

  it("/insights/proving renders the empty form, the routing in force, the limits of the method and no preview", async () => {
    const html = withoutStyles(await renderProving());
    expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*href="\/insights\/proving"|<a[^>]*href="\/insights\/proving"[^>]*aria-current="page"/);
    expect(html).toContain("Proving Runs");
    expect(html).toMatch(/<form[^>]*method="get"/);
    expect(html).toContain("$5,000.00");
    expect(html).toContain("No proving runs recorded yet");
    expect(html).not.toContain("Preview, not recorded");
    expect(buttons(html)).toEqual(["Preview"]);
    for (const caveat of [
      "It replays routing, not decisions.",
      "It reads today’s claim file",
      "baseline mismatch",
      "Operator configuration is assumed unchanged.",
      "Stored scores are reused as stored.",
      "is not evidence of safety.",
      "Only the three governed thresholds move results.",
      "the synthetic share are shown with every result",
    ]) {
      expect(html, caveat).toContain(caveat);
    }
    expect(html.toLowerCase()).not.toContain("root cause");
    expect(html.toLowerCase()).not.toContain("happy path");
  });

  it("a proving run on the add_control amendment is recorded as not measurable, with no flip list", async () => {
    const run = await meridian.runProvingRun({ kind: "amendment", amendmentId: betterment.id }, "process.analyst");
    expect(run).toMatchObject({ id: "PRV-001", measurable: false, flippedCount: 0, flipped: [], charterVersion: "1.0.0" });
    expect(run.notMeasurableReason).toContain("no evaluator: cannot be measured by replay");
    expect(run.evidence).toBeUndefined();
    const html = withoutStyles(await renderCharter());
    expect(html).toContain("PRV-001");
    expect(html).toContain("Not measurable");
    expect(html).not.toContain("No proving run on file");
    expect(html).not.toMatch(/0 of 0|0 affected/);
    expect(buttons(html)).toContain("Run proving run again");
  });

  it("the live preview of a lower limit shows the flip without recording anything", async () => {
    const html = withoutStyles(await renderProving({ key: LIMIT, value: "2500" }));
    expect(html).toContain("Preview, not recorded");
    expect(html).toContain("Straight-through payout limit $5,000.00 → $2,500.00");
    expect(html).toContain("1 of 1");
    expect(html).toContain("1 of 5");
    expect(html).toContain("0 of 5");
    expect(html).toContain("5 of 5");
    expect(html).toContain("Payout $2,680.00 exceeds straight-through limit $2,500.00");
    expect(html).toContain(`href="/claims/${ids["clean-auto"]}"`);
    expect(html).toContain("Small sample: 5 claims replayed.");
    expect(html).not.toContain("%");
    // The changed charter's well-formedness is reported, or the page says the check is not available: never silence.
    expect(html).toMatch(/Fineness Check if accepted: \d+ failing|The Fineness Check for the changed charter is not available\./);
    expect(buttons(html)).toEqual(["Preview", "Record this proving run", "File as proposed amendment"]);
    expect((await meridian.listProvingRuns()).map((r) => r.id)).toEqual(["PRV-001"]);
  });

  it("the preview refuses to dress up what it cannot measure or read", async () => {
    const looser = withoutStyles(await renderProving({ key: LIMIT, value: "9000" }));
    expect(looser).toContain("Not measurable");
    expect(looser).toContain("effective routing takes the stricter of operator config and charter");
    expect(buttons(looser)).toEqual(["Preview"]);
    expect(looser).not.toMatch(/0 of 0/);
    // No record or file button is offered, and the card does not invite the reader to use one.
    expect(looser).toContain("there is nothing to record or file from here");
    expect(looser).not.toContain("Record it to keep the result");

    const words = withoutStyles(await renderProving({ key: LIMIT, value: "lots" }));
    expect(words).toContain("Enter the limit in dollars");
    expect(words).toContain('aria-invalid="true"');
    expect(words).not.toContain("Preview, not recorded");

    const hostile = await renderProving({ key: '"><script>alert(1)</script>', value: "<img src=x>" });
    expect(hostile).not.toContain("<script>alert");
    expect(hostile).not.toContain("<img");
    expect(withoutStyles(hostile)).not.toContain("Preview, not recorded");

    // A value that tightens but catches nothing says so, and says that this is not evidence of safety.
    const nothing = withoutStyles(await renderProving({ key: "routing.maxFraudScore", value: "0.0" }));
    expect(nothing).toContain("Preview, not recorded");
    expect(nothing).toContain("0 of 1");
    expect(nothing).toContain("That is not evidence the change is safe");
  });

  it("a what-if at a lower limit flips exactly the straight-through claim above it, reproducing every stored routing", async () => {
    whatIf = await meridian.runProvingRun({ kind: "what_if", key: LIMIT, to: 250_000 }, "process.analyst");
    expect(whatIf.id).toBe("PRV-002");
    expect(whatIf.population).toEqual({ claims: 5, replayed: 5, notReplayable: 0, baselineMismatch: 0 });
    expect(whatIf.straightThrough).toEqual({ before: { hits: 1, n: 5 }, after: { hits: 0, n: 5 } });
    expect(whatIf.flippedCount).toBe(1);
    expect(whatIf.flipped).toEqual([
      { claimId: ids["clean-auto"], charterVersion: "1.0.0", addedReasons: ["Payout $2,680.00 exceeds straight-through limit $2,500.00"], payoutCents: 268_000, fraudScore: 0, gradeScore: whatIf.flipped[0].gradeScore },
    ]);
    expect(whatIf.synthetic).toEqual({ hits: 0, n: 5 });
    // A limit that still clears the claim flips nothing, and says that this proves nothing.
    const mild = await meridian.runProvingRun({ kind: "what_if", key: LIMIT, to: 268_000 }, "process.analyst");
    expect(mild.flippedCount).toBe(0);
    expect(mild.notes.join(" ")).toContain("not evidence the change is safe");
  });

  it("files the what-if as a proposed impact-study amendment; nothing changes until a person accepts it", async () => {
    filed = await meridian.proposeThresholdAmendment({ key: LIMIT, to: 250_000, proposedBy: "process.analyst", provingRunId: whatIf.id });
    expect(filed).toMatchObject({ id: "AMD-WIF.AUTO_APPROVE_LIMIT-001", source: "impact_study", status: "proposed", provingRunId: "PRV-002", evidenceClaimIds: [] });
    expect(filed.id).toMatch(/^AMD-WIF\.[A-Z_]+-\d{3}$/);
    expect((await meridian.getCharter()).version).toBe("1.0.0");
    expect((await meridian.routingInForce()).effective.autoApproveLimitCents).toBe(500_000);
    await expect(meridian.proposeThresholdAmendment({ key: LIMIT, to: 500_000, proposedBy: "process.analyst" })).rejects.toBeInstanceOf(ValidationError);

    const charterPage = withoutStyles(await renderCharter());
    expect(charterPage).toContain("From impact study");
    expect(charterPage).toContain("AMD-WIF.AUTO_APPROVE_LIMIT-001");
    expect(charterPage).toContain("PRV-002");
    expect(charterPage).toContain("1 of 1");
    expect(charterPage).toContain(`href="/claims/${ids["clean-auto"]}"`);
    expect(charterPage).not.toContain("No proving run on file");

    // The what-if page now points at the open proposal instead of offering to file it twice.
    const provingPage = withoutStyles(await renderProving({ key: LIMIT, value: "2,500" }));
    expect(provingPage).toContain("already proposes this change");
    expect(provingPage).toContain('href="/charter#proposal-AMD-WIF.AUTO_APPROVE_LIMIT-001"');
    expect(buttons(provingPage)).toEqual(["Preview", "Record this proving run"]);
    expect(provingPage).toContain("PRV-003");
    expect(provingPage).not.toContain("No proving runs recorded yet");
  });

  it("acceptance publishes charter 1.1.0, cites the proving run in the ledger, and the ledger verifies", async () => {
    setDay(62);
    const resolved = await meridian.resolveAmendment(filed.id, "accepted", "governance.lead");
    expect(resolved).toMatchObject({ status: "accepted", resolvedBy: "governance.lead", provingRunId: "PRV-002" });
    const charter = await meridian.getCharter();
    expect(charter.version).toBe("1.1.0");
    expect(charter.changelog.at(-1)).toMatchObject({ version: "1.1.0", proposalId: filed.id });
    expect(await meridian.routingInForce()).toMatchObject({ charterVersion: "1.1.0", effective: { autoApproveLimitCents: 250_000 }, operator: { autoApproveLimitCents: 500_000 } });

    const events = await meridian.listAudit();
    const tail = events.slice(-3);
    expect(tail.map((e) => e.action)).toEqual(["charter.amendment.proving_cited", "charter.amendment.resolved", "charter.version.bumped"]);
    expect(tail[0].detail).toMatchObject({ proposalId: filed.id, provingRunId: "PRV-002", charterVersion: "1.0.0", flipped: 1, replayed: 5, baselineMismatch: 0 });
    expect(tail[0].actor).toEqual({ type: "human", id: "governance.lead" });
    expect(events.filter((e) => e.action === "charter.proving_run.completed")).toHaveLength(3);
    expect(events.filter((e) => e.action === "charter.amendment.created").map((e) => e.detail.proposalId)).toEqual(["AMD-BETTERMENT_REMOVED-001", filed.id]);
    const verification = await meridian.verifyLedger();
    expect(verification.ok).toBe(true);
    expect(verification.count).toBe(events.length);
  });

  it("the accepted threshold routes the next such claim the way the run said, and older claims still reproduce", async () => {
    setDay(70);
    const next = await meridian.submitClaim(DEMO_SCENARIOS[0].buildSubmission(new Date(T0.getTime() + 70 * DAY)));
    expect(DEMO_SCENARIOS[0].id).toBe("clean-auto");
    expect(next.status).toBe("awaiting_human");
    const grade = next.grades.filter((g) => g.stage === "pre_decision").at(-1)!;
    expect(grade.charterVersion).toBe("1.1.0");
    expect(grade.routing.reasons).toContain("Payout $2,680.00 exceeds straight-through limit $2,500.00");

    // Claims graded under 1.0.0 and under 1.1.0 are both checked against their own version's routing.
    const later = await meridian.runProvingRun({ kind: "what_if", key: LIMIT, to: 100_000 }, "process.analyst");
    expect(later.charterVersion).toBe("1.1.0");
    expect(later.change).toMatchObject({ from: 250_000, to: 100_000 });
    expect(later.population).toEqual({ claims: 6, replayed: 6, notReplayable: 0, baselineMismatch: 0 });
    // The first clean-auto claim went straight through at $2,680 under 1.0.0; today's $2,500 limit would already gate it.
    expect(later.straightThrough.before).toEqual({ hits: 0, n: 6 });
    expect(later.flipped).toEqual([]);
    expect(later.notes.join(" ")).toContain("not evidence the change is safe");

    const charterPage = withoutStyles(await renderCharter());
    expect(charterPage).toContain("v1.1.0");
    expect(buttons(charterPage)).toEqual(["Accept", "Reject", "Run proving run again"]);
    expect((await meridian.verifyLedger()).ok).toBe(true);
  });

  it("no claim was modified by any of the runs", async () => {
    const claims = await meridian.listClaims();
    const snapshot = JSON.stringify(claims.map((c: ClaimRecord) => c).sort((a, b) => a.id.localeCompare(b.id)));
    const charters = JSON.stringify(await meridian.getCharter());
    await meridian.runProvingRun({ kind: "what_if", key: "routing.maxFraudScore", to: 0.1 }, "process.analyst");
    await meridian.runProvingRun({ kind: "what_if", key: "routing.minGradeScore", to: 95 }, "process.analyst");
    await meridian.runProvingRun({ kind: "amendment", amendmentId: betterment.id }, "process.analyst");
    expect(JSON.stringify((await meridian.listClaims()).sort((a, b) => a.id.localeCompare(b.id)))).toBe(snapshot);
    expect(JSON.stringify(await meridian.getCharter())).toBe(charters);
    expect((await meridian.listAmendments()).find((a) => a.id === betterment.id)).toEqual(betterment);
  });
});

describe("demo section: proving", () => {
  it("replays the open amendment, runs the what-if, files it, accepts it and shows the version bump", async () => {
    const { meridian: fresh } = await playDemoTimeline();
    const lines: string[] = [];
    await demoSection(fresh, createDemoIo({ write: (l) => lines.push(l), color: false }), []);
    const out = lines.join("\n");

    expect(lines[1]).toBe("▸ Proving Run");
    expect(out).toContain("Routing in force under charter v1.0.0: limit $5,000.00, minimum grade 85, fraud ceiling 0.25");
    expect(out).toContain("1. Proposed amendment AMD-BETTERMENT_REMOVED-001 (Detect betterment in estimates)");
    expect(out).toContain("PRV-001: Not measurable. Control CTRL-BETTERMENT-CHECK on step verify has no evaluator: cannot be measured by replay.");
    expect(out).toContain("2. What-if: straight-through payout limit $5,000.00 → $2,500.00");
    expect(out).toContain("PRV-002: 1 of 1 straight-through claim would have been routed to a person: straight-through 1 of 5 before, 0 of 5 after (5 of 5 claims replayed, 0 excluded as baseline mismatch).");
    expect(out).toContain("Payout $2,680.00 exceeds straight-through limit $2,500.00");
    expect(out).toContain("3. Filed AMD-WIF.AUTO_APPROVE_LIMIT-001 (impact study, proposed) by process.analyst with proving run PRV-002. Nothing has changed yet.");
    expect(out).toContain("Accepted by governance.lead: charter v1.0.0 → v1.1.0; limit in force $5,000.00 → $2,500.00.");
    expect(out).toMatch(/Ledger #\d+ charter\.amendment\.proving_cited: the acceptance cites PRV-002/);
    expect(out).toContain("replays routing, not what a reviewer would have decided");
    expect(out).not.toContain("%");
    expect(out).not.toMatch(/0 affected|root cause|happy path/i);

    expect((await fresh.getCharter()).version).toBe("1.1.0");
    expect((await fresh.verifyLedger()).ok).toBe(true);
    // The other proposal is left for a person: the section accepts only what it filed.
    expect((await fresh.listAmendments()).map((a) => [a.id, a.status]).sort()).toEqual([
      ["AMD-BETTERMENT_REMOVED-001", "proposed"],
      ["AMD-WIF.AUTO_APPROVE_LIMIT-001", "accepted"],
    ]);

    // Run again on the same store: the limit in force is now $2,500, so the section picks a tighter value and still ends cleanly.
    const again: string[] = [];
    await demoSection(fresh, createDemoIo({ write: (l) => again.push(l), color: false }), []);
    const second = again.join("\n");
    expect(second).toContain("2. What-if: straight-through payout limit $2,500.00 → $1,250.00");
    expect(second).toContain("charter v1.1.0 → v1.2.0");
    expect((await fresh.verifyLedger()).ok).toBe(true);
  });

  it("does not file a duplicate when the same change is already awaiting a decision: it replays and accepts the open one", async () => {
    const { meridian: fresh } = await playDemoTimeline();
    const open = await fresh.proposeThresholdAmendment({ key: LIMIT, to: 250_000, proposedBy: "someone.earlier" });
    const lines: string[] = [];
    await demoSection(fresh, createDemoIo({ write: (l) => lines.push(l), color: false }), []);
    const out = lines.join("\n");
    expect(out).toContain(`3. ${open.id} already proposes this change and is awaiting a decision; replaying it instead of filing a duplicate.`);
    expect(out).toContain("charter v1.0.0 → v1.1.0");
    expect(out).toMatch(/charter\.amendment\.proving_cited: the acceptance cites PRV-003/);
    expect((await fresh.listAmendments()).filter((a) => a.source === "impact_study").map((a) => [a.id, a.status])).toEqual([[open.id, "accepted"]]);
    expect((await fresh.verifyLedger()).ok).toBe(true);
  });

  it("honours --proving-limit and stops without filing when the value does not tighten the routing in force", async () => {
    const { meridian: fresh } = await playDemoTimeline();
    const lines: string[] = [];
    await demoSection(fresh, createDemoIo({ write: (l) => lines.push(l), color: false }), ["--proving-limit=9000"]);
    const out = lines.join("\n");
    expect(out).toContain("2. What-if: straight-through payout limit $5,000.00 → $9,000.00");
    expect(out).toContain("Not measurable.");
    expect(out).toContain("Nothing to file");
    expect((await fresh.getCharter()).version).toBe("1.0.0");
    expect((await fresh.listAmendments()).map((a) => a.id)).toEqual(["AMD-BETTERMENT_REMOVED-001"]);
  });
});
