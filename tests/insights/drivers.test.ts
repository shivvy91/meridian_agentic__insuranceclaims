/**
 * Deviation Drivers (src/insights/drivers.ts) and the card that shows them.
 *
 * Synthetic sets with a planted relationship pin the ranking, the support floor, the population each target is
 * assessed over and the explicit `asOf`. Claims are small hand-built files, so the only thing that makes a target
 * true is what the test puts there.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeInsightDeps } from "../helpers";
import { DEFAULT_PROCESS_CHARTER } from "@/agents/assayer/charter";
import { ValidationError } from "@/core/errors";
import type { CalibrationEntry, CaseAttributes, ClaimRecord, DriverRow, DriverTarget, TraceCase } from "@/core/types";
import {
  analyseDrivers,
  DEFAULT_DRIVER_TARGET,
  deviationDrivers,
  DRIVER_TARGETS,
  driverAttributeLabel,
  driverCaveats,
  driversAsOf,
  driverTargetLabel,
  driverTargetMeaning,
  driverTargetPopulation,
  driverTargetUsesAsOf,
  driverValueLabel,
  hasContrast,
  parseDriverTarget,
  thinTargetNote,
  type DriverAnalysis,
} from "@/insights/drivers";
import { buildEventLog } from "@/insights/event-log";
import { MIN_SUPPORT } from "@/insights/format";
import { makeClaimFixture } from "../ui/fixtures";

const CHARTER = DEFAULT_PROCESS_CHARTER;
/** Between the fixture's dates: the default decision clock (due 2026-12-20) is still open and not overdue. */
const ASOF = new Date("2026-12-01T12:00:00.000Z");

const BASE: CaseAttributes = {
  channel: "web",
  lossType: "collision",
  lineOfBusiness: "auto",
  jurisdiction: "TX",
  routing: "human_review",
  outcome: "open",
  fraudBand: "low",
  payoutBand: "1k_to_5k",
  synthetic: false,
};

const caseOf = (caseId: string, attributes: Partial<CaseAttributes> = {}): TraceCase => ({ caseId, charterVersion: "1.0.0", closed: false, ledgerBacked: true, attributes: { ...BASE, ...attributes } });

/** A claim with nothing wrong as of ASOF. */
const clean = (id: string): ClaimRecord => makeClaimFixture({ id });

/** A claim whose decision clock ran out on 2026-11-25 and is still open: an SLA breach from that day on. */
function late(id: string): ClaimRecord {
  const claim = makeClaimFixture({ id });
  claim.compliance.clocks = claim.compliance.clocks.map((c) => (c.key === "decision_21d" ? { ...c, dueAt: "2026-11-25T12:00:00.000Z" } : c));
  return claim;
}

/** A claim whose intake step completed twice: rework, and nothing else. */
function reworked(id: string): ClaimRecord {
  const at = "2026-11-29T12:00:00.000Z";
  return makeClaimFixture({
    id,
    run: {
      charterVersion: "1.0.0",
      steps: [{ id: "intake", agent: "intake-agent", status: "completed", attempts: 2, startedAt: at, endedAt: at }],
      trace: [
        { step: "intake", status: "completed", at },
        { step: "intake", status: "completed", at },
      ],
    },
  });
}

const calibration = (claimId: string, agreed: boolean, n = 1): CalibrationEntry => ({
  id: `cal_${claimId}_${n}`,
  claimId,
  at: "2026-11-30T12:00:00.000Z",
  reviewer: "adjuster.kim",
  agentRecommendation: { recommendation: "approve", payoutCents: 100_000 },
  humanDecision: { decision: agreed ? "approve" : "deny", payoutCents: agreed ? 100_000 : 0 },
  agreed,
  delta: agreed ? "Agreed" : "Reviewer denied",
});

const id = (i: number) => `CLM-2026-${String(i).padStart(6, "0")}`;

interface Planted {
  cases: TraceCase[];
  claims: ClaimRecord[];
}

/**
 * 24 claims. Loss type decides the target completely (12 water claims are late, 12 collision claims are not);
 * channel, jurisdiction and the payout band are spread evenly across both halves, so they predict nothing.
 */
function plantedSet(): Planted {
  const cases: TraceCase[] = [];
  const claims: ClaimRecord[] = [];
  for (let i = 0; i < 24; i++) {
    const water = i < 12;
    cases.push(
      caseOf(id(i), {
        lossType: water ? "water_damage" : "collision",
        channel: i % 2 === 0 ? "web" : "phone",
        jurisdiction: ["TX", "CO", "FL"][i % 3],
        payoutBand: i % 4 < 2 ? "under_1k" : "over_5k",
      }),
    );
    claims.push(water ? late(id(i)) : clean(id(i)));
  }
  return { cases, claims };
}

const rowOf = (rows: readonly DriverRow[], attribute: keyof CaseAttributes, value: string): DriverRow => {
  const row = rows.find((r) => r.attribute === attribute && r.value === value);
  if (!row) throw new Error(`no row for ${attribute}=${value}`);
  return row;
};

afterEach(() => {
  vi.useRealTimers();
});

/* ───────────────────────────── Ranking ───────────────────────────── */

