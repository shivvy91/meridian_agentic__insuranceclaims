/**
 * The Proving Cohort's schedule: a pure function of (seed, waves, sample).
 *
 * `planCohort` reads no clock and no store. It decides, from one seeded generator, the order and day each FNOL
 * builder arrives on, the script each scripted reviewer follows, and where the planted effects go. The seeder
 * (index.ts) then plays the plan through the real pipeline; what the pipeline decides (routing, payable amounts) is
 * not known here, so planted effects are addressed by slot ("the 2nd straight-through payout of wave A") and
 * resolved while seeding.
 *
 * Day numbers are whole days after day 0 (12:00 UTC on the policy-book day). Within a day the simulated clock does
 * not move.
 */
import { NAIC_MODEL_PROFILE } from "@/core/regulatory";
import { buildSamplePolicies } from "@/data/policies";
import { cohortBuilders, sampleBuilders, type CohortBuilder, type CohortBuilderSource } from "./cases";
import { createPrng, normalizeSeed, type Prng } from "./prng";
import { COHORT_OWNER, drawReviewScript, type ReviewScript } from "./reviewers";

const DAY_MS = 86_400_000;
/** Only used to measure a builder's declared loss-day offset; no cohort date derives from it. */
const REFERENCE_BASE = new Date(Date.UTC(2026, 0, 1, 12));

export const COHORT_GENERATOR = "proving-cohort/1";
export const DEFAULT_COHORT_SEED = 7;

export type WaveId = "A" | "B";
export const WAVE_IDS: readonly WaveId[] = ["A", "B"];
/** First arrival day of each wave. */
export const WAVE_START_DAY: Record<WaveId, number> = { A: 0, B: 14 };
/** Each wave arrives over this many consecutive days (about three claims a day at full size). */
export const WAVE_ARRIVAL_DAYS = 12;
/** Daily sweeps continue this many days after the last arrival day of the last wave, so every scripted review has been applied. */
export const REVIEW_TAIL_DAYS = 25;
/** The day between the waves on which the threshold amendment is filed and accepted (two-wave cohorts only). */
export const AMENDMENT_DAY = 13;
export const AMENDMENT_KEY = "routing.autoApproveLimitCents" as const;
/** $2,500.00: the straight-through limit the day-13 amendment tightens to. */
export const AMENDMENT_LIMIT_CENTS = 250_000;

/**
 * The SLA sweep sends the "more time needed" notice once a decision is due within this many days. Mirrors
 * STATUS_LETTER_LEAD_DAYS in src/core/runtime.ts (which this package must not import); a test pins them equal.
 */
export const NOTICE_LEAD_DAYS = 3;
/** A review can only be held past its decision date if the claim arrived on these days of its wave. */
export const LATE_ARRIVAL_OFFSETS = { from: 6, to: 8 } as const;
/**
 * The sweep is skipped on these days of a wave: every notice day of a calendar-day decision clock that started in
 * the window above. A clock started on day a is due at the end of day a + 21 (the model's decision days); on the
 * noon clock the sweep would send the notice on days a + 19, a + 20 and a + 21.
 */
export const OUTAGE_OFFSETS = {
  from: LATE_ARRIVAL_OFFSETS.from + NAIC_MODEL_PROFILE.decisionDays - (NOTICE_LEAD_DAYS - 1),
  to: LATE_ARRIVAL_OFFSETS.to + NAIC_MODEL_PROFILE.decisionDays,
} as const;

/** Planted-effect totals for a full cohort (3 payout reversals, 3 late reviews, 4 claims left open), split across the waves. */
const QUOTAS: Record<1 | 2, { payoutReversals: number[]; lateReviews: number[]; leftOpen: number[] }> = {
  1: { payoutReversals: [3], lateReviews: [3], leftOpen: [4] },
  2: { payoutReversals: [2, 1], lateReviews: [2, 1], leftOpen: [2, 2] },
};
/** A sampled wave gets a proportional share of each quota, and at least one of each effect. */
const scaledQuota = (quota: number, builders: number, full: number) => Math.max(1, Math.round((quota * builders) / full));
/** How far past the quota a slot number may reach (so effects are not always the first eligible claims). */
const SLOT_SPREAD = { payoutReversals: 2, lateReviews: 1, leftOpen: 3 } as const;
/** Below this many builders in a wave, slots are packed (1..quota) so a sampled cohort still shows each effect. */
const PACKED_BELOW = 20;

