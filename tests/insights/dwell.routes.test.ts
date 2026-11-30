/**
 * Dwell and Rework Assay — the two read-only routes, the page, and its components.
 *
 *   GET /api/insights/dwell, GET /api/insights/drivers[?target=]  run against a recording facade (so "read-only"
 *   is pinned by which methods were touched), with the wall clock faked, because the request boundary is the one
 *   place a route reads it;
 *   /insights/dwell  is rendered to static markup against a real service on a movable clock;
 *   DwellTable, GatePanel and BottleneckCallout are rendered over crafted reports.
 *
 * (The arithmetic is pinned in dwell.test.ts and drivers.test.ts; the Deviation Drivers card in drivers.test.ts.)
 */
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_NOW, makeInsightDeps } from "../helpers";
import { DEFAULT_PROCESS_CHARTER } from "@/agents/assayer/charter";
import type { MeridianService } from "@/core/service";
import type { AuditEvent, CalibrationEntry, ClaimRecord, CohortStatus, DriverRow, DriverTarget, DwellReport, ProcessCharter, StepDwell, StepId } from "@/core/types";
import { DEMO_SCENARIOS } from "@/data/scenarios";
import { analyseDrivers, DRIVER_TARGETS, type DriverAnalysis } from "@/insights/drivers";
import { computeDwell } from "@/insights/dwell";
import { buildEventLog } from "@/insights/event-log";
import { formatDateTime } from "@/lib/format";
import { makeClaimFixture } from "../ui/fixtures";

const state = vi.hoisted(() => ({ service: undefined as unknown }));
const banner = vi.hoisted(() => ({ calls: [] as { cohort: CohortStatus; liveClaims?: number }[] }));

// Keep the real runtime (the helpers build real services from it) and replace only the process singleton.
vi.mock("@/core/runtime", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/core/runtime")>()), getMeridian: () => state.service }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined, replace: () => undefined, back: () => undefined, prefetch: () => undefined }),
  usePathname: () => "/insights/dwell",
}));
// The frame's banner is wrapped, not replaced: the wrapper records the props the page passes and renders the real
// component inside a marked slot.
vi.mock("@/components/insights/frame", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/insights/frame")>();
  const react = await import("react");
  return {
    ...actual,
    SyntheticBanner: (props: { cohort: CohortStatus; liveClaims?: number }) => {
      banner.calls.push(props);
      return react.createElement("div", { "data-banner-slot": props.cohort.loaded ? "cohort" : "none" }, react.createElement(actual.SyntheticBanner, props));
    },
  };
});