describe("deviationDrivers — ranking", () => {
  it("ranks the planted predictive attribute first, and attributes that predict nothing at zero", () => {
    const { cases, claims } = plantedSet();
    const rows = deviationDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF);

    expect(rows[0]).toEqual({ attribute: "lossType", value: "water_damage", inGroup: { hits: 12, n: 12 }, rest: { hits: 0, n: 12 }, differencePts: 100, support: "indicative" });
    expect(rows.at(-1)).toEqual({ attribute: "lossType", value: "collision", inGroup: { hits: 0, n: 12 }, rest: { hits: 12, n: 12 }, differencePts: -100, support: "indicative" });
    // Evenly spread attributes show no difference at all.
    for (const value of ["web", "phone"]) expect(rowOf(rows, "channel", value)).toMatchObject({ inGroup: { hits: 6, n: 12 }, rest: { hits: 6, n: 12 }, differencePts: 0 });
    for (const value of ["TX", "CO", "FL"]) expect(rowOf(rows, "jurisdiction", value)).toMatchObject({ inGroup: { hits: 4, n: 8 }, rest: { hits: 8, n: 16 }, differencePts: 0 });
    // Differences never increase down the list within the indicative rows.
    const indicative = rows.filter((r) => r.support === "indicative").map((r) => r.differencePts);
    expect(indicative).toEqual([...indicative].sort((a, b) => b - a));
  });

  it("ranks a strong planted attribute above a weak one", () => {
    const cases: TraceCase[] = [];
    const claims: ClaimRecord[] = [];
    // lossType: water 8 of 10 late, collision 2 of 10 late (+60 points). channel: web 6 of 10, phone 4 of 10 (+20 points).
    const lateIndexes = new Set([0, 1, 2, 3, 4, 5, 6, 8, 10, 11]);
    const web = new Set([0, 1, 2, 3, 4, 5, 12, 13, 14, 15]);
    for (let i = 0; i < 20; i++) {
      cases.push(caseOf(id(i), { lossType: i < 10 ? "water_damage" : "collision", channel: web.has(i) ? "web" : "phone" }));
      claims.push(lateIndexes.has(i) ? late(id(i)) : clean(id(i)));
    }
    const rows = deviationDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF);
    expect(rows.map((r) => `${r.attribute}=${r.value}:${r.differencePts}`)).toEqual(["lossType=water_damage:60", "channel=web:20", "channel=phone:-20", "lossType=collision:-60"]);
  });

  it("does not let a tiny group outrank an indicative one, however large its difference", () => {
    const { cases, claims } = plantedSet();
    // Two late claims from a jurisdiction nobody else is in: 2 of 2 against 12 of 24.
    cases.push(caseOf(id(100), { jurisdiction: "WY" }), caseOf(id(101), { jurisdiction: "WY" }));
    claims.push(late(id(100)), late(id(101)));
    const rows = deviationDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF);

    const wy = rowOf(rows, "jurisdiction", "WY");
    expect(wy).toMatchObject({ inGroup: { hits: 2, n: 2 }, rest: { hits: 12, n: 24 }, differencePts: 50, support: "anecdotal" });
    const firstAnecdotal = rows.findIndex((r) => r.support === "anecdotal");
    expect(rows.slice(0, firstAnecdotal).every((r) => r.support === "indicative")).toBe(true);
    expect(rows.slice(firstAnecdotal).every((r) => r.support === "anecdotal")).toBe(true);
    expect(rows.indexOf(wy)).toBeGreaterThanOrEqual(firstAnecdotal);
    // …even though a 50-point difference beats some indicative rows on size alone.
    expect(rows.slice(0, firstAnecdotal).some((r) => r.differencePts < wy.differencePts)).toBe(true);
    expect(rows[0]).toMatchObject({ attribute: "lossType", value: "water_damage", support: "indicative" });
  });

  it("gives the same rows whatever order the cases and claims arrive in", () => {
    const { cases, claims } = plantedSet();
    const rows = deviationDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF);
    expect(deviationDrivers([...cases].reverse(), [...claims].reverse(), [], CHARTER, "sla_breach", ASOF)).toEqual(rows);
  });

  it("deviationDrivers returns the rows of analyseDrivers", () => {
    const { cases, claims } = plantedSet();
    expect(deviationDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF)).toEqual(analyseDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF).rows);
  });
});

/* ───────────────────────────── Support floor and arithmetic ───────────────────────────── */