export interface CohortPlanEntry {
  /** Unique in the plan: "<wave>:<builder id>". */
  key: string;
  wave: WaveId;
  builderId: string;
  source: CohortBuilderSource;
  /** Demo scenario id or golden case id. */
  caseId: string;
  group: string;
  /** Whole days after day 0. */
  arrivalDay: number;
  /** `submission.scenario` of the claim ("cohort:<wave>:<builder id>"). */
  scenario: string;
  /**
   * The policy the planner expects the claim to land on: the declared number when it is in the policy book, else
   * the policyholder matched by the claimant's email. Absent when neither identifies one.
   */
  policyNumber?: string;
  /** Declared loss day as a day number; absent when the FNOL gives no date (intake may still extract one). */
  lossDay?: number;
  script: ReviewScript;
}

/** "The nth eligible claim of the wave", counted in arrival order from 1. */
export interface PlantSlots {
  wave: WaveId;
  nth: number[];
}

export interface SweepOutage {
  wave: WaveId;
  /** Arrival days whose reviews can be held (inclusive). */
  lateArrivalDays: { from: number; to: number };
  /** Days on which the daily SLA sweep is skipped (inclusive). */
  days: { from: number; to: number };
}

export interface CohortPlan {
  generator: string;
  seed: number;
  waves: 1 | 2;
  /** Builders per wave when sampled; absent for a full cohort. */
  sample?: number;
  buildersPerWave: number;
  /** In submission order: by arrival day, then the seeded order. */
  entries: CohortPlanEntry[];
  planted: {
    /** Straight-through payouts returned the day after payment and re-issued. */
    payoutReversals: PlantSlots[];
    /** Reviews held until after the decision due date (among gate claims that arrived in the late window). */
    lateReviews: PlantSlots[];
    /** Claims left waiting at the gate (among gate claims that arrived outside the late window). */
    leftOpen: PlantSlots[];
    sweepOutages: SweepOutage[];
  };
  /** The threshold amendment filed and accepted between the waves; null for a one-wave cohort. */
  amendment: { day: number; key: typeof AMENDMENT_KEY; toCents: number; by: string } | null;
  /** Builders whose declared (policy, loss day) pair is shared with an unrelated builder because no arrival day avoided it. */
  unresolvedCollisions: number;
  /** Builders placed on a day where a guessed (reserved) loss day overlaps another builder's; they may or may not collide. */
  reservedDayOverlaps: number;
  /** The last simulated day (the last daily sweep). */
  lastDay: number;
}

interface Declared {
  policyNumber?: string;
  /** The declared loss date as whole days relative to arrival; undefined when the FNOL gives no date. */
  lossOffset?: number;
}

/** Policy numbers of the sample book and the policyholder email each belongs to (dates are irrelevant here). */
function policyIndex(): { known: ReadonlySet<string>; byEmail: ReadonlyMap<string, string> } {
  const book = buildSamplePolicies(REFERENCE_BASE);
  return { known: new Set(book.map((p) => p.policyNumber.toUpperCase())), byEmail: new Map(book.map((p) => [p.holderEmail.toLowerCase(), p.policyNumber.toUpperCase()])) };
}

/** What the FNOL itself says about which policy and which day: inputs only, never a label. */
function declaredFacts(builder: CohortBuilder, index: ReturnType<typeof policyIndex>): Declared {
  const submission = builder.build(REFERENCE_BASE);
  const declared = submission.policyNumber?.trim().toUpperCase();
  const policyNumber = declared && index.known.has(declared) ? declared : index.byEmail.get(submission.claimantEmail?.trim().toLowerCase() ?? "");
  const lossMs = submission.lossDate ? Date.parse(submission.lossDate) : Number.NaN;
  return { policyNumber, lossOffset: Number.isNaN(lossMs) ? undefined : Math.round((lossMs - REFERENCE_BASE.getTime()) / DAY_MS) };
}