const CHARTER = DEFAULT_PROCESS_CHARTER;
const T0 = Date.parse("2026-11-29T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();
/** The faked wall clock of the route tests: two days before the last event of the fixture ledger. */
const WALL = new Date("2026-12-01T12:00:00.000Z");

const HOSTILE_ID = `CLM-"><script>alert(1)</script>`;
const HOSTILE_LOSS = `<img src=x onerror=alert(1)>`;

/* ───────────────────────────── A small fixture store ───────────────────────────── */

let seq = 0;
function row(claimId: string, action: string, step: StepId, at: number, actor: AuditEvent["actor"] = { type: "agent", id: `${step}-agent` }, detail: Record<string, unknown> = {}): AuditEvent {
  seq += 1;
  return { seq, id: `evt_${seq}`, ts: iso(at), claimId, actor, action, category: "workflow", step, mode: "system", detail: { attempt: 1, ...detail }, prevHash: "", hash: "" };
}
const QUEUE: AuditEvent["actor"] = { type: "human", id: "review-queue" };
const KIM: AuditEvent["actor"] = { type: "human", id: "adjuster.kim" };
const SYSTEM: AuditEvent["actor"] = { type: "system", id: "orchestrator" };

const intake = (lossType: string, lineOfBusiness: string) => ({ lossType, lineOfBusiness }) as unknown as ClaimRecord["intake"];

/** C1 decided after two days with one information request; C2 (hostile id, late decision clock) after four; C3 (cohort) still waiting. */
function fixtureStore(): { claims: ClaimRecord[]; events: AuditEvent[]; calibrations: CalibrationEntry[] } {
  seq = 0;
  const c1 = makeClaimFixture({ id: "CLM-2026-000001", status: "closed", intake: intake("water_damage", "homeowners") });
  const c2 = makeClaimFixture({ id: HOSTILE_ID, status: "closed", intake: intake(HOSTILE_LOSS, "homeowners") });
  c2.compliance.clocks = c2.compliance.clocks.map((c) => (c.key === "decision_21d" ? { ...c, dueAt: "2026-11-25T12:00:00.000Z" } : c));
  const c3 = makeClaimFixture({ id: "CLM-2026-000003", intake: intake("collision", "auto") });
  c3.submission = { ...c3.submission, channel: "phone", scenario: "cohort:probe-003" };

  const events = [
    row(c1.id, "step.started", "intake", T0),
    row(c1.id, "step.completed", "intake", T0, undefined, { durationMs: 0 }),
    row(c1.id, "step.started", "human_review", T0, SYSTEM),
    row(c1.id, "step.waiting", "human_review", T0, QUEUE),
    row(c1.id, "review.info_requested", "human_review", T0 + DAY, KIM),
    row(c1.id, "step.completed", "human_review", T0 + 2 * DAY, KIM, { durationMs: 2 * DAY }),
    row(c1.id, "step.started", "payment", T0 + 2 * DAY),
    row(c1.id, "step.completed", "payment", T0 + 2 * DAY, undefined, { durationMs: 0 }),
    row(c2.id, "step.started", "intake", T0),
    row(c2.id, "step.completed", "intake", T0, undefined, { durationMs: 0 }),
    row(c2.id, "step.started", "human_review", T0, SYSTEM),
    row(c2.id, "step.waiting", "human_review", T0, QUEUE),
    row(c2.id, "step.completed", "human_review", T0 + 4 * DAY, KIM, { durationMs: 4 * DAY }),
    row(c3.id, "step.started", "intake", T0 + DAY),
    row(c3.id, "step.completed", "intake", T0 + DAY, undefined, { durationMs: 0 }),
    row(c3.id, "step.started", "human_review", T0 + DAY, SYSTEM),
    row(c3.id, "step.waiting", "human_review", T0 + DAY, QUEUE),
  ];
  const calibrations: CalibrationEntry[] = [
    {
      id: "cal_1",
      claimId: c1.id,
      at: iso(T0 + 2 * DAY),
      reviewer: "adjuster.kim",
      agentRecommendation: { recommendation: "approve", payoutCents: 100_000 },
      humanDecision: { decision: "deny", payoutCents: 0 },
      agreed: false,
      delta: "Reviewer denied",
    },
    {
      id: "cal_2",
      claimId: c2.id,
      at: iso(T0 + 4 * DAY),
      reviewer: "adjuster.kim",
      agentRecommendation: { recommendation: "approve", payoutCents: 100_000 },
      humanDecision: { decision: "approve", payoutCents: 100_000 },
      agreed: true,
      delta: "Agreed",
    },
  ];
  return { claims: [c1, c2, c3], events, calibrations };
}

/** The last event of the fixture ledger: later than the faked wall clock, as demo and cohort history is. */
const LEDGER_END = iso(T0 + 4 * DAY);

const READS = ["listClaims", "listAudit", "getCharter", "listCalibrations", "cohortStatus"] as const;
type Read = (typeof READS)[number];

/** A facade that answers the five reads and records every member a route touches, so a write would show up by name. */
function recordingFacade(store = fixtureStore(), cohort: CohortStatus = { loaded: false }) {
  const fns: Record<Read, ReturnType<typeof vi.fn>> = {
    listClaims: vi.fn(async () => store.claims),
    listAudit: vi.fn(async () => store.events),
    getCharter: vi.fn(async () => CHARTER),
    listCalibrations: vi.fn(async () => store.calibrations),
    cohortStatus: vi.fn(async () => cohort),
  };
  const touched: string[] = [];
  const service = new Proxy(fns as Record<string, unknown>, {
    get(target, prop) {
      if (typeof prop === "string" && prop !== "then") touched.push(prop);
      return Reflect.get(target, prop) as unknown;
    },
  });
  state.service = service;
  return { fns, touched, store };
}

const req = (url: string, headers: Record<string, string> = {}) => new Request(`http://localhost${url}`, { headers });
const getDwell = async () => (await import("@/app/api/insights/dwell/route")).GET();
const getDrivers = async (query = "", headers: Record<string, string> = {}) => (await import("@/app/api/insights/drivers/route")).GET(req(`/api/insights/drivers${query}`, headers));
const plain = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Markup without stylesheets, tags and entity noise: the words a reader sees. */
const textOf = (html: string) =>
  html
    .replace(/<style[\s\S]*?<\/style>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

beforeEach(() => {
  banner.calls.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env.MERIDIAN_ADMIN_TOKEN;
  state.service = undefined;
});

/* ───────────────────────────── GET /api/insights/dwell ───────────────────────────── */

describe("GET /api/insights/dwell", () => {
  it("returns the report computed from the Trace Register, with the charter version, cohort status and synthetic share", async () => {
    const { store } = recordingFacade();
    const res = await getDwell();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { charterVersion: string; cohort: CohortStatus; synthetic: unknown; dwell: DwellReport; caveats: string[] };
    expect(Object.keys(body).sort()).toEqual(["caveats", "charterVersion", "cohort", "dwell", "synthetic"]);
    expect(body.charterVersion).toBe(CHARTER.version);
    expect(body.cohort).toEqual({ loaded: false });
    expect(body.synthetic).toEqual({ hits: 1, n: 3 });
    expect(body.dwell).toEqual(plain(computeDwell(buildEventLog(store.claims, store.events, CHARTER), CHARTER)));
    // The numbers themselves, not only agreement with the function: two decided waits of 2 and 4 days, one open.
    expect(body.dwell.gate).toEqual({ decided: 2, open: 1, dwell: { n: 2, medianMs: 2 * DAY, p90Ms: 4 * DAY, maxMs: 4 * DAY }, infoLoops: 1 });
    expect(body.dwell.rework).toEqual({ hits: 0, n: 3 });
    expect(body.dwell.bottleneck?.step).toBe("human_review");
    expect(body.dwell.steps.map((s) => s.step)).toEqual(CHARTER.nodes.map((n) => n.id));
  });

  it("labels gate dwell as queue plus handling, in the bottleneck basis and in the caveats", async () => {
    recordingFacade();
    const body = (await (await getDwell()).json()) as { dwell: DwellReport; caveats: string[] };
    expect(body.dwell.bottleneck?.basis).toContain("queue plus handling");
    expect(body.caveats.join(" ")).toContain("Gate dwell is queue plus handling");
    expect(body.caveats.join(" ")).toContain("Reviewer pick-up time is not recorded");
    expect(body.caveats.join(" ")).toContain("targets written into the Process Charter by its authors, not benchmarks");
  });

  it("reports a simulated clock as frozen with automated processing null, never 0, and says so", async () => {
    recordingFacade();
    const text = await (await getDwell()).text();
    const body = JSON.parse(text) as { dwell: DwellReport; caveats: string[] };
    expect(body.dwell.clock).toBe("frozen");
    const automated = body.dwell.steps.filter((s) => s.agent !== "human");
    expect(automated.filter((s) => s.executions > 0).length).toBeGreaterThan(0);
    for (const s of automated) expect(s.processing).toBeNull();
    // The person's time at the gate spans clock moves and is still reported.
    expect(body.dwell.steps.find((s) => s.step === "human_review")?.processing).toEqual({ n: 2, medianMs: 2 * DAY, p90Ms: 4 * DAY, maxMs: 4 * DAY });
    expect(body.caveats.join(" ")).toContain("automated processing time is not measured (null)");
    expect(text).not.toContain('"medianMs":0,"p90Ms":0,"maxMs":0},"waitBefore":null');
  });

  it("says the distribution is scripted whenever the store holds cohort claims or the cohort marker", async () => {
    recordingFacade();
    expect(((await (await getDwell()).json()) as { caveats: string[] }).caveats.join(" ")).toContain("are scripted, so the dwell distribution is authored, not observed");

    const live = fixtureStore();
    live.claims[2].submission = { ...live.claims[2].submission, scenario: "clean-auto" };
    recordingFacade(live);
    const body = (await (await getDwell()).json()) as { synthetic: unknown; caveats: string[] };
    expect(body.synthetic).toEqual({ hits: 0, n: 3 });
    expect(body.caveats.join(" ")).not.toContain("scripted");

    const cohort: CohortStatus = { loaded: true, seed: 7, claims: 70, plantedEffects: ["3 reviews decided after the decision clock"] };
    recordingFacade(live, cohort);
    const marked = (await (await getDwell()).json()) as { cohort: CohortStatus; caveats: string[] };
    expect(marked.cohort).toEqual(cohort);
    expect(marked.caveats.join(" ")).toContain("scripted");
  });

  it("reports shares as counts: no percentage anywhere in the payload, and none of the words the pages avoid", async () => {
    recordingFacade();
    const text = await (await getDwell()).text();
    expect(text).not.toContain("%");
    expect(text).not.toMatch(/percent|rate"/i);
    expect(text.toLowerCase()).not.toContain("root cause");
    expect(text.toLowerCase()).not.toContain("happy path");
  });

  it("an empty store is a valid, empty report", async () => {
    recordingFacade({ claims: [], events: [], calibrations: [] });
    const res = await getDwell();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { synthetic: unknown; dwell: DwellReport };
    expect(body.synthetic).toEqual({ hits: 0, n: 0 });
    expect(body.dwell).toMatchObject({ clock: "measured", gate: { decided: 0, open: 0, dwell: null, infoLoops: 0 }, rework: { hits: 0, n: 0 }, bottleneck: null });
    expect(body.dwell.steps).toHaveLength(CHARTER.nodes.length);
  });

  it("returns a hostile claim id's data as JSON, and never the id itself (the report is per step, not per claim)", async () => {
    recordingFacade();
    const res = await getDwell();
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    const text = await res.text();
    expect(text).not.toContain("<script>");
    expect(text).not.toContain("CLM-");
  });

  it("is read-only: it touches the four reads it needs and nothing else", async () => {
    const { touched, fns } = recordingFacade();
    expect((await getDwell()).status).toBe(200);
    expect([...new Set(touched)].sort()).toEqual(["cohortStatus", "getCharter", "listAudit", "listClaims"]);
    // The whole ledger, not a page of it.
    expect(fns.listAudit).toHaveBeenCalledWith();
  });

  it("is unguarded like the other GETs: no token is needed even when one is configured", async () => {
    process.env.MERIDIAN_ADMIN_TOKEN = "s3cret-token";
    recordingFacade();
    expect((await getDwell()).status).toBe(200);
  });

  it("maps an unexpected failure to an opaque 500", async () => {
    const { fns } = recordingFacade();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    fns.listAudit.mockRejectedValue(new Error("disk on fire at /var/data/audit.json"));
    const res = await getDwell();
    expect(res.status).toBe(500);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("internal_error");
    expect(JSON.stringify(body)).not.toContain("disk on fire");
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("exports GET only, on the Node runtime, uncached", async () => {
    const mod = (await import("@/app/api/insights/dwell/route")) as Record<string, unknown>;
    expect(Object.keys(mod).sort()).toEqual(["GET", "dynamic", "runtime"]);
    expect(mod.runtime).toBe("nodejs");
    expect(mod.dynamic).toBe("force-dynamic");
  });
});

/* ───────────────────────────── GET /api/insights/drivers ───────────────────────────── */

describe("GET /api/insights/drivers", () => {
  type Body = { charterVersion: string; cohort: CohortStatus; synthetic: unknown; label: string; meaning: string; assessedOver: string; drivers: DriverAnalysis; caveats: string[] };
  const fake = () => vi.useFakeTimers({ toFake: ["Date"], now: WALL });
  const expected = (store: ReturnType<typeof fixtureStore>, target: DriverTarget, asOf: string) =>
    plain(analyseDrivers(buildEventLog(store.claims, store.events, CHARTER).cases, store.claims, store.calibrations, CHARTER, target, new Date(asOf)));

  it("defaults to any deviation and returns the analysis with what the target means and who it is assessed over", async () => {
    fake();
    const { store } = recordingFacade();
    const res = await getDrivers();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Body;
    expect(Object.keys(body).sort()).toEqual(["assessedOver", "caveats", "charterVersion", "cohort", "drivers", "label", "meaning", "synthetic"]);
    expect(body.charterVersion).toBe(CHARTER.version);
    expect(body.synthetic).toEqual({ hits: 1, n: 3 });
    expect(body.label).toBe("Any deviation");
    expect(body.assessedOver).toBe("every claim");
    expect(body.meaning).toMatch(/conformance replay/);
    expect(body.drivers.target).toBe("any_deviation");
    expect(body.drivers).toEqual(expected(store, "any_deviation", LEDGER_END));
    expect(Object.keys(body.drivers).sort()).toEqual(["asOf", "compared", "constant", "excluded", "notAssessed", "population", "rows", "target"]);
  });

  it.each(DRIVER_TARGETS.map((t) => [t]))("target=%s returns that target's analysis", async (target) => {
    fake();
    const { store } = recordingFacade();
    const res = await getDrivers(`?target=${target}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Body;
    expect(body.drivers).toEqual(expected(store, target, LEDGER_END));
    for (const r of body.drivers.rows) {
      expect(Object.keys(r).sort()).toEqual(["attribute", "differencePts", "inGroup", "rest", "support", "value"]);
      expect(r.inGroup.n + r.rest.n).toBe(body.drivers.population.n);
      // Three claims: no row can have five on each side.
      expect(r.support).toBe("anecdotal");
    }
  });

  it("assesses each target over the claims it applies to", async () => {
    fake();
    recordingFacade();
    const population = async (target: DriverTarget) => ((await (await getDrivers(`?target=${target}`)).json()) as Body).drivers;
    // The hostile claim's decision clock ran out on 2026-11-25 and is still open.
    expect((await population("sla_breach")).population).toEqual({ hits: 1, n: 3 });
    // Two claims have a final human decision; one of them was overridden. The third is not assessed.
    expect(await population("reviewer_override")).toMatchObject({ population: { hits: 1, n: 2 }, notAssessed: 1 });
    // No fixture claim carries a pre-decision grade.
    expect(await population("sent_to_human")).toMatchObject({ population: { hits: 0, n: 0 }, notAssessed: 3, rows: [] });
    expect((await population("rework")).population).toEqual({ hits: 0, n: 3 });
  });

  it.each([["root_cause"], ["__proto__"], ["constructor"], ["toString"], ["sla_breach,rework"], ["sla-breach"], ["../sla_breach"], ["<script>alert(1)</script>"], ["any_deviation%00"]])(
    "target=%s is a 400 that does not echo the value, decided before the store is read",
    async (raw) => {
      const { touched } = recordingFacade();
      const res = await getDrivers(`?target=${encodeURIComponent(raw)}`);
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toMatch(/^application\/json/);
      const body = (await res.json()) as { code: string; error: string; issues: { path: string; message: string }[] };
      expect(body.code).toBe("validation_error");
      expect(body.issues).toEqual([{ path: "target", message: "unknown target" }]);
      expect(body.error).toBe("target must be one of: any_deviation, sent_to_human, reviewer_override, sla_breach, rework");
      expect(JSON.stringify(body)).not.toContain(raw);
      expect(touched).toEqual([]);
    },
  );

  it("a repeated target parameter is a 400, not a silent choice of the first", async () => {
    const { touched } = recordingFacade();
    const res = await getDrivers("?target=rework&target=sla_breach");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { issues: { path: string }[] }).issues.map((i) => i.path)).toEqual(["target"]);
    expect(touched).toEqual([]);
  });

  it("accepts a target whatever its case and surrounding spaces, and an empty one as the default", async () => {
    recordingFacade();
    expect(((await (await getDrivers("?target=%20SLA_Breach%20")).json()) as Body).drivers.target).toBe("sla_breach");
    expect(((await (await getDrivers("?target=")).json()) as Body).drivers.target).toBe("any_deviation");
  });

  it("evaluates open clocks as of the latest of the wall clock, the cohort's simulated clock and the last ledger event", async () => {
    fake();
    // Wall clock 2026-12-01, ledger ends 2026-12-03: the ledger wins. Only the planted late clock is a breach.
    recordingFacade();
    const byLedger = ((await (await getDrivers("?target=sla_breach")).json()) as Body).drivers;
    expect(byLedger.asOf).toBe(LEDGER_END);
    expect(byLedger.population).toEqual({ hits: 1, n: 3 });

    // A cohort whose simulated clock ends on 2027-01-18: every fixture decision clock (due 2026-12-20) has lapsed by then.
    recordingFacade(fixtureStore(), { loaded: true, endsAt: "2027-01-18T12:00:00.000Z" });
    const byCohort = ((await (await getDrivers("?target=sla_breach")).json()) as Body).drivers;
    expect(byCohort.asOf).toBe("2027-01-18T12:00:00.000Z");
    expect(byCohort.population).toEqual({ hits: 3, n: 3 });

    // A wall clock later than both wins again.
    vi.setSystemTime(new Date("2027-06-01T00:00:00.000Z"));
    const byWall = ((await (await getDrivers("?target=sla_breach")).json()) as Body).drivers;
    expect(byWall.asOf).toBe("2027-06-01T00:00:00.000Z");

    // Before anything is late: wall clock and ledger both earlier than the first due date.
    vi.setSystemTime(new Date("2026-11-01T00:00:00.000Z"));
    const early = fixtureStore();
    early.events = early.events.map((e) => ({ ...e, ts: "2026-11-20T12:00:00.000Z" }));
    recordingFacade(early);
    const before = ((await (await getDrivers("?target=sla_breach")).json()) as Body).drivers;
    expect(before.asOf).toBe("2026-11-20T12:00:00.000Z");
    expect(before.population).toEqual({ hits: 0, n: 3 });
  });

  it("carries the limits with the numbers: one attribute at a time, no significance test, the evaluation time, scripted data", async () => {
    fake();
    recordingFacade();
    const body = (await (await getDrivers("?target=sla_breach")).json()) as Body;
    const caveats = body.caveats.join(" ");
    // One of three claims met the target: whatever the rows say rests on that claim, and the payload leads with it.
    expect(body.caveats[0]).toBe("Only 1 of the 3 assessed claims met this target, so every difference rests on that one claim, whatever a row's support label says.");
    expect(caveats).toContain("one attribute at a time");
    expect(caveats).toContain("combination of attributes can behave differently");
    expect(caveats).toContain("No significance test is applied");
    expect(caveats).toContain("a place to look, not an explanation");
    expect(caveats).toContain(`evaluated as of ${LEDGER_END}`);
    // The fixture holds one cohort claim.
    expect(caveats).toContain("scripted");
    const text = JSON.stringify(body).toLowerCase();
    expect(text).not.toContain("root cause");
    expect(text).not.toContain("root_cause");
    expect(text).not.toContain("significant difference");
  });

  it("returns a hostile attribute value as data in a JSON document", async () => {
    fake();
    recordingFacade();
    const res = await getDrivers("?target=sla_breach");
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    const body = (await res.json()) as Body;
    const hostile = body.drivers.rows.find((r: DriverRow) => r.attribute === "lossType" && r.value === HOSTILE_LOSS);
    expect(hostile).toMatchObject({ inGroup: { hits: 1, n: 1 }, rest: { hits: 0, n: 2 }, differencePts: 100, support: "anecdotal" });
  });

  it("is read-only: it touches the five reads it needs and nothing else", async () => {
    const { touched, fns } = recordingFacade();
    expect((await getDrivers("?target=rework")).status).toBe(200);
    expect([...new Set(touched)].sort()).toEqual(["cohortStatus", "getCharter", "listAudit", "listCalibrations", "listClaims"]);
    expect(fns.listAudit).toHaveBeenCalledWith();
  });

  it("is unguarded like the other GETs: a cross-site request without a token is served even when a token is configured", async () => {
    process.env.MERIDIAN_ADMIN_TOKEN = "s3cret-token";
    recordingFacade();
    const res = await getDrivers("?target=rework", { "sec-fetch-site": "cross-site", origin: "https://elsewhere.example" });
    expect(res.status).toBe(200);
  });

  it("maps an unexpected failure to an opaque 500", async () => {
    const { fns } = recordingFacade();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fns.listCalibrations.mockRejectedValue(new Error("boom at /var/data"));
    const res = await getDrivers("?target=reviewer_override");
    expect(res.status).toBe(500);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("internal_error");
    expect(JSON.stringify(body)).not.toContain("boom");
  });

  it("exports GET only, on the Node runtime, uncached", async () => {
    const mod = (await import("@/app/api/insights/drivers/route")) as Record<string, unknown>;
    expect(Object.keys(mod).sort()).toEqual(["GET", "dynamic", "runtime"]);
    expect(mod.runtime).toBe("nodejs");
    expect(mod.dynamic).toBe("force-dynamic");
  });
});

/* ───────────────────────────── /insights/dwell ───────────────────────────── */

type Params = Record<string, string | string[] | undefined>;

async function renderPage(params: Params = {}): Promise<string> {
  const Page = (await import("@/app/insights/dwell/page")).default as (props: { searchParams?: Promise<Params> }) => Promise<ReactElement>;
  return renderToStaticMarkup(await Page({ searchParams: Promise.resolve(params) }));
}

/**
 * Three claims on a movable clock: clean-auto goes straight through and its payout is later returned and re-issued;
 * suspicious-theft waits five days at the gate with one information request, then is denied; water-damage-home is
 * still waiting. The service's clock ends six days after TEST_NOW, so its ledger is dated after the wall clock.
 */
async function scriptedService(): Promise<{ meridian: MeridianService; deps: ReturnType<typeof makeInsightDeps>["deps"]; tick: (ms: number) => void }> {
  let clock = TEST_NOW.getTime();
  const { meridian, deps } = makeInsightDeps({ now: () => new Date(clock) });
  const submission = (id: string) => {
    const scenario = DEMO_SCENARIOS.find((s) => s.id === id);
    if (!scenario) throw new Error(`scenario ${id} missing`);
    return scenario.buildSubmission(new Date(clock));
  };
  const auto = await meridian.submitClaim(submission("clean-auto"));
  const theft = await meridian.submitClaim(submission("suspicious-theft"));
  await meridian.submitClaim(submission("water-damage-home"));
  clock += 2 * DAY;
  await meridian.recordHumanReview(theft.id, { reviewer: "siu.ortega", decision: "request_info", infoRequested: ["Police report number"], reasonCode: "DUTIES_AFTER_LOSS_REQUEST" });
  clock += 3 * DAY;
  await meridian.recordHumanReview(theft.id, { reviewer: "siu.ortega", decision: "deny", denialProvision: "HO-3 Section I — Conditions: Duties After Loss", reasonCode: "DUTIES_AFTER_LOSS" });
  clock += DAY;
  await meridian.applyPayoutUpdate(auto.payment?.outboundPaymentId ?? "", "returned", "Account closed");
  await meridian.advance(auto.id);
  state.service = meridian;
  return { meridian, deps, tick: (ms) => (clock += ms) };
}

describe("/insights/dwell on an empty store", () => {
  it("renders the frame and says there is nothing to measure, instead of tables of zeros", async () => {
    const { meridian } = makeInsightDeps();
    state.service = meridian;
    const html = await renderPage();
    const text = textOf(html);
    expect(text).toContain("Dwell and Rework");
    expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*href="\/insights\/dwell"|<a[^>]*href="\/insights\/dwell"[^>]*aria-current="page"/);
    expect(text).toContain("No claims yet");
    expect(text).toContain("No claims to compare");
    expect(html).not.toContain("<caption>");
    expect(html).not.toContain("<table");
    expect(text).not.toContain("Largest median wait");
    expect(text).not.toContain("Review gate");
    expect(html).toContain('<div data-banner-slot="none"></div>');
    expect(banner.calls).toEqual([{ cohort: { loaded: false }, liveClaims: 0 }]);
  });
});

describe("/insights/dwell over a store with a gate wait, an information request and a returned payout", () => {
  it("renders the captioned per-step table with unmeasured processing in words and rework as counts", async () => {
    const { meridian } = await scriptedService();
    const html = await renderPage();
    const text = textOf(html);
    expect(html).toMatch(/<caption>Dwell and rework per step over 3 claims, against charter v1\.0\.0\./);
    expect(text).toContain("Clock: simulated. Time does not move inside a run, so automated processing time is not measured.");
    // Nine automated steps completed at least once: each says "not measured", none says 0 ms.
    expect(html.match(/<span class="dw-unmeasured">not measured on a simulated clock<\/span>/g)).toHaveLength(9);
    // No cell of the table prints a zero duration for them (the note below the table explains the 0 ms artefact).
    const rows = textOf(/<tbody>([\s\S]*?)<\/tbody>/.exec(html)?.[1] ?? "missing");
    expect(rows).not.toMatch(/\b0 ms\b/);
    expect(rows).not.toMatch(/not measured on a simulated clock\s+(?:<|&lt;) 1 s p90 (?:<|&lt;) 1 s · n = \d+ (?:<|&lt;) 1 s/);
    expect(text).toContain("every automated step recorded 0 ms. That is an artefact of the clock and is shown as not measured, never as zero.");
    // One row header per charter step, with its id; agents by the display names the service gives.
    for (const node of CHARTER.nodes) expect(html).toContain(`<span class="dw-id">${node.id}</span>`);
    expect(text).toContain("Human reviewer");
    const onCharter = new Set<string>(CHARTER.nodes.map((n) => n.agent));
    const named = meridian.agents().filter((a) => onCharter.has(a.id));
    expect(named.length).toBeGreaterThanOrEqual(6);
    for (const agent of named) expect(text).toContain(agent.name);
    // The returned payout: payment, settlement and close each repeated on one of three claims.
    expect(html.match(/<span aria-hidden="true">↻<\/span>/g)).toHaveLength(3);
    expect(text).toContain("1 of 3");
    expect(text).toContain("Claims with rework");
    expect(text).toContain("A retry after a failed attempt is not rework.");
  });

  it("labels the gate's dwell 'queue plus handling' wherever it appears", async () => {
    await scriptedService();
    const text = textOf(await renderPage());
    expect(text).toContain("Dwell is queue plus handling: pick-up time is not recorded");
    expect(text).toContain("Dwell is queue plus handling. It runs from the claim entering the review queue to the decision.");
    expect(text).toContain("The moment a reviewer picks a claim up is not recorded, so time spent waiting cannot be separated from time spent deciding.");
    expect(text).toMatch(/Dwell, median 5\.0 d queue plus handling/);
    expect(text).toMatch(/Dwell, 90th percentile 5\.0 d queue plus handling · longest 5\.0 d/);
    // The gate row of the step table carries the same label under its processing time.
    expect(text).toMatch(/5\.0 d p90 5\.0 d · n = 1 queue plus handling/);
    // The bottleneck callout names the gate and what the figure includes.
    expect(text).toContain("Largest median wait: Human review gate human_review");
    expect(text).toContain("Median gate dwell 5.0 d over 1 decided wait");
    expect(text).toContain("queue plus handling, because reviewer pick-up time is not recorded");
    expect(text).toContain("It is a measurement of where time went, not a finding about why.");
    expect(text.match(/queue plus handling/gi)?.length).toBeGreaterThanOrEqual(6);
  });

  it("shows the gate panel: decided, information requests, and open waits counted but not timed", async () => {
    await scriptedService();
    const text = textOf(await renderPage());
    expect(text).toMatch(/Decided after waiting 1 /);
    expect(text).toMatch(/Information requests 1 /);
    expect(text).toMatch(/Still waiting 1 counted, not timed/);
    expect(text).toContain("An information request does not restart the wait");
    expect(text).toContain("1 claim is waiting now.");
    expect(text).toContain("1 gate pass had no recorded wait");
    expect(text).toContain("With fewer than 10 decided waits the 90th percentile is the longest wait.");
  });

  it("says charter durations are targets, not benchmarks, and that the sample is small", async () => {
    await scriptedService();
    const text = textOf(await renderPage());
    expect(text).toContain("They are targets, not benchmarks");
    expect(text).toContain("says nothing about whether the target is right");
    expect(text).toContain("Small sample: 3 claims.");
    // The gate's five days against the charter's one-day target.
    expect(text).toContain("5.0× target");
    expect(text).toContain("target 1.0 d");
  });

  it("prints no percentage for a small sample and never says 'root cause' or 'happy path'", async () => {
    await scriptedService();
    for (const target of [undefined, ...DRIVER_TARGETS]) {
      const html = await renderPage(target ? { target } : {});
      expect(textOf(html)).not.toContain("%");
      expect(textOf(html)).not.toMatch(/\d\s*pts/);
      expect(html.toLowerCase()).not.toContain("root cause");
      expect(html.toLowerCase()).not.toContain("root-cause");
      expect(html.toLowerCase()).not.toContain("happy path");
    }
  });

  it("renders the Deviation Drivers card with the five targets as links and the default one current", async () => {
    await scriptedService();
    const html = await renderPage();
    const text = textOf(html);
    for (const target of DRIVER_TARGETS) expect(html).toContain(`href="/insights/dwell?target=${target}#drivers"`);
    const current = [...html.matchAll(/<a[^>]*aria-current="page"[^>]*>/g)].map((m) => m[0]);
    // One current link in the section navigation, one among the targets.
    expect(current).toHaveLength(2);
    expect(current.some((a) => a.includes("target=any_deviation#drivers"))).toBe(true);
    expect(html).toContain('id="drivers"');
    expect(text).toContain("one attribute at a time");
    expect(text).toContain("No significance test is applied");
    expect(text).toContain("a place to look, not an explanation");
    expect(text).toContain("Anecdotal");
    expect(text).toContain("of 3 claims met the target");
    expect(html).toContain('href="/api/insights/dwell"');
    expect(html).toContain('href="/api/insights/drivers?target=any_deviation"');
    expect(text).not.toContain("Scripted in the Proving Cohort");
    expect(html).toContain('<div data-banner-slot="none"></div>');
    expect(banner.calls.at(-1)?.liveClaims).toBe(3);
  });

  it("follows ?target=, and falls back to the default with a notice for anything that is not a target", async () => {
    await scriptedService();
    const sla = await renderPage({ target: "sla_breach" });
    expect([...sla.matchAll(/<a[^>]*aria-current="page"[^>]*>/g)].some((m) => m[0].includes("target=sla_breach#drivers"))).toBe(true);
    expect(textOf(sla)).toContain("SLA breach. A regulatory clock on the claim was satisfied late, or is overdue as of the evaluation time.");
    expect(sla).toContain('href="/api/insights/drivers?target=sla_breach"');
    expect(textOf(sla)).not.toContain("That target is not one of the five");

    for (const bad of ["root_cause", "<script>alert(1)</script>", ["rework", "sla_breach"], "__proto__"]) {
      const html = await renderPage({ target: bad });
      expect(textOf(html)).toContain("That target is not one of the five listed above. Showing Any deviation instead.");
      expect([...html.matchAll(/<a[^>]*aria-current="page"[^>]*>/g)].some((m) => m[0].includes("target=any_deviation#drivers"))).toBe(true);
      // The rejected value is not reflected into the page.
      expect(html).not.toContain("root_cause");
      expect(html).not.toContain("alert(1)");
      expect(html).not.toContain("__proto__");
    }
  });

  it("evaluates open clocks where the recorded history ends when that is later than the wall clock, and at the wall clock otherwise", async () => {
    const { meridian } = await scriptedService();
    const events = await meridian.listAudit();
    const last = events.reduce((max, e) => Math.max(max, Date.parse(e.ts)), 0);
    // The ledger runs six days past the wall clock (TEST_NOW is the real time this file loaded).
    expect(last).toBeGreaterThan(Date.now());
    const ledgerText = textOf(await renderPage({ target: "sla_breach" }));
    expect(ledgerText).toContain(`Open regulatory clocks are evaluated as of ${formatDateTime(iso(last))}`);

    // Two years on, with nothing new in the ledger, the wall clock is the later of the two: the claim still
    // waiting at the gate now has lapsed clocks, and the page says when it looked.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(last + 730 * DAY) });
    const laterText = textOf(await renderPage({ target: "sla_breach" }));
    expect(laterText).toContain(`Open regulatory clocks are evaluated as of ${formatDateTime(iso(last + 730 * DAY))}`);
    const met = (text: string) => Number(/Assessed over every claim: (\d+) of 3 claims/.exec(text)?.[1]);
    expect(met(laterText)).toBeGreaterThan(met(ledgerText));
    // Targets that do not depend on time do not print an evaluation time.
    expect(textOf(await renderPage({ target: "rework" }))).not.toContain("evaluated as of");
  });

  it("writes nothing: rendering the page leaves the ledger as it was", async () => {
    const { meridian } = await scriptedService();
    const before = (await meridian.listAudit()).length;
    await renderPage();
    await renderPage({ target: "reviewer_override" });
    expect((await meridian.listAudit()).length).toBe(before);
    expect((await meridian.verifyLedger()).ok).toBe(true);
  });
});

describe("/insights/dwell with a synthetic cohort", () => {
  const cohort: CohortStatus = {
    loaded: true,
    generator: "proving-cohort/1",
    seed: 7,
    waves: 2,
    claims: 70,
    dayZero: "2026-11-29T12:00:00.000Z",
    endsAt: "2027-01-18T12:00:00.000Z",
    plantedEffects: ["3 reviews decided after the decision clock"],
  };

  it("shows the banner and says on the table, the gate panel and the card that the effects are scripted", async () => {
    const { meridian } = await scriptedService();
    const base = DEMO_SCENARIOS.find((s) => s.id === "lapsed-policy")?.buildSubmission(TEST_NOW);
    if (!base) throw new Error("scenario missing");
    await meridian.submitClaim({ ...base, scenario: "cohort:probe-001" });
    vi.spyOn(meridian, "cohortStatus").mockResolvedValue(cohort);

    const html = await renderPage();
    const text = textOf(html);
    expect(banner.calls).toHaveLength(1);
    expect(banner.calls[0].cohort).toEqual(cohort);
    // Three scripted claims are live; the fourth carries a "cohort:" scenario.
    expect(banner.calls[0].liveClaims).toBe(3);
    expect(html).toContain('data-banner-slot="cohort"');
    expect(html).not.toContain('<div data-banner-slot="cohort"></div>');
    expect(text).toMatch(/seed\W{0,3}7\b/i);
    expect(text).toContain("3 reviews decided after the decision clock");
    // Once on the step table, once on the gate panel.
    expect(text.match(/Scripted in the Proving Cohort\./g)).toHaveLength(2);
    expect(text).toContain("Reviewer delays, late reviews and information requests are authored by the cohort schedule");
    expect(text).toContain("it is not an observation of how long reviewers take");
    expect(text).toContain("the payout reversals behind the rework counts are planted");
    expect(text).toContain("late reviews, payout reversals and reviewer decisions are scripted");
    // The cohort's simulated clock ends after this store's own history, so open clocks are evaluated there.
    expect(text).toContain("Open regulatory clocks are evaluated as of Jan 18, 2027, 12:00 UTC");
  });
});

describe("Dwell and Rework over a sampled Proving Cohort (the real seeder, real banner)", () => {
  it("the routes and the page label everything as scripted and evaluate open clocks at the end of the simulated clock", async () => {
    const { meridian } = makeInsightDeps();
    const seeded = await meridian.seedCohort({ sample: 8, waves: 1 });
    expect(seeded.ledgerOk).toBe(true);
    state.service = meridian;
    const cohort = await meridian.cohortStatus();
    expect(cohort.loaded).toBe(true);
    const claims = await meridian.listClaims();
    const before = (await meridian.listAudit()).length;

    // Route: every claim is synthetic, the clock is simulated, and the payload says the distribution is authored.
    const dwell = (await (await getDwell()).json()) as { cohort: CohortStatus; synthetic: { hits: number; n: number }; dwell: DwellReport; caveats: string[] };
    expect(dwell.cohort).toEqual(plain(cohort));
    expect(dwell.synthetic).toEqual({ hits: claims.length, n: claims.length });
    expect(dwell.dwell.clock).toBe("frozen");
    for (const s of dwell.dwell.steps.filter((x) => x.agent !== "human")) expect(s.processing).toBeNull();
    expect(dwell.dwell.gate.decided).toBeGreaterThan(0);
    expect(dwell.dwell.gate.dwell?.n).toBe(dwell.dwell.gate.decided);
    expect(dwell.dwell.rework.n).toBe(claims.length);
    expect(dwell.caveats.join(" ")).toContain("so the dwell distribution is authored, not observed");

    // The cohort's simulated clock ends weeks after the wall clock: that is when open clocks are evaluated.
    expect(Date.parse(cohort.endsAt ?? "")).toBeGreaterThan(Date.now());
    const drivers = (await (await getDrivers("?target=sla_breach")).json()) as { drivers: DriverAnalysis; caveats: string[] };
    expect(Date.parse(drivers.drivers.asOf)).toBeGreaterThanOrEqual(Date.parse(cohort.endsAt ?? ""));
    expect(drivers.drivers.population.n).toBe(claims.length);
    expect(drivers.caveats.join(" ")).toContain("late reviews, payout reversals and reviewer decisions are scripted");

    // Page: the frame's own banner with the seed, and the scripted notes on the table and the gate panel.
    const html = await renderPage({ target: "sla_breach" });
    const text = textOf(html);
    expect(banner.calls).toHaveLength(1);
    expect(banner.calls[0].liveClaims).toBe(0);
    expect(html).toContain('data-banner-slot="cohort"');
    expect(html).not.toContain('<div data-banner-slot="cohort"></div>');
    expect(text).toMatch(/seed\W{0,3}7\b/i);
    expect(text.match(/Scripted in the Proving Cohort\./g)).toHaveLength(2);
    expect(text).toContain("Clock: simulated.");
    expect(text).toContain("queue plus handling");
    expect(text).toContain(`Open regulatory clocks are evaluated as of ${formatDateTime(drivers.drivers.asOf)}`);
    expect(html.toLowerCase()).not.toContain("root cause");
    expect(html.toLowerCase()).not.toContain("happy path");

    // Nothing was written by reading.
    expect((await meridian.listAudit()).length).toBe(before);
  });
});

/* ───────────────────────────── Components over crafted reports ───────────────────────────── */

describe("DwellTable, GatePanel and BottleneckCallout over crafted reports", () => {
  const stat = (medianMs: number, n = 12, p90Ms = medianMs * 2) => ({ n, medianMs, p90Ms, maxMs: p90Ms * 2 });
  const stepRow = (node: ProcessCharter["nodes"][number], extra: Partial<StepDwell> = {}): StepDwell => ({
    step: node.id,
    agent: node.agent,
    executions: 40,
    processing: null,
    waitBefore: null,
    expectedMins: node.expectedDurationMins,
    selfLoops: 0,
    loops: 0,
    reworkCases: 0,
    ...extra,
  });
  const reportOf = (extra: Partial<DwellReport> = {}, rows: Partial<Record<StepId, Partial<StepDwell>>> = {}): DwellReport => ({
    clock: "measured",
    steps: CHARTER.nodes.map((n) => stepRow(n, rows[n.id])),
    gate: { decided: 0, open: 0, dwell: null, infoLoops: 0 },
    rework: { hits: 0, n: 40 },
    bottleneck: null,
    ...extra,
  });
  async function load() {
    return import("@/components/insights/DwellTable");
  }

  it("on a measured clock prints the median, p90 and sample count, and the multiple of the charter's target", async () => {
    const { DwellTable } = await load();
    // verify: median 20 min against a 10 min target; intake: 12 s against 5 min.
    const report = reportOf({}, { verify: { processing: stat(20 * MINUTE), waitBefore: stat(3 * HOUR, 39) }, intake: { processing: stat(12_000) } });
    const text = textOf(renderToStaticMarkup(createElement(DwellTable, { report, charter: CHARTER })));
    expect(text).toContain("Clock: measured. Processing times are the durations the ledger recorded.");
    expect(text).toContain("20 min p90 40 min · n = 12");
    expect(text).toContain("3.0 h p90 6.0 h · n = 39");
    expect(text).toContain("2.0× target target 10 min");
    expect(text).toContain("under 0.1× target target 5 min");
    expect(text).not.toContain("not measured");
    // Agent ids are shown when no display names are given.
    expect(text).toContain("verification-agent");
  });

  it("adds a percentage to a rework share only from 30 claims", async () => {
    const { DwellTable } = await load();
    const big = textOf(renderToStaticMarkup(createElement(DwellTable, { report: reportOf({ rework: { hits: 12, n: 40 } }, { payment: { reworkCases: 12, loops: 12 } }), charter: CHARTER })));
    expect(big).toContain("12 of 40 (30%)");
    const small = textOf(renderToStaticMarkup(createElement(DwellTable, { report: reportOf({ rework: { hits: 3, n: 12 } }, { payment: { reworkCases: 3, loops: 3 } }), charter: CHARTER })));
    expect(small).toContain("3 of 12");
    expect(small).not.toContain("%");
  });

  it("escapes a hostile step label and agent name, and falls back to the id for inherited object members", async () => {
    const { DwellTable } = await load();
    const charter: ProcessCharter = {
      ...CHARTER,
      nodes: CHARTER.nodes.map((n, i) => (i === 0 ? { ...n, label: `<img src=x onerror=alert(1)>` } : i === 1 ? { ...n, agent: "constructor" as never } : n)),
    };
    const report = reportOf({ steps: charter.nodes.map((n) => stepRow(n)) });
    const html = renderToStaticMarkup(createElement(DwellTable, { report, charter, agentNames: { "intake-agent": `"><script>alert(2)</script>` } }));
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;");
    // "constructor" is not looked up on the names object's prototype.
    expect(html).toContain("<td>constructor</td>");
    expect(html).not.toContain("function Object");
  });

  it("says a gate pass without a wait is not in the figures, in the singular and the plural", async () => {
    const { GatePanel } = await load();
    const gate = (executions: number, decided: number) =>
      textOf(renderToStaticMarkup(createElement(GatePanel, { report: reportOf({ gate: { decided, open: 0, dwell: stat(DAY, decided), infoLoops: 0 } }, { human_review: { executions } }) })));
    expect(gate(13, 12)).toContain("1 gate pass had no recorded wait (decided in the same run, for example by the straight-through policy) and is not in these figures.");
    expect(gate(15, 12)).toContain("3 gate passes had no recorded wait (decided in the same run, for example by the straight-through policy) and are not in these figures.");
    expect(gate(12, 12)).not.toContain("had no recorded wait");
    // Twelve decided waits: the p90 is no longer simply the longest, so that note is gone.
    expect(gate(12, 12)).not.toContain("the 90th percentile is the longest wait");
    expect(gate(12, 12)).not.toContain("Scripted in the Proving Cohort");
  });

  it("says how many decided waits could be timed when some had unreadable times", async () => {
    const { GatePanel } = await load();
    const text = textOf(renderToStaticMarkup(createElement(GatePanel, { report: reportOf({ gate: { decided: 5, open: 2, dwell: stat(DAY, 3), infoLoops: 4 } }), synthetic: true })));
    expect(text).toContain("3 with a readable wait");
    expect(text).toContain("2 claims are waiting now.");
    expect(text).toContain("Scripted in the Proving Cohort.");
  });

  it("says no step stands out instead of naming one when there is no bottleneck, without claiming every wait is zero", async () => {
    const { BottleneckCallout } = await load();
    const none = textOf(renderToStaticMarkup(createElement(BottleneckCallout, { report: reportOf(), charter: CHARTER })));
    expect(none).toContain("No step stands out");
    // Median waits can all be zero while single gate waits are long: the copy must not say no waiting was measured.
    expect(none).not.toContain("No waiting time measured");
    expect(none).toContain("gate panel");
    expect(none).not.toContain("Largest median wait");
    const some = textOf(
      renderToStaticMarkup(createElement(BottleneckCallout, { report: reportOf({ bottleneck: { step: "payment", basis: "Median wait before start 5.0 h over 3 starts: the time since the previous step in the claim ended." } }), charter: CHARTER })),
    );
    expect(some).toContain("Largest median wait: Disburse payment payment");
    expect(some).toContain("Median wait before start 5.0 h over 3 starts");
    expect(some).not.toContain("queue plus handling");
  });
});