describe("deviationDrivers — support and arithmetic", () => {
  it(`labels a row anecdotal when either side has fewer than ${MIN_SUPPORT} claims, indicative from ${MIN_SUPPORT} a side`, () => {
    // 4 phone + 5 email + 11 web = 20 claims.
    const channels = [...Array<"phone">(4).fill("phone"), ...Array<"email">(5).fill("email"), ...Array<"web">(11).fill("web")];
    const cases = channels.map((channel, i) => caseOf(id(i), { channel }));
    const claims = channels.map((_, i) => (i % 2 === 0 ? late(id(i)) : clean(id(i))));
    const rows = deviationDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF);
    expect(rowOf(rows, "channel", "phone")).toMatchObject({ inGroup: { n: 4 }, rest: { n: 16 }, support: "anecdotal" });
    expect(rowOf(rows, "channel", "email")).toMatchObject({ inGroup: { n: 5 }, rest: { n: 15 }, support: "indicative" });
    expect(rowOf(rows, "channel", "web")).toMatchObject({ inGroup: { n: 11 }, rest: { n: 9 }, support: "indicative" });
  });

  it("a large group is still anecdotal when the rest is thin", () => {
    const cases = Array.from({ length: 12 }, (_, i) => caseOf(id(i), { channel: i < 9 ? "web" : "phone" }));
    const claims = cases.map((c, i) => (i % 3 === 0 ? late(c.caseId) : clean(c.caseId)));
    const rows = deviationDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF);
    expect(rowOf(rows, "channel", "web")).toMatchObject({ inGroup: { n: 9 }, rest: { n: 3 }, support: "anecdotal" });
    expect(rowOf(rows, "channel", "phone")).toMatchObject({ inGroup: { n: 3 }, rest: { n: 9 }, support: "anecdotal" });
  });

  it("every row splits the assessed claims in two: group plus rest is the population, in hits and in n", () => {
    const { cases, claims } = plantedSet();
    const analysis = analyseDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF);
    expect(analysis.population).toEqual({ hits: 12, n: 24 });
    for (const row of analysis.rows) {
      expect(row.inGroup.n + row.rest.n).toBe(analysis.population.n);
      expect(row.inGroup.hits + row.rest.hits).toBe(analysis.population.hits);
    }
    // The values of one attribute partition the population.
    for (const attribute of analysis.compared) {
      const own = analysis.rows.filter((r) => r.attribute === attribute);
      expect(own.reduce((sum, r) => sum + r.inGroup.n, 0)).toBe(analysis.population.n);
      expect(own.reduce((sum, r) => sum + r.inGroup.hits, 0)).toBe(analysis.population.hits);
    }
  });

  it("rounds the difference to one decimal place of a percentage point, and never prints minus zero", () => {
    // web: 1 of 3 late; phone: 1 of 7 late. 33.33 − 14.29 = 19.05 points.
    const cases = Array.from({ length: 10 }, (_, i) => caseOf(id(i), { channel: i < 3 ? "web" : "phone" }));
    const claims = cases.map((c, i) => (i === 0 || i === 3 ? late(c.caseId) : clean(c.caseId)));
    const rows = deviationDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF);
    expect(rowOf(rows, "channel", "web").differencePts).toBe(19);
    expect(rowOf(rows, "channel", "phone").differencePts).toBe(-19);

    // 2 of 3 against 1 of 9: 66.67 − 11.11 = 55.56 points.
    const cases2 = Array.from({ length: 12 }, (_, i) => caseOf(id(i), { channel: i < 3 ? "web" : "phone" }));
    const claims2 = cases2.map((c, i) => (i === 0 || i === 1 || i === 3 ? late(c.caseId) : clean(c.caseId)));
    expect(rowOf(deviationDrivers(cases2, claims2, [], CHARTER, "sla_breach", ASOF), "channel", "web").differencePts).toBe(55.6);

    const { cases: even, claims: evenClaims } = plantedSet();
    for (const row of deviationDrivers(even, evenClaims, [], CHARTER, "sla_breach", ASOF)) expect(Object.is(row.differencePts, -0)).toBe(false);
  });

  it("produces no row for an attribute with a single value, and says which attributes those were", () => {
    const { cases, claims } = plantedSet();
    const analysis = analyseDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF);
    expect(analysis.compared).toEqual(["channel", "lossType", "jurisdiction", "payoutBand"]);
    expect(analysis.constant).toEqual(["lineOfBusiness", "routing", "outcome", "fraudBand", "synthetic"]);
    expect(new Set(analysis.rows.map((r) => r.attribute))).toEqual(new Set(analysis.compared));
    expect(analysis.excluded).toEqual([]);
  });

  it("reports the synthetic flag as an attribute, so a mixed store shows cohort and live claims apart", () => {
    const cases = Array.from({ length: 12 }, (_, i) => caseOf(id(i), { synthetic: i < 6 }));
    const claims = cases.map((c, i) => (i < 3 ? late(c.caseId) : clean(c.caseId)));
    const rows = deviationDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF);
    expect(rowOf(rows, "synthetic", "true")).toMatchObject({ inGroup: { hits: 3, n: 6 }, rest: { hits: 0, n: 6 }, differencePts: 50, support: "indicative" });
    expect(driverValueLabel("synthetic", "true")).toBe("yes");
    expect(driverValueLabel("synthetic", "false")).toBe("no");
  });
});

/* ───────────────────────────── asOf ───────────────────────────── */

describe("deviationDrivers — explicit asOf", () => {
  it("an open clock is or is not a breach depending on the asOf it is given", () => {
    const { cases, claims } = plantedSet();
    // The planted clocks ran out on 2026-11-25; the day before, nothing is late.
    const before = analyseDrivers(cases, claims, [], CHARTER, "sla_breach", new Date("2026-11-24T12:00:00.000Z"));
    expect(before.population).toEqual({ hits: 0, n: 24 });
    expect(before.rows.every((r) => r.differencePts === 0)).toBe(true);
    expect(before.asOf).toBe("2026-11-24T12:00:00.000Z");

    const after = analyseDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF);
    expect(after.population).toEqual({ hits: 12, n: 24 });
    expect(after.asOf).toBe(ASOF.toISOString());

    // Past every clock in the fixture (decision 2026-12-20, status 2027-01-13): every claim is late.
    expect(analyseDrivers(cases, claims, [], CHARTER, "sla_breach", new Date("2027-06-01T00:00:00.000Z")).population).toEqual({ hits: 24, n: 24 });
  });

  it("never reads the wall clock: moving the system time changes nothing", () => {
    const { cases, claims } = plantedSet();
    const expected = analyseDrivers(cases, claims, [], CHARTER, "any_deviation", ASOF);
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2099-01-01T00:00:00.000Z") });
    expect(analyseDrivers(cases, claims, [], CHARTER, "any_deviation", ASOF)).toEqual(expected);
    expect(expected.population).toEqual({ hits: 12, n: 24 });
  });

  it("rejects a missing or invalid asOf instead of falling back to now", () => {
    const { cases, claims } = plantedSet();
    expect(() => deviationDrivers(cases, claims, [], CHARTER, "sla_breach", new Date("nonsense"))).toThrow(TypeError);
    expect(() => deviationDrivers(cases, claims, [], CHARTER, "sla_breach", undefined as never)).toThrow(TypeError);
    expect(() => deviationDrivers(cases, claims, [], CHARTER, "sla_breach", "2026-12-01" as never)).toThrow(TypeError);
  });
});