/**
 * The (policy, loss day) pairs a builder occupies when it arrives on `arrivalDay`. A declared date gives one
 * certain pair. With no declared date the planner reserves the arrival day and the day before, where a phrase such
 * as "this morning" or "last night" would put the loss: a guess, so those pairs are only avoided when possible.
 * Anything vaguer cannot be planned and is counted after seeding (CohortStatus.crossClaimSignals).
 */
function lossKeys(d: Declared, arrivalDay: number): { certain: string[]; reserved: string[] } {
  if (d.policyNumber === undefined) return { certain: [], reserved: [] };
  const key = (offset: number) => `${d.policyNumber}|${arrivalDay + offset}`;
  return d.lossOffset !== undefined ? { certain: [key(d.lossOffset)], reserved: [] } : { certain: [], reserved: [key(0), key(-1)] };
}

function slots(prng: Prng, quota: number, spread: number, packed: boolean): number[] {
  return quota <= 0 ? [] : prng.distinctInts(quota, 1, packed ? quota : quota + spread);
}

/**
 * The deterministic schedule for a cohort. Same arguments, same plan; the plan holds no dates, ids or hashes.
 * `sample` keeps the first N builders of the canonical list per wave (tests and quick runs).
 */
export function planCohort(seed: number = DEFAULT_COHORT_SEED, waves: 1 | 2 = 2, sample?: number): CohortPlan {
  const prng = createPrng(seed);
  const full = cohortBuilders();
  const builders = sampleBuilders(full, sample);
  const index = policyIndex();
  const facts = new Map(builders.map((b) => [b.id, declaredFacts(b, index)]));
  const groupIds = [...new Set(builders.map((b) => b.group))];
  const waveIds = WAVE_IDS.slice(0, waves);
  const quotas = QUOTAS[waves];
  const packed = builders.length < PACKED_BELOW;

  const entries: (CohortPlanEntry & { order: number })[] = [];
  /** Which wave group holds each (policy, loss day) pair, and whether that pair is certain or a reserved guess. */
  const taken = new Map<string, { group: string; certain: boolean }>();
  let unresolvedCollisions = 0;
  let reservedDayOverlaps = 0;
  let order = 0;

  for (const wave of waveIds) {
    const start = WAVE_START_DAY[wave];
    const arrivalOrder = prng.shuffle(groupIds).flatMap((group) => builders.filter((b) => b.group === group));
    const scripts = arrivalOrder.map(() => drawReviewScript(prng));
    const groupDay = new Map<string, number>();

    arrivalOrder.forEach((builder, i) => {
      const waveGroup = `${wave}:${builder.group}`;
      let day = groupDay.get(builder.group);
      if (day === undefined) {
        const members = arrivalOrder.filter((b) => b.group === builder.group).map((b) => facts.get(b.id) ?? {});
        const keysOn = (offset: number) => members.map((m) => lossKeys(m, start + offset));
        const others = (key: string) => {
          const holder = taken.get(key);
          return holder !== undefined && holder.group !== waveGroup ? holder : undefined;
        };
        /** 0 = free; 1 = overlaps only a guessed loss day; 2 = two declared loss days on one policy (a certain collision). */
        const conflict = (offset: number): 0 | 1 | 2 => {
          const keys = keysOn(offset);
          if (keys.some((k) => k.certain.some((key) => others(key)?.certain === true))) return 2;
          return keys.some((k) => k.certain.some((key) => others(key) !== undefined) || k.reserved.some((key) => others(key) !== undefined)) ? 1 : 0;
        };
        // Start from an even spread and nudge forward (wrapping inside the wave) to the least-conflicting day.
        const first = Math.floor((i * WAVE_ARRIVAL_DAYS) / arrivalOrder.length);
        const candidates = Array.from({ length: WAVE_ARRIVAL_DAYS }, (_, step) => (first + step) % WAVE_ARRIVAL_DAYS);
        const offset = candidates.find((o) => conflict(o) === 0) ?? candidates.find((o) => conflict(o) === 1) ?? first;
        const level = conflict(offset);
        if (level === 2) unresolvedCollisions += 1;
        else if (level === 1) reservedDayOverlaps += 1;
        day = start + offset;
        groupDay.set(builder.group, day);
        for (const k of keysOn(offset)) {
          for (const key of k.certain) if (taken.get(key)?.certain !== true) taken.set(key, { group: waveGroup, certain: true });
          for (const key of k.reserved) if (!taken.has(key)) taken.set(key, { group: waveGroup, certain: false });
        }
      }
      const declared = facts.get(builder.id) ?? {};
      entries.push({
        key: `${wave}:${builder.id}`,
        wave,
        builderId: builder.id,
        source: builder.source,
        caseId: builder.caseId,
        group: builder.group,
        arrivalDay: day,
        scenario: `cohort:${wave}:${builder.id}`,
        ...(declared.policyNumber !== undefined ? { policyNumber: declared.policyNumber } : {}),
        ...(declared.lossOffset !== undefined ? { lossDay: day + declared.lossOffset } : {}),
        script: scripts[i],
        order: order++,
      });
    });
  }

  const planted: CohortPlan["planted"] = { payoutReversals: [], lateReviews: [], leftOpen: [], sweepOutages: [] };
  waveIds.forEach((wave, w) => {
    const start = WAVE_START_DAY[wave];
    const quota = (q: number) => scaledQuota(q, builders.length, full.length);
    planted.payoutReversals.push({ wave, nth: slots(prng, quota(quotas.payoutReversals[w]), SLOT_SPREAD.payoutReversals, packed) });
    planted.lateReviews.push({ wave, nth: slots(prng, quota(quotas.lateReviews[w]), SLOT_SPREAD.lateReviews, packed) });
    planted.leftOpen.push({ wave, nth: slots(prng, quota(quotas.leftOpen[w]), SLOT_SPREAD.leftOpen, packed) });
    planted.sweepOutages.push({
      wave,
      lateArrivalDays: { from: start + LATE_ARRIVAL_OFFSETS.from, to: start + LATE_ARRIVAL_OFFSETS.to },
      days: { from: start + OUTAGE_OFFSETS.from, to: start + OUTAGE_OFFSETS.to },
    });
  });

  const sorted = entries.sort((a, b) => a.arrivalDay - b.arrivalDay || a.order - b.order).map(({ order: _order, ...entry }) => entry);
  const lastArrivalDay = WAVE_START_DAY[waveIds[waveIds.length - 1]] + WAVE_ARRIVAL_DAYS - 1;
  return {
    generator: COHORT_GENERATOR,
    seed: normalizeSeed(seed),
    waves,
    ...(sample !== undefined && builders.length < full.length ? { sample } : {}),
    buildersPerWave: builders.length,
    entries: sorted,
    planted,
    amendment: waves === 2 ? { day: AMENDMENT_DAY, key: AMENDMENT_KEY, toCents: AMENDMENT_LIMIT_CENTS, by: COHORT_OWNER } : null,
    unresolvedCollisions,
    reservedDayOverlaps,
    lastDay: lastArrivalDay + REVIEW_TAIL_DAYS,
  };
}