describe("driversAsOf — the evaluation time", () => {
  const NOW = new Date("2026-12-01T12:00:00.000Z");

  it("is the caller's clock when the store holds nothing later", () => {
    expect(driversAsOf(NOW, { loaded: false }).toISOString()).toBe(NOW.toISOString());
    expect(driversAsOf(NOW, { loaded: false }, [{ ts: "2026-11-01T00:00:00.000Z" }, { ts: "2026-11-30T09:00:00.000Z" }]).toISOString()).toBe(NOW.toISOString());
  });

  it("is never earlier than the end of the cohort's simulated clock", () => {
    const cohort = { loaded: true, endsAt: "2027-01-18T12:00:00.000Z" };
    expect(driversAsOf(NOW, cohort).toISOString()).toBe("2027-01-18T12:00:00.000Z");
    // …and a real clock that has moved past the cohort wins again.
    expect(driversAsOf(new Date("2027-03-01T00:00:00.000Z"), cohort).toISOString()).toBe("2027-03-01T00:00:00.000Z");
  });

  it("is never earlier than the last event the ledger holds (forward-dated demo history)", () => {
    const events = [{ ts: "2026-12-20T08:00:00.000Z" }, { ts: "2027-02-02T10:30:00.000Z" }, { ts: "2026-12-25T08:00:00.000Z" }];
    expect(driversAsOf(NOW, { loaded: false }, events).toISOString()).toBe("2027-02-02T10:30:00.000Z");
    expect(driversAsOf(NOW, { loaded: true, endsAt: "2027-01-18T12:00:00.000Z" }, events).toISOString()).toBe("2027-02-02T10:30:00.000Z");
  });

  it("ignores unreadable timestamps and returns a new Date each time", () => {
    const events = [{ ts: "not a date" }, { ts: undefined as never }, { ts: 42 as never }, null as never, { ts: "" }];
    const asOf = driversAsOf(NOW, { loaded: true, endsAt: "garbage" }, events);
    expect(asOf.toISOString()).toBe(NOW.toISOString());
    expect(asOf).not.toBe(NOW);
    asOf.setFullYear(1999);
    expect(NOW.toISOString()).toBe("2026-12-01T12:00:00.000Z");
  });

  it("never reads the wall clock", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2099-01-01T00:00:00.000Z") });
    expect(driversAsOf(NOW, { loaded: false }, [{ ts: "2026-11-30T09:00:00.000Z" }]).toISOString()).toBe(NOW.toISOString());
  });

  it("a forward-dated ledger turns an open clock into a breach that the wall clock alone would miss", () => {
    const { cases, claims } = plantedSet();
    const wallClock = new Date("2026-11-20T12:00:00.000Z"); // before the planted clocks ran out on 2026-11-25
    expect(analyseDrivers(cases, claims, [], CHARTER, "sla_breach", driversAsOf(wallClock, { loaded: false })).population.hits).toBe(0);
    const asOf = driversAsOf(wallClock, { loaded: false }, [{ ts: "2026-12-01T12:00:00.000Z" }]);
    expect(analyseDrivers(cases, claims, [], CHARTER, "sla_breach", asOf).population.hits).toBe(12);
  });
});

describe("driverCaveats and target descriptions", () => {
  const analysis = (target: DriverTarget) => ({ target, asOf: ASOF.toISOString() });

  it("always says one attribute at a time, no significance test, and a place to look", () => {
    for (const target of DRIVER_TARGETS) {
      const text = driverCaveats(analysis(target)).join(" ");
      expect(text).toContain("one attribute at a time");
      expect(text).toContain("combination of attributes can behave differently");
      expect(text).toContain("No significance test is applied");
      expect(text).toContain(`at least ${MIN_SUPPORT} claims`);
      expect(text).toContain("a place to look, not an explanation");
      expect(text.toLowerCase()).not.toContain("root cause");
      expect(text).not.toContain("%");
    }
  });

  it("names the evaluation time only for the targets that depend on it", () => {
    expect(DRIVER_TARGETS.filter(driverTargetUsesAsOf)).toEqual(["any_deviation", "sla_breach"]);
    expect(driverCaveats(analysis("sla_breach")).join(" ")).toContain(`evaluated as of ${ASOF.toISOString()}`);
    expect(driverCaveats(analysis("any_deviation")).join(" ")).toContain(`evaluated as of ${ASOF.toISOString()}`);
    for (const target of ["sent_to_human", "reviewer_override", "rework"] as const) expect(driverCaveats(analysis(target)).join(" ")).not.toContain("evaluated as of");
  });

  it("says the differences can be planted when the store holds the cohort", () => {
    expect(driverCaveats(analysis("rework")).join(" ")).not.toContain("Proving Cohort");
    expect(driverCaveats(analysis("rework"), { synthetic: true }).join(" ")).toContain("late reviews, payout reversals and reviewer decisions are scripted");
  });

  it("describes every target and the claims it is assessed over", () => {
    for (const target of DRIVER_TARGETS) {
      expect(driverTargetMeaning(target)).toMatch(/\.$/);
      expect(driverTargetPopulation(target).length).toBeGreaterThan(5);
      expect(`${driverTargetLabel(target)} ${driverTargetMeaning(target)}`.toLowerCase()).not.toContain("root cause");
    }
    expect(driverTargetPopulation("reviewer_override")).toBe("claims with a final human decision");
    expect(driverTargetPopulation("sent_to_human")).toBe("claims with a pre-decision grade");
  });
});

describe("thinTargetNote — a rare target under a supported row", () => {
  const of = (hits: number, n: number) => thinTargetNote({ population: { hits, n } });

  /** 20 claims, ten on each channel; exactly one of them (a web claim) is late. */
  const oneLate = () => {
    const cases = Array.from({ length: 20 }, (_, i) => caseOf(id(i), { channel: i < 10 ? "web" : "phone" }));
    const claims = cases.map((c, i) => (i === 0 ? late(c.caseId) : clean(c.caseId)));
    return analyseDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF);
  };

  it(`is absent while at least ${MIN_SUPPORT} claims fall on each side of the target`, () => {
    expect(of(12, 24)).toBeUndefined();
    expect(of(5, 10)).toBeUndefined();
    expect(of(5, 70)).toBeUndefined();
    expect(of(65, 70)).toBeUndefined();
  });

  it("names the smaller side when fewer claims than that met, or did not meet, the target", () => {
    expect(of(1, 28)).toBe("Only 1 of the 28 assessed claims met this target, so every difference rests on that one claim, whatever a row's support label says.");
    expect(of(4, 28)).toBe("Only 4 of the 28 assessed claims met this target, so every difference rests on those 4 claims, whatever a row's support label says.");
    expect(of(26, 28)).toBe("Only 2 of the 28 assessed claims did not meet this target, so every difference rests on those 2 claims, whatever a row's support label says.");
    expect(of(1, 2)).toContain("Only 1 of the 2 assessed claims met this target");
  });

  it("is absent when the target separates nothing: never, always, or no claims", () => {
    expect(of(0, 28)).toBeUndefined();
    expect(of(28, 28)).toBeUndefined();
    expect(of(0, 0)).toBeUndefined();
  });

  it("a row can read 'indicative' on the strength of one claim, and the caveats then lead with the note", () => {
    const analysis = oneLate();
    expect(analysis.population).toEqual({ hits: 1, n: 20 });
    expect(rowOf(analysis.rows, "channel", "web")).toEqual({ attribute: "channel", value: "web", inGroup: { hits: 1, n: 10 }, rest: { hits: 0, n: 10 }, differencePts: 10, support: "indicative" });
    const note = thinTargetNote(analysis);
    expect(note).toContain("Only 1 of the 20 assessed claims met this target");
    expect(driverCaveats(analysis)[0]).toBe(note);
    // Without the population (the sentences every target shares) the note is not produced.
    expect(driverCaveats({ target: analysis.target, asOf: analysis.asOf }).join(" ")).not.toContain("Only 1 of");
    // A well-populated target has no such sentence.
    const { cases, claims } = plantedSet();
    expect(driverCaveats(analyseDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF)).join(" ")).not.toContain("Only ");
  });

  it("the card puts the note above the table it qualifies, once", async () => {
    const { DriversCard } = await import("@/components/insights/DriversCard");
    const html = renderToStaticMarkup(createElement(DriversCard, { analysis: oneLate() }));
    expect(html.match(/Only 1 of the 20 assessed claims met this target/g)).toHaveLength(1);
    expect(html.indexOf("Only 1 of the 20 assessed claims")).toBeLessThan(html.indexOf("<table"));
    expect(html).toContain("Indicative");
    const { cases, claims } = plantedSet();
    const supported = renderToStaticMarkup(createElement(DriversCard, { analysis: analyseDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF) }));
    expect(supported).not.toContain("so every difference rests on");
  });
});

/* ───────────────────────────── Targets ───────────────────────────── */

describe("deviationDrivers — what each target is assessed over", () => {
  it("sent_to_human: graded claims only, and neither routing nor outcome is offered as a driver", () => {
    const cases = [
      ...Array.from({ length: 6 }, (_, i) => caseOf(id(i), { routing: "human_review", payoutBand: "over_5k", outcome: "denied" })),
      ...Array.from({ length: 6 }, (_, i) => caseOf(id(10 + i), { routing: "straight_through", payoutBand: "under_1k", outcome: "approved" })),
      caseOf(id(20), { routing: "not_graded", payoutBand: "none" }),
      caseOf(id(21), { routing: "not_graded", payoutBand: "none" }),
    ];
    const claims = cases.map((c) => clean(c.caseId));
    const analysis = analyseDrivers(cases, claims, [], CHARTER, "sent_to_human", ASOF);

    expect(analysis.population).toEqual({ hits: 6, n: 12 });
    expect(analysis.notAssessed).toBe(2);
    expect(analysis.excluded.map((e) => e.attribute)).toEqual(["routing", "outcome"]);
    expect(analysis.excluded.every((e) => e.reason.length > 10)).toBe(true);
    expect(analysis.rows.some((r) => r.attribute === "routing" || r.attribute === "outcome")).toBe(false);
    expect(analysis.rows[0]).toEqual({ attribute: "payoutBand", value: "over_5k", inGroup: { hits: 6, n: 6 }, rest: { hits: 0, n: 6 }, differencePts: 100, support: "indicative" });
    // The ungraded claims are not a "none" payout group either: they were never assessed.
    expect(analysis.rows.some((r) => r.value === "none")).toBe(false);
  });

  it("reviewer_override: claims with a final human decision only; any recorded disagreement counts", () => {
    const cases = Array.from({ length: 12 }, (_, i) => caseOf(id(i), { lossType: i < 6 ? "theft" : "collision" }));
    const claims = cases.map((c) => clean(c.caseId));
    const calibrations: CalibrationEntry[] = [
      // theft: five reviewed, four overridden. collision: five reviewed, none overridden. Two claims never reviewed.
      calibration(id(0), false),
      calibration(id(1), false),
      calibration(id(2), false),
      calibration(id(3), true),
      calibration(id(3), false, 2),
      calibration(id(4), true),
      ...[6, 7, 8, 9, 10].map((i) => calibration(id(i), true)),
      // A decision on a claim that is not in the store is ignored.
      calibration("CLM-ELSEWHERE", false),
    ];
    const analysis = analyseDrivers(cases, claims, calibrations, CHARTER, "reviewer_override", ASOF);
    expect(analysis.population).toEqual({ hits: 4, n: 10 });
    expect(analysis.notAssessed).toBe(2);
    expect(analysis.rows[0]).toEqual({ attribute: "lossType", value: "theft", inGroup: { hits: 4, n: 5 }, rest: { hits: 0, n: 5 }, differencePts: 80, support: "indicative" });
    expect(analysis.excluded.map((e) => e.attribute)).toEqual(["routing", "outcome"]);
    // Without any calibration entry nothing can be assessed.
    expect(analyseDrivers(cases, claims, [], CHARTER, "reviewer_override", ASOF)).toMatchObject({ population: { hits: 0, n: 0 }, notAssessed: 12, rows: [] });
  });

  it("rework: a step completed more than once on the run", () => {
    const cases = Array.from({ length: 10 }, (_, i) => caseOf(id(i), { outcome: i < 5 ? "approved" : "denied" }));
    const claims = cases.map((c, i) => (i < 3 ? reworked(c.caseId) : clean(c.caseId)));
    const analysis = analyseDrivers(cases, claims, [], CHARTER, "rework", ASOF);
    expect(analysis.population).toEqual({ hits: 3, n: 10 });
    expect(rowOf(analysis.rows, "outcome", "approved")).toEqual({ attribute: "outcome", value: "approved", inGroup: { hits: 3, n: 5 }, rest: { hits: 0, n: 5 }, differencePts: 60, support: "indicative" });
    // The same claims have no SLA breach: the targets are separate questions.
    expect(analyseDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF).population).toEqual({ hits: 0, n: 10 });
  });

  it("any_deviation: any conformance deviation, whichever kind", () => {
    const cases = Array.from({ length: 10 }, (_, i) => caseOf(id(i)));
    const claims = cases.map((c, i) => (i === 0 ? reworked(c.caseId) : i === 1 || i === 2 ? late(c.caseId) : clean(c.caseId)));
    expect(analyseDrivers(cases, claims, [], CHARTER, "any_deviation", ASOF).population).toEqual({ hits: 3, n: 10 });
    expect(analyseDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF).population).toEqual({ hits: 2, n: 10 });
    expect(analyseDrivers(cases, claims, [], CHARTER, "rework", ASOF).population).toEqual({ hits: 1, n: 10 });
  });

  it("hasContrast is false when the target never or always happened", () => {
    expect(hasContrast({ population: { hits: 0, n: 10 } })).toBe(false);
    expect(hasContrast({ population: { hits: 10, n: 10 } })).toBe(false);
    expect(hasContrast({ population: { hits: 0, n: 0 } })).toBe(false);
    expect(hasContrast({ population: { hits: 3, n: 10 } })).toBe(true);
  });
});