/* ───────────────────────────── Reading a plan ───────────────────────────── */

export function slotsFor(slots: readonly PlantSlots[], wave: WaveId): ReadonlySet<number> {
  return new Set(slots.find((s) => s.wave === wave)?.nth ?? []);
}

export function isOutageDay(plan: Pick<CohortPlan, "planted">, day: number): boolean {
  return plan.planted.sweepOutages.some((o) => day >= o.days.from && day <= o.days.to);
}

export function inLateArrivalWindow(plan: Pick<CohortPlan, "planted">, entry: Pick<CohortPlanEntry, "wave" | "arrivalDay">): boolean {
  return plan.planted.sweepOutages.some((o) => o.wave === entry.wave && entry.arrivalDay >= o.lateArrivalDays.from && entry.arrivalDay <= o.lateArrivalDays.to);
}

/** Totals a plan asks for (what the seeder applies can be lower when a wave has too few eligible claims). */
export function plannedTotals(plan: Pick<CohortPlan, "planted">): { payoutReversals: number; lateReviews: number; leftOpen: number } {
  const count = (slots: readonly PlantSlots[]) => slots.reduce((sum, s) => sum + s.nth.length, 0);
  return { payoutReversals: count(plan.planted.payoutReversals), lateReviews: count(plan.planted.lateReviews), leftOpen: count(plan.planted.leftOpen) };
}