/* ───────────────────────────── Hostile and malformed input ───────────────────────────── */

describe("deviationDrivers — hostile and malformed input", () => {
  it("treats hostile attribute values as ordinary group names", () => {
    const values = ["__proto__", "constructor", "toString", `<img src=x onerror=alert(1)>`];
    const cases = Array.from({ length: 20 }, (_, i) => caseOf(id(i), { lossType: values[i % values.length] }));
    const claims = cases.map((c, i) => (i % 4 === 0 ? late(c.caseId) : clean(c.caseId)));
    const rows = deviationDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF).filter((r) => r.attribute === "lossType");
    expect(rows.map((r) => r.value).sort()).toEqual([...values].sort());
    expect(rowOf(rows, "lossType", "__proto__")).toMatchObject({ inGroup: { hits: 5, n: 5 }, rest: { hits: 0, n: 15 }, differencePts: 100 });
    expect(rowOf(rows, "lossType", "constructor")).toMatchObject({ inGroup: { hits: 0, n: 5 } });
  });

  it("groups a missing or non-text attribute value as 'unknown' rather than crashing or inventing a value", () => {
    const cases = Array.from({ length: 10 }, (_, i) => caseOf(id(i), { lossType: (i < 5 ? undefined : i < 8 ? "  " : 42) as never }));
    cases.push(...Array.from({ length: 5 }, (_, i) => caseOf(id(50 + i), { lossType: "theft" })));
    const claims = cases.map((c) => clean(c.caseId));
    const rows = deviationDrivers(cases, claims, [], CHARTER, "any_deviation", ASOF).filter((r) => r.attribute === "lossType");
    expect(rows.map((r) => [r.value, r.inGroup.n]).sort()).toEqual([
      ["theft", 5],
      ["unknown", 10],
    ]);
  });

  it("does not assess a case whose claim file is not on hand, and counts a repeated case once", () => {
    const { cases, claims } = plantedSet();
    const analysis = analyseDrivers([...cases, caseOf("CLM-ORPHAN", { lossType: "water_damage" }), { ...cases[0] }], claims, [], CHARTER, "sla_breach", ASOF);
    expect(analysis.population).toEqual({ hits: 12, n: 24 });
    expect(analysis.notAssessed).toBe(1);
    // A repeated claim id keeps the first claim file.
    const doubled = analyseDrivers(cases, [...claims, clean(id(0))], [], CHARTER, "sla_breach", ASOF);
    expect(doubled.population).toEqual({ hits: 12, n: 24 });
  });

  it("is an empty analysis, not an error, for an empty store", () => {
    expect(analyseDrivers([], [], [], CHARTER, "any_deviation", ASOF)).toEqual({
      target: "any_deviation",
      asOf: ASOF.toISOString(),
      population: { hits: 0, n: 0 },
      notAssessed: 0,
      compared: [],
      constant: [],
      excluded: [],
      rows: [],
    });
  });

  it("refuses a target it does not know", () => {
    const { cases, claims } = plantedSet();
    for (const target of ["root_cause", "__proto__", "constructor", "", undefined]) {
      expect(() => deviationDrivers(cases, claims, [], CHARTER, target as never, ASOF)).toThrow(ValidationError);
    }
  });

  it("does not mutate its inputs", () => {
    const { cases, claims } = plantedSet();
    const before = JSON.stringify({ cases, claims });
    analyseDrivers(cases, claims, [], CHARTER, "any_deviation", ASOF);
    expect(JSON.stringify({ cases, claims })).toBe(before);
  });
});

/* ───────────────────────────── Target names ───────────────────────────── */

describe("parseDriverTarget", () => {
  it("accepts the five targets, ignoring case and surrounding spaces", () => {
    expect([...DRIVER_TARGETS]).toEqual(["any_deviation", "sent_to_human", "reviewer_override", "sla_breach", "rework"]);
    for (const target of DRIVER_TARGETS) {
      expect(parseDriverTarget(target)).toBe(target);
      expect(parseDriverTarget(`  ${target.toUpperCase()} `)).toBe(target);
      expect(driverTargetLabel(target).length).toBeGreaterThan(3);
    }
  });

  it("defaults to any deviation when the parameter is absent or empty", () => {
    expect(DEFAULT_DRIVER_TARGET).toBe("any_deviation");
    expect(parseDriverTarget(null)).toBe("any_deviation");
    expect(parseDriverTarget(undefined)).toBe("any_deviation");
    expect(parseDriverTarget("")).toBe("any_deviation");
    expect(parseDriverTarget("   ")).toBe("any_deviation");
  });

  it.each([["root_cause"], ["__proto__"], ["constructor"], ["toString"], ["hasOwnProperty"], ["any_deviation,rework"], ["rework "+"x"], ["<script>alert(1)</script>"], ["../sla_breach"], ["sla-breach"]])(
    "rejects %s with a ValidationError that does not echo it",
    (raw) => {
      let thrown: unknown;
      try {
        parseDriverTarget(raw);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(ValidationError);
      const err = thrown as ValidationError;
      expect(err.issues).toEqual([{ path: "target", message: "unknown target" }]);
      expect(err.message).toBe("target must be one of: any_deviation, sent_to_human, reviewer_override, sla_breach, rework");
      expect(JSON.stringify({ m: err.message, i: err.issues })).not.toContain(raw);
    },
  );

  it("rejects values that are not text: a repeated parameter, a number, an object", () => {
    for (const raw of [["rework", "sla_breach"], 3, {}, true]) expect(() => parseDriverTarget(raw)).toThrow(ValidationError);
  });

  it("names every case attribute and spells out the band edges", () => {
    for (const attribute of ["channel", "lossType", "lineOfBusiness", "jurisdiction", "routing", "outcome", "fraudBand", "payoutBand", "synthetic"] as const) {
      expect(driverAttributeLabel(attribute)).toMatch(/^[A-Z]/);
    }
    expect(driverValueLabel("fraudBand", "elevated")).toBe("elevated (up to 0.5)");
    expect(driverValueLabel("payoutBand", "1k_to_5k")).toBe("$1,000 to $5,000");
    expect(driverValueLabel("routing", "straight_through")).toBe("straight-through");
    // A value with no label is shown as stored, including one named like an object member.
    expect(driverValueLabel("lossType", "water_damage")).toBe("water_damage");
    expect(driverValueLabel("lossType", "constructor")).toBe("constructor");
    expect(driverValueLabel("routing", "__proto__")).toBe("__proto__");
  });
});

/* ───────────────────────────── Real pipeline ───────────────────────────── */

describe("Deviation Drivers over the real pipeline", () => {
  it("assesses the five demo claims for every target without a wall clock", async () => {
    const { meridian, deps } = makeInsightDeps();
    await meridian.seedDemo();
    const [claims, ledger, charter, calibrations] = await Promise.all([meridian.listClaims(), meridian.listAudit(), meridian.getCharter(), meridian.listCalibrations()]);
    const log = buildEventLog(claims, ledger, charter);
    const asOf = deps.now();

    const byTarget = new Map<DriverTarget, DriverAnalysis>(DRIVER_TARGETS.map((t) => [t, analyseDrivers(log.cases, claims, calibrations, charter, t, asOf)]));
    // clean-auto goes straight through; the other four wait for a person.
    expect(byTarget.get("sent_to_human")?.population).toEqual({ hits: 4, n: 5 });
    // Nobody has reviewed anything yet.
    expect(byTarget.get("reviewer_override")).toMatchObject({ population: { hits: 0, n: 0 }, notAssessed: 5, rows: [] });
    expect(byTarget.get("rework")?.population).toEqual({ hits: 0, n: 5 });
    for (const analysis of byTarget.values()) {
      expect(analysis.asOf).toBe(asOf.toISOString());
      // Five claims: no row can have five on each side.
      expect(analysis.rows.every((r) => r.support === "anecdotal")).toBe(true);
    }
    // Far in the future every open regulatory clock has lapsed for the four claims still at the gate.
    const later = analyseDrivers(log.cases, claims, calibrations, charter, "sla_breach", new Date(asOf.getTime() + 400 * 86_400_000));
    expect(later.population.hits).toBeGreaterThanOrEqual(4);
    expect(byTarget.get("sla_breach")?.population.hits).toBe(0);
  });
});

/* ───────────────────────────── The card ───────────────────────────── */

describe("DriversCard", () => {
  const textOf = (html: string) =>
    html
      .replace(/<style[\s\S]*?<\/style>/g, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ");

  async function render(analysis: DriverAnalysis, extra: Record<string, unknown> = {}): Promise<string> {
    const { DriversCard } = await import("@/components/insights/DriversCard");
    return renderToStaticMarkup(createElement(DriversCard, { analysis, ...extra }));
  }

  const planted = () => {
    const { cases, claims } = plantedSet();
    return analyseDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF);
  };

  it("never prints 'root cause', and says what a single-attribute difference cannot show", async () => {
    for (const target of DRIVER_TARGETS) {
      const { cases, claims } = plantedSet();
      const html = await render(analyseDrivers(cases, claims, [calibration(id(0), false), calibration(id(13), true)], CHARTER, target, ASOF));
      expect(html.toLowerCase()).not.toContain("root cause");
      expect(html.toLowerCase()).not.toContain("root-cause");
      expect(html.toLowerCase()).not.toContain("happy path");
    }
    const text = textOf(await render(planted()));
    expect(text).toContain("one attribute at a time");
    expect(text).toContain("combination");
    expect(text).toContain("No significance test is applied");
    expect(text).toContain("a place to look, not an explanation");
  });

  it("offers the five targets as plain links, with the current one marked", async () => {
    const html = await render(planted());
    const links = [...html.matchAll(/<a[^>]*href="([^"]+)"[^>]*>/g)].map((m) => m[0]);
    for (const target of DRIVER_TARGETS) expect(html).toContain(`href="/insights/dwell?target=${target}#drivers"`);
    expect(links.filter((a) => a.includes('aria-current="page"'))).toHaveLength(1);
    expect(links.find((a) => a.includes('aria-current="page"'))).toContain("target=sla_breach");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("<form");
  });

  it("prints both sides as counts and labels thin rows 'anecdotal' in words", async () => {
    const { cases, claims } = plantedSet();
    cases.push(caseOf(id(100), { jurisdiction: "WY" }));
    claims.push(late(id(100)));
    const text = textOf(await render(analyseDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF)));
    // water_damage: all 12 late, against 1 late (the WY claim) among the 13 others. WY: 1 of 1 against 12 of 24.
    expect(text).toContain("12 of 12");
    expect(text).toContain("1 of 13");
    expect(text).toContain("12 of 24");
    expect(text).toContain("1 of 1 ");
    expect(text).toContain("Anecdotal");
    expect(text).toContain("Indicative");
    expect(text).toContain(`fewer than ${MIN_SUPPORT} claims`);
    expect(text).toContain("13 of 25 claims");
  });

  it("prints no percentage and no point difference while either side is under 30 claims", async () => {
    const text = textOf(await render(planted()));
    expect(text).not.toContain("%");
    expect(text).not.toMatch(/\d\s*pts/);
    expect(text).toContain("more often in this group");
    expect(text).toContain("less often in this group");
    expect(text).toContain("no difference");
    expect(text).toContain("from 30 claims on each side");
  });

  it("prints the difference in points once both sides have 30 claims", async () => {
    const cases: TraceCase[] = [];
    const claims: ClaimRecord[] = [];
    // 40 water claims, 30 of them late; 40 collision claims, 10 of them late: +50 points, 30 or more on each side.
    for (let i = 0; i < 80; i++) {
      const water = i < 40;
      cases.push(caseOf(id(i), { lossType: water ? "water_damage" : "collision" }));
      claims.push((water ? i < 30 : i < 50) ? late(id(i)) : clean(id(i)));
    }
    const text = textOf(await render(analyseDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF)));
    expect(text).toContain("30 of 40 (75%)");
    expect(text).toContain("10 of 40 (25%)");
    expect(text).toContain("+50 pts");
    expect(text).toContain("−50 pts");
  });

  it("says so when there is nothing to compare, instead of a table of zeros", async () => {
    const { cases, claims } = plantedSet();
    const none = await render(analyseDrivers(cases, claims, [], CHARTER, "rework", ASOF));
    expect(none).not.toContain("<table");
    expect(textOf(none)).toContain("0 of 24 claims");
    expect(textOf(none)).toContain("Nothing to compare");

    const empty = await render(analyseDrivers([], [], [], CHARTER, "any_deviation", ASOF));
    expect(empty).not.toContain("<table");
    expect(textOf(empty)).toContain("No claims to compare");
  });

  it("lists the attributes it left out and why", async () => {
    const cases = [
      ...Array.from({ length: 6 }, (_, i) => caseOf(id(i), { routing: "human_review", payoutBand: "over_5k" })),
      ...Array.from({ length: 6 }, (_, i) => caseOf(id(10 + i), { routing: "straight_through", payoutBand: "under_1k" })),
      caseOf(id(20), { routing: "not_graded" }),
    ];
    const text = textOf(await render(analyseDrivers(cases, cases.map((c) => clean(c.caseId)), [], CHARTER, "sent_to_human", ASOF)));
    expect(text).toContain("Routing at the gate");
    expect(text).toContain("it is the target itself");
    expect(text).toContain("1 claim left out");
    expect(text).toContain("over $5,000");
  });

  it("escapes hostile attribute values", async () => {
    const hostile = `<img src=x onerror=alert(1)>`;
    const cases = Array.from({ length: 12 }, (_, i) => caseOf(id(i), { lossType: i < 6 ? hostile : `"><script>alert(2)</script>` }));
    const claims = cases.map((c, i) => (i < 3 ? late(c.caseId) : clean(c.caseId)));
    const html = await render(analyseDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF));
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("tells the reader when the requested target was not recognised", async () => {
    const text = textOf(await render(planted(), { unknownTarget: true }));
    expect(text).toContain("That target is not one of the five");
  });

  it("caps the table and says how many rows are only in the API", async () => {
    const cases = Array.from({ length: 60 }, (_, i) => caseOf(id(i), { jurisdiction: `S${i % 30}` }));
    const claims = cases.map((c, i) => (i % 7 === 0 ? late(c.caseId) : clean(c.caseId)));
    const analysis = analyseDrivers(cases, claims, [], CHARTER, "sla_breach", ASOF);
    expect(analysis.rows).toHaveLength(30);
    const html = await render(analysis);
    expect(html.match(/<tr/g)?.length).toBe(1 + 15);
    expect(textOf(html)).toContain("15 more rows");
    expect(html).toContain("/api/insights/drivers?target=sla_breach");
  });
});
