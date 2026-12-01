/**
 * Proving Cohort — the seeded synthetic history (WP1).
 *
 * `seedCohort` resets the store and plays a deterministic plan (plan.ts) through the REAL pipeline on a simulated
 * clock: FNOLs arrive day by day, scripted reviewers decide (reviewers.ts), a few authored effects are planted, the
 * SLA sweep runs daily, and between the two waves one threshold amendment is filed and accepted so two
 * charter-version cohorts exist. Every analytic view needs more than five demo claims to show anything; this is how
 * they get them without pretending the result is a finding.
 *
 * Isolation: the plan runs on a sibling service spawned on the same Database and ledger with the simulated LLM,
 * mock integrations and the documented default routing forced through its config patch, so a developer's
 * environment cannot change the outcome. Seeding is refused while any integration of the calling runtime is live.
 *
 * What is reproducible for a seed: the plan, claim ids, statuses, routing decisions and Calibration Log counts.
 * What is not: event ids, ledger hashes and absolute dates (they follow the policy-book day).
 *
 * Must not import @/core/runtime or evals/lib/runner (import cycle).
 */
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { DEFAULT_ROUTING } from "@/agents/assayer/charter";
import type { Database } from "@/core/db";
import { ConflictError, ValidationError, errorMessage } from "@/core/errors";
import { clockCounting, profileForState } from "@/core/regulatory";
import type { MeridianService } from "@/core/service";
import type { ClaimRecord, CohortOptions, CohortResult, CohortStatus, HumanReviewInput } from "@/core/types";
import type { InsightDeps } from "../deps";
import { isSyntheticClaim } from "../format";
import { cohortBuilders, policyBookDay } from "./cases";
import {
  COHORT_GENERATOR,
  DEFAULT_COHORT_SEED,
  NOTICE_LEAD_DAYS,
  WAVE_IDS,
  inLateArrivalWindow,
  isOutageDay,
  planCohort,
  plannedTotals,
  slotsFor,
  type CohortPlan,
  type CohortPlanEntry,
  type WaveId,
} from "./plan";
import {
  BETTERMENT_FLOOR_CENTS,
  COHORT_REVIEWERS,
  PROOF_OF_LOSS_WINDOW_DAYS,
  REASON_CODES,
  REQUEST_INFO_RATE,
  BETTERMENT_RATE,
  isThirdPartyClaimant,
  scriptedDecision,
  scriptedFirstAction,
} from "./reviewers";

const DAY_MS = 86_400_000;

/** Id of the `meta` document that holds the CohortStatus of the cohort in the store. Removed by reset(). */
export const COHORT_MARKER_ID = "cohort:current";
/** Notes that record something that went wrong while seeding start with this (scripts/cohort.ts exits 1 on any). */
export const COHORT_ERROR_PREFIX = "error: ";
/** The only note of the provisional marker written right after the reset; replaced when seeding finishes. */
export const SEEDING_UNFINISHED_NOTE = `${COHORT_ERROR_PREFIX}seeding started and did not finish; the store holds part of a cohort. Seed again or reset the store.`;
/** The note written when the day-13 amendment could not be filed and accepted. */
export const AMENDMENT_SKIPPED = "amendment step skipped";

const COHORT_ACTOR = { type: "system" as const, id: "proving-cohort" };

/**
 * Indicator codes that compare a claim with EARLIER claims on the same policy. Mirrors RELATED_CLAIM_SIGNAL_CODES
 * in src/agents/verification/rules.ts (not imported, to keep this package out of the agent graph); a test pins
 * them equal.
 */
export const CROSS_CLAIM_SIGNAL_CODES: ReadonlySet<string> = new Set(["DUPLICATE_PAID_CLAIM", "DUPLICATE_OPEN_CLAIM", "REFILED_AFTER_DENIAL", "POSSIBLE_SPLIT_CLAIM"]);

/** Forced on the sibling runtime whatever the environment says. */
const OFFLINE_PATCH = {
  llm: { mode: "simulated" },
  routing: { ...DEFAULT_ROUTING },
  stripe: { live: false },
  salesforce: { live: false },
  email: { live: false },
  vercel: { live: false },
} as const;

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const money = (cents: number) => usd.format(cents / 100);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const percent = (rate: number) => `${Math.round(rate * 100)}%`;

/* ───────────────────────────── Reading the marker ───────────────────────────── */

/**
 * Limits of the stored marker. `readCohortStatus` treats a marker outside them as absent, so the seeder must never
 * write one: a cohort that had many seeding errors is exactly the one that has to keep its label and its error notes.
 */
const MAX_NOTES = 100;
const MAX_NOTE_CHARS = 2_000;
const MAX_PLANTED_EFFECTS = 50;
/** Seeding errors listed on the marker; any beyond these are counted in one closing error note. */
export const MAX_ERRORS_LISTED = 40;

const isoInstant = z.string().refine((s) => !Number.isNaN(Date.parse(s)));
const markerSchema = z.object({
  loaded: z.literal(true),
  generator: z.string().max(64).optional(),
  seed: z.number().int().min(0).optional(),
  waves: z.number().int().min(1).max(2).optional(),
  claims: z.number().int().min(0).optional(),
  dayZero: isoInstant.optional(),
  endsAt: isoInstant.optional(),
  charterVersions: z.array(z.string().max(32)).max(50).optional(),
  plantedEffects: z.array(z.string().max(MAX_NOTE_CHARS)).max(MAX_PLANTED_EFFECTS).optional(),
  crossClaimSignals: z.number().int().min(0).optional(),
  routing: z
    .object({ mode: z.enum(["always_human", "risk_based"]), autoApproveLimitCents: z.number().int().min(0), minGradeScore: z.number(), maxFraudScore: z.number() })
    .optional(),
  notes: z.array(z.string().max(MAX_NOTE_CHARS)).max(MAX_NOTES).optional(),
});

/** A line cut to the marker's length limit (seeding messages are bounded already; this keeps the guarantee local). */
const fitLine = (line: string): string => (line.length > MAX_NOTE_CHARS ? `${line.slice(0, MAX_NOTE_CHARS - 1)}…` : line);

/**
 * The cohort marker (`meta` document "cohort:current"), or `{ loaded: false }` when no synthetic cohort is in the
 * store. A marker that does not have the expected shape is treated as absent rather than trusted.
 */
export async function readCohortStatus(db: Database): Promise<CohortStatus> {
  const doc = await db.collection<{ id: string }>("meta").get(COHORT_MARKER_ID);
  if (!doc) return { loaded: false };
  const parsed = markerSchema.safeParse(doc);
  return parsed.success ? parsed.data : { loaded: false };
}

/** The seeding problems recorded on a cohort (empty when it seeded cleanly). At most MAX_ERRORS_LISTED, plus one summary line. */
export function cohortErrors(status: Pick<CohortStatus, "notes">): string[] {
  return (status.notes ?? []).filter((n) => n.startsWith(COHORT_ERROR_PREFIX)).map((n) => n.slice(COHORT_ERROR_PREFIX.length));
}

/** How many seeding errors there were, including the ones the capped notes only count ("… (109 in all)"). */
export function cohortErrorCount(status: Pick<CohortStatus, "notes">): number {
  const errors = cohortErrors(status);
  const total = /\((\d+) in all\)/.exec(errors.at(-1) ?? "");
  return total ? Number(total[1]) : errors.length;
}

/* ───────────────────────────── Options and guards ───────────────────────────── */

export interface ResolvedCohortOptions {
  seed: number;
  waves: 1 | 2;
  sample?: number;
}

/** Applies the defaults (seed 7, two waves, every builder) and rejects anything else with a ValidationError. */
export function resolveCohortOptions(opts: CohortOptions | undefined): ResolvedCohortOptions {
  const o = opts ?? {};
  const issues: { path: string; message: string }[] = [];
  const seed = o.seed ?? DEFAULT_COHORT_SEED;
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffff_ffff) issues.push({ path: "seed", message: "must be an integer between 0 and 4294967295" });
  const waves = o.waves ?? 2;
  if (waves !== 1 && waves !== 2) issues.push({ path: "waves", message: "must be 1 or 2" });
  const max = cohortBuilders().length;
  if (o.sample !== undefined && (!Number.isInteger(o.sample) || o.sample < 1 || o.sample > max)) issues.push({ path: "sample", message: `must be an integer between 1 and ${max}` });
  if (issues.length > 0) throw new ValidationError(`Invalid cohort options: ${issues.map((i) => `${i.path} ${i.message}`).join("; ")}`, issues);
  return { seed, waves, ...(o.sample !== undefined ? { sample: o.sample } : {}) };
}

/** The integrations of this runtime that are live (empty when the cohort may run). */
export function liveIntegrations(config: InsightDeps["config"]): string[] {
  return (["stripe", "salesforce", "email", "vercel"] as const).filter((name) => config[name].live);
}

function assertSeedable(deps: InsightDeps): void {
  const live = liveIntegrations(deps.config);
  if (live.length > 0) {
    throw new ConflictError(`The Proving Cohort resets the store and only runs against mock integrations; live now: ${live.join(", ")}. Nothing was changed.`);
  }
  if (deps.db.dataDir === ":memory:") {
    throw new ConflictError("The Proving Cohort needs a file-backed data directory (an in-memory store keeps stale adapter handles after the reset). Nothing was changed.");
  }
}

/** Belt and braces: the sibling must report the simulated LLM and mock adapters before anything is wiped. */
async function assertOffline(sibling: MeridianService): Promise<void> {
  const notOffline = (await sibling.integrationStatus()).filter((s) => s.mode === "live" || s.mode === "llm").map((s) => s.id);
  if (notOffline.length > 0) throw new ConflictError(`The Proving Cohort could not force an offline runtime (${notOffline.join(", ")}). Nothing was changed.`);
}

const g = globalThis as unknown as { __meridianCohortSeeding?: WeakSet<Database> };

/* ───────────────────────────── Seeding ───────────────────────────── */

type Action = { kind: "first_action" | "decision" | "late_decision" | "reverse_payout"; claimId: string; entry: CohortPlanEntry };

interface WaveCounters {
  straightThrough: number;
  gate: number;
  lateEligible: number;
}

/**
 * For a claim at the gate: the first simulated day after its decision due date, provided every day on which the
 * sweep would have sent the "more time needed" notice is a planned outage day. Undefined when the review cannot be
 * held past the clock (no open decision clock, or a notice would go out and extend it).
 */
export function heldDecisionDay(claim: Pick<ClaimRecord, "compliance">, plan: Pick<CohortPlan, "planted" | "lastDay">, arrivalDay: number, timeOf: (day: number) => number): number | undefined {
  const clock = claim.compliance.clocks.find((c) => c.key === "decision_21d" && c.status === "open" && !c.satisfiedAt && !c.extendedAt);
  if (!clock) return undefined;
  const due = Date.parse(clock.dueAt);
  if (Number.isNaN(due)) return undefined;
  let noticeDays = 0;
  for (let day = arrivalDay; day <= plan.lastDay; day++) {
    const at = timeOf(day);
    if (at > due) return noticeDays > 0 ? day : undefined;
    if (due - at <= NOTICE_LEAD_DAYS * DAY_MS) {
      if (!isOutageDay(plan, day)) return undefined;
      noticeDays += 1;
    }
  }
  return undefined;
}

/**
 * Only claims whose decision clock counts calendar days may be left open. For those, the notice days of a claim that
 * arrived outside the late window can never all fall inside a sweep outage, whatever weekday day 0 is. A business-day
 * clock (its length in calendar days depends on the weekday) could, and the claim would breach its clock unplanned.
 */
export function decisionClockCountsCalendarDays(claim: Pick<ClaimRecord, "compliance">): boolean {
  return clockCounting(profileForState(claim.compliance.jurisdiction), "decision_21d") === "calendar";
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return a.localeCompare(b);
}

const idList = (ids: readonly string[]) => (ids.length > 0 ? `: ${ids.join(", ")}` : "");
const dayRange = (r: { from: number; to: number }) => `${r.from}-${r.to}`;

/** The claim's latest information request asks for a signed, sworn proof of loss. */
function requestsProofOfLoss(claim: ClaimRecord): boolean {
  const last = [...(claim.review?.history ?? [])].reverse().find((h) => h.decision === "request_info");
  return (last?.infoRequested ?? []).some((item) => /proof of loss/i.test(item));
}

/**
 * Who the claims waiting on an information request are, by what the policy asks of them: homeowners and renters
 * insureds answer under the Duties After Loss condition (60 days after the request for a signed, sworn proof of loss),
 * Personal Auto Policy insureds under a duties condition that sets no fixed period, and a third-party claimant under
 * no condition of the insured's policy. Empty when nothing is waiting.
 */
export function waitingBreakdown(waiting: readonly ClaimRecord[]): string {
  const is = (n: number) => (n === 1 ? "is" : "are");
  const thirdParty = waiting.filter(isThirdPartyClaimant).length;
  const insureds = waiting.filter((c) => !isThirdPartyClaimant(c));
  const lob = (c: ClaimRecord) => c.intake?.lineOfBusiness;
  const property = insureds.filter((c) => lob(c) === "homeowners" || lob(c) === "renters");
  const auto = insureds.filter((c) => lob(c) === "auto").length;
  const other = insureds.length - property.length - auto;
  const proofOfLoss = property.filter(requestsProofOfLoss).length;
  const parts: string[] = [];
  if (property.length > 0) {
    parts.push(
      `${property.length} ${is(property.length)} ${property.length === 1 ? "a homeowners or renters insured" : "homeowners or renters insureds"} asked for information under the policy's Duties After Loss condition${
        proofOfLoss > 0 ? `, ${proofOfLoss} of them for a signed, sworn proof of loss, which that condition allows ${PROOF_OF_LOSS_WINDOW_DAYS} days after the request to send` : ""
      }`,
    );
  }
  if (auto > 0) parts.push(`${auto} ${is(auto)} ${auto === 1 ? "a Personal Auto Policy insured" : "Personal Auto Policy insureds"}, whose duties condition sets no fixed period to answer`);
  if (thirdParty > 0) {
    parts.push(`${thirdParty} ${is(thirdParty)} ${thirdParty === 1 ? "a third-party claimant" : "third-party claimants"} asked for what a liability claim needs (the insured's duties condition does not bind a third party)`);
  }
  if (other > 0) parts.push(`${other} ${is(other)} ${other === 1 ? "an insured" : "insureds"} with no line of business on file`);
  return parts.length > 0 ? `Of these, ${parts.join("; ")}` : "";
}

/**
 * What a held review's late action left behind when it was not a decision: a referral the script does not clear (a
 * third-party claimant's, for one) gets its information request late and keeps waiting, so the planted breach is an
 * open decision clock past its due date, not a late decision. Read from the claim files; empty when every held review
 * ended in a decision.
 */
export function heldReviewOutcome(heldClaims: readonly ClaimRecord[]): string {
  const waiting = heldClaims.filter((c) => c.status === "info_requested").sort((a, b) => a.id.localeCompare(b.id));
  if (waiting.length === 0) return "";
  const one = waiting.length === 1;
  const breached = waiting.filter((c) => c.compliance.clocks.some((k) => k.key === "decision_21d" && k.status === "breached")).length;
  const thirdParty = waiting.filter(isThirdPartyClaimant).length;
  const whose = thirdParty === waiting.length ? (one ? " (a third-party claimant's)" : " (third-party claimants')") : "";
  const clocks = one
    ? `Its decision clock is ${breached === 1 ? "" : "not "}recorded as breached`
    : breached === waiting.length
      ? "Their decision clocks are recorded as breached"
      : `${breached} of their ${waiting.length} decision clocks ${breached === 1 ? "is" : "are"} recorded as breached`;
  return `The held action on ${waiting.map((c) => c.id).join(", ")} ${one ? "was an information request, not a decision: a referral" : "were information requests, not decisions: referrals"} the script does not clear${whose}. ${clocks} and ${one ? "the claim is" : "the claims are"} still waiting (status info_requested), with no decision on file.`;
}

async function playPlan(deps: InsightDeps, options: ResolvedCohortOptions): Promise<CohortResult> {
  const started = performance.now();
  const plan = planCohort(options.seed, options.waves, options.sample);
  const builders = new Map(cohortBuilders().map((b) => [b.id, b]));
  const dayZero = policyBookDay(await deps.policies.list());
  const timeOf = (day: number) => dayZero.getTime() + day * DAY_MS;
  let today = 0;
  const sibling = deps.spawn(() => new Date(timeOf(today)), OFFLINE_PATCH);
  await assertOffline(sibling);
  await sibling.reset();
  // From here on the store holds synthetic claims, so it is marked as a cohort before the first claim is written. The
  // marker says seeding has not finished; the final write below replaces it on success. If anything after the reset
  // throws, the claims that were written still read as a (partial) cohort, never as real data.
  const provisional: CohortStatus = {
    loaded: true,
    generator: COHORT_GENERATOR,
    seed: plan.seed,
    waves: plan.waves,
    dayZero: dayZero.toISOString(),
    routing: { ...DEFAULT_ROUTING },
    notes: [SEEDING_UNFINISHED_NOTE],
  };
  await deps.db.collection<CohortStatus & { id: string }>("meta").upsert({ id: COHORT_MARKER_ID, ...provisional });

  const notes: string[] = [];
  const errors: string[] = [];
  const fail = (what: string, err: unknown) => errors.push(`${what}: ${errorMessage(err)}`);
  const schedule = new Map<number, Action[]>();
  const at = (day: number, action: Action) => schedule.set(day, [...(schedule.get(day) ?? []), action]);
  const counters = new Map<WaveId, WaveCounters>(WAVE_IDS.map((w) => [w, { straightThrough: 0, gate: 0, lateEligible: 0 }]));
  const entryByClaim = new Map<string, CohortPlanEntry>();
  const held: string[] = [];
  const leftOpen: string[] = [];
  const reversed: string[] = [];
  let submitted = 0;
  let reviews = 0;
  let infoRequests = 0;
  let betterment = 0;
  let sweeps = 0;
  let sweepsSkipped = 0;
  let amendment: { id: string; provingRunId: string; version: string } | undefined;

  /** Applies the scripted review `build` returns; undefined means no action (the claim keeps waiting), which is not a review. */
  const review = async (action: Action, build: (claim: ClaimRecord) => HumanReviewInput | undefined): Promise<HumanReviewInput | undefined> => {
    const current = await sibling.getClaim(action.claimId);
    if (!current || (current.status !== "awaiting_human" && current.status !== "info_requested")) {
      errors.push(`review of ${action.claimId} (${action.entry.key}) skipped: claim is ${current?.status ?? "missing"}`);
      return undefined;
    }
    const input = build(current);
    if (!input) return undefined;
    const after = await sibling.recordHumanReview(action.claimId, input);
    reviews += 1;
    if (input.decision === "request_info") infoRequests += 1;
    if (input.reasonCode === REASON_CODES.betterment) betterment += 1;
    if (after.status === "failed") errors.push(`claim ${after.id} (${action.entry.key}) failed after its review`);
    return input;
  };

  const perform = async (action: Action): Promise<void> => {
    const { entry, claimId } = action;
    if (action.kind === "reverse_payout") {
      const current = await sibling.getClaim(claimId);
      const paymentId = current?.payment?.status === "posted" ? current.payment.outboundPaymentId : undefined;
      if (!paymentId) {
        errors.push(`payout reversal of ${claimId} (${entry.key}) skipped: no posted payout on file`);
        return;
      }
      await sibling.applyPayoutUpdate(paymentId, "returned", "Returned by the receiving bank (scripted cohort reversal)");
      const reissued = await sibling.advance(claimId);
      reversed.push(claimId);
      if (reissued.status !== "closed") errors.push(`claim ${claimId} (${entry.key}) is ${reissued.status} after its payout was re-issued`);
      return;
    }
    if (action.kind === "first_action" || action.kind === "late_decision") {
      // A review held past its decision date decides at once where the table has a decision; a referral the script
      // does not clear still gets the information request it needs, late.
      const script = action.kind === "late_decision" ? { ...entry.script, requestInfoFirst: false } : entry.script;
      const input = await review(action, (claim) => scriptedFirstAction(claim, script));
      if (input?.decision === "request_info") at(today + entry.script.infoWaitDays, { kind: "decision", claimId, entry });
      return;
    }
    // The follow-up to an information request: approve a referral the script clears; otherwise no action, and the
    // claim keeps waiting for what was requested (it is never denied for unmet duties).
    await review(action, (claim) => scriptedDecision(claim, entry.script));
  };

  const arrive = async (entry: CohortPlanEntry): Promise<void> => {
    const builder = builders.get(entry.builderId);
    if (!builder) throw new Error(`Proving Cohort: unknown builder ${entry.builderId}`);
    const claim = await sibling.submitClaim({ ...builder.build(new Date(timeOf(entry.arrivalDay))), scenario: entry.scenario });
    submitted += 1;
    entryByClaim.set(claim.id, entry);
    const wave = counters.get(entry.wave);
    if (!wave) throw new Error(`Proving Cohort: unknown wave ${entry.wave}`);

    if (claim.status === "awaiting_human") {
      if (inLateArrivalWindow(plan, entry)) {
        const lateDay = heldDecisionDay(claim, plan, entry.arrivalDay, timeOf);
        if (lateDay !== undefined) {
          wave.lateEligible += 1;
          const decideOn = lateDay + entry.script.lateByDays - 1;
          if (slotsFor(plan.planted.lateReviews, entry.wave).has(wave.lateEligible) && decideOn <= plan.lastDay) {
            held.push(claim.id);
            at(decideOn, { kind: "late_decision", claimId: claim.id, entry });
            return;
          }
        }
      } else if (decisionClockCountsCalendarDays(claim)) {
        wave.gate += 1;
        if (slotsFor(plan.planted.leftOpen, entry.wave).has(wave.gate)) {
          leftOpen.push(claim.id);
          return;
        }
      }
      at(entry.arrivalDay + entry.script.firstActionDelayDays, { kind: "first_action", claimId: claim.id, entry });
    } else if (claim.review?.straightThrough && claim.payment?.status === "posted") {
      wave.straightThrough += 1;
      if (slotsFor(plan.planted.payoutReversals, entry.wave).has(wave.straightThrough)) at(entry.arrivalDay + 1, { kind: "reverse_payout", claimId: claim.id, entry });
    } else if (claim.status === "failed") {
      errors.push(`claim ${claim.id} (${entry.key}) failed at ${claim.run.steps.find((s) => s.status === "failed")?.id ?? "an unknown step"}`);
    }
  };

  for (today = 0; today <= plan.lastDay; today++) {
    for (const entry of plan.entries.filter((e) => e.arrivalDay === today)) {
      try {
        await arrive(entry);
      } catch (err) {
        fail(`submission of ${entry.key}`, err);
      }
    }
    // Actions scheduled for today (including same-day reviews of today's arrivals), in the order they were scheduled.
    for (let i = 0; i < (schedule.get(today)?.length ?? 0); i++) {
      const action = schedule.get(today)?.[i];
      if (!action) continue;
      try {
        await perform(action);
      } catch (err) {
        fail(`${action.kind.replace(/_/g, " ")} on ${action.claimId} (${action.entry.key})`, err);
      }
    }
    if (plan.amendment && today === plan.amendment.day) {
      const { key, toCents, by } = plan.amendment;
      try {
        const run = await sibling.runProvingRun({ kind: "what_if", key, to: toCents }, by);
        const filed = await sibling.proposeThresholdAmendment({ key, to: toCents, proposedBy: by, provingRunId: run.id });
        await sibling.resolveAmendment(filed.id, "accepted", by);
        amendment = { id: filed.id, provingRunId: run.id, version: (await sibling.getCharter()).version };
      } catch (err) {
        notes.push(`${AMENDMENT_SKIPPED}: ${errorMessage(err)}`);
      }
    }
    if (isOutageDay(plan, today)) {
      sweepsSkipped += 1;
    } else {
      try {
        await sibling.slaSweep();
        sweeps += 1;
      } catch (err) {
        fail(`SLA sweep on day ${today}`, err);
      }
    }
  }
  today = plan.lastDay;

  /* What the store holds now. */
  const claims = (await sibling.listClaims()).filter(isSyntheticClaim);
  const charterVersions = [...new Set(claims.map((c) => c.grades.filter((gr) => gr.stage === "pre_decision").at(-1)?.charterVersion).filter((v): v is string => v !== undefined))].sort(compareVersions);
  const crossSignals = claims.flatMap((c) => (c.verification?.fraudSignals ?? []).filter((s) => CROSS_CLAIM_SIGNAL_CODES.has(s.code)).map(() => c.id));
  const groupSize = new Map<string, number>();
  for (const e of plan.entries) groupSize.set(`${e.wave}:${e.group}`, (groupSize.get(`${e.wave}:${e.group}`) ?? 0) + 1);
  const intended = crossSignals.filter((id) => {
    const e = entryByClaim.get(id);
    return e !== undefined && (groupSize.get(`${e.wave}:${e.group}`) ?? 0) > 1;
  }).length;
  const planned = plannedTotals(plan);
  const outages = plan.planted.sweepOutages.map((o) => dayRange(o.days)).join(" and ");
  // Referrals the script did not clear: asked for information, then left waiting for it (never denied for unmet duties).
  const waiting = claims.filter((c) => c.status === "info_requested").sort((a, b) => a.id.localeCompare(b.id));
  const requestAgeDays = (c: ClaimRecord) => {
    const asked = c.review?.history.find((h) => h.decision === "request_info")?.decidedAt;
    return asked ? Math.floor((timeOf(plan.lastDay) - Date.parse(asked)) / DAY_MS) : 0;
  };
  const oldestRequest = Math.max(0, ...waiting.map(requestAgeDays));
  // The 60 days are the homeowners and renters forms' period for a requested proof of loss; nothing else has one.
  const proofOfLossWithinWindow = waiting.some(requestsProofOfLoss) && oldestRequest < PROOF_OF_LOSS_WINDOW_DAYS;
  const waitingOn = waitingBreakdown(waiting);
  const heldOutcome = heldReviewOutcome(claims.filter((c) => held.includes(c.id)));

  const plantedEffects: string[] = [
    `Reviewer decisions are scripted: ${plural(reviews - infoRequests, "decision")} and ${plural(infoRequests, "information request")} by ${COHORT_REVIEWERS.map((r) => `"${r}"`).join(" and ")} follow a fixed decision table (deny when verification recommends denial; on a referral for investigation, approve the payable amount when the script clears it, after an information request in ${percent(REQUEST_INFO_RATE)} of scripts, and otherwise request information and wait for it, which is always the case for a third-party claimant's referral, since no first-party amount is payable to a third party; approve otherwise).`,
    "Review delays are drawn from the seeded generator: 0-4 days to a first action, 2-20 days between an information request and the follow-up (the approval of a cleared referral, or no action while the claim waits). The clock does not move within a day.",
    `${plural(betterment, "water or fire approval")} above ${money(BETTERMENT_FLOOR_CENTS)} ${betterment === 1 ? "was" : "were"} reduced by 15% with reason code ${REASON_CODES.betterment} (${percent(BETTERMENT_RATE)} of scripts do this); these corrections are what creates the Calibration Log amendment.`,
    `${plural(held.length, "review")} of ${planned.lateReviews} planned ${held.length === 1 ? "was" : "were"} held until after the decision due date (SLA-breach deviations)${idList(held)}.${heldOutcome ? ` ${heldOutcome}` : ""} So that no "more time needed" notice extended those clocks, the daily SLA sweep was skipped on days ${outages} (${plural(sweepsSkipped, "scripted outage day")}).`,
    `${plural(reversed.length, "straight-through payout")} of ${planned.payoutReversals} planned ${reversed.length === 1 ? "was" : "were"} returned the day after payment and re-issued (rework paths)${idList(reversed)}.`,
    `${plural(leftOpen.length, "claim")} of ${planned.leftOpen} planned ${leftOpen.length === 1 ? "was" : "were"} left waiting at the human gate (work in progress)${idList(leftOpen)}.`,
    `${plural(waiting.length, "referral")} the script did not clear ${waiting.length === 1 ? "is" : "are"} waiting for the information requested (status info_requested; the daily SLA sweep sends the §7B status letters as they fall due)${idList(waiting.map((c) => c.id))}.${
      waitingOn ? ` ${waitingOn}.` : ""
    } No claim was denied for unmet duties: the scripted reviewers never deny a referral they do not clear${
      waiting.length > 0
        ? `; the oldest request was ${plural(oldestRequest, "day")} old on the last simulated day${
            proofOfLossWithinWindow ? `, inside the ${PROOF_OF_LOSS_WINDOW_DAYS} days the homeowners and renters forms allow for a requested proof of loss` : ""
          }`
        : ""
    }.`,
  ];
  if (plan.amendment) {
    plantedEffects.push(
      amendment
        ? `On day ${plan.amendment.day} "${plan.amendment.by}" ran proving run ${amendment.provingRunId} on ${plan.amendment.key} at ${money(plan.amendment.toCents)}, filed it as impact-study amendment ${amendment.id} and accepted it, so wave B is graded under charter ${amendment.version}.`
        : `The day-${plan.amendment.day} threshold amendment (${plan.amendment.key} at ${money(plan.amendment.toCents)}) was planned but not applied; both waves are graded under one charter version.`,
    );
  }
  if (plan.waves === 2) plantedEffects.push("Wave B (days 14-25) repeats wave A's inputs, so a before-and-after comparison of the two waves agrees with a proving-run prediction by construction.");

  notes.push(
    `${plural(crossSignals.length, "duplicate or split-claim indicator")} fired across cohort claims (five synthetic policies are shared by every claimant); ${intended} of them ${intended === 1 ? "comes" : "come"} from the dataset's intentional duplicate case.`,
    "Inputs are FNOL builders only (development-split evaluation cases and the demo scenarios); no label or threshold is read, and holdout cases are excluded by test.",
    "Reproducible for a seed: the plan, claim ids, statuses, routing decisions and Calibration Log counts. Not reproducible: event ids, ledger hashes and absolute dates.",
  );
  if (plan.sample !== undefined) notes.push(`Sampled cohort: the first ${plan.buildersPerWave} builders of the canonical list per wave.`);
  if (plan.unresolvedCollisions > 0) notes.push(`${plural(plan.unresolvedCollisions, "builder")} could not be scheduled without sharing a policy and declared loss day with another claim.`);
  if (plan.reservedDayOverlaps > 0) {
    notes.push(`${plural(plan.reservedDayOverlaps, "builder")} ${plan.reservedDayOverlaps === 1 ? "was" : "were"} scheduled where a guessed loss day (an FNOL with no declared date) may coincide with another claim on the same policy.`);
  }
  const unplannedBreaches = claims.filter((c) => !held.includes(c.id) && c.compliance.clocks.some((k) => k.status === "breached")).map((c) => c.id);
  if (unplannedBreaches.length > 0) notes.push(`${plural(unplannedBreaches.length, "other claim")} ended with a breached clock that was not planted${idList(unplannedBreaches)}.`);
  // The first errors are listed and the rest are counted, so a run in which a step failed every time still stores
  // a marker its reader accepts (the `cohort.seeded` event below carries the exact number).
  for (const e of errors.slice(0, MAX_ERRORS_LISTED)) notes.push(`${COHORT_ERROR_PREFIX}${e}`);
  const unlisted = errors.length - Math.min(errors.length, MAX_ERRORS_LISTED);
  if (unlisted > 0) {
    notes.push(`${COHORT_ERROR_PREFIX}${unlisted} more seeding ${unlisted === 1 ? "error is" : "errors are"} not listed (${errors.length} in all); the cohort.seeded ledger event records the count.`);
  }

  const endsAt = new Date(timeOf(plan.lastDay)).toISOString();
  const described: CohortStatus = {
    loaded: true,
    generator: COHORT_GENERATOR,
    seed: plan.seed,
    waves: plan.waves,
    claims: claims.length,
    dayZero: dayZero.toISOString(),
    endsAt,
    charterVersions,
    plantedEffects: plantedEffects.map(fitLine),
    crossClaimSignals: crossSignals.length,
    routing: { ...DEFAULT_ROUTING },
    notes: notes.map(fitLine),
  };
  // Last line of defence: if the status still does not fit the reader's schema, store the part that always does and
  // say so as a seeding error, rather than a marker that reads back as "no cohort" over a store full of cohort claims.
  const status: CohortStatus = markerSchema.safeParse(described).success
    ? described
    : {
        loaded: true,
        generator: COHORT_GENERATOR,
        seed: plan.seed,
        waves: plan.waves,
        claims: claims.length,
        dayZero: described.dayZero,
        endsAt,
        routing: { ...DEFAULT_ROUTING },
        notes: [
          `${COHORT_ERROR_PREFIX}the cohort status could not be stored in full (${errors.length} seeding ${errors.length === 1 ? "error" : "errors"}); planted effects and notes were left out.`,
        ],
      };

  // Counts, ids and versions only: no narrative, no letter text.
  await deps.ledger.append({
    ts: endsAt,
    actor: COHORT_ACTOR,
    action: "cohort.seeded",
    category: "ops",
    mode: "system",
    detail: {
      generator: COHORT_GENERATOR,
      seed: plan.seed,
      waves: plan.waves,
      sample: plan.sample,
      claims: claims.length,
      submitted,
      reviews,
      infoRequests,
      bettermentAdjustments: betterment,
      sweeps,
      sweepsSkipped,
      payoutReversals: reversed.length,
      lateReviews: held.length,
      leftOpen: leftOpen.length,
      awaitingInformation: waiting.length,
      crossClaimSignals: crossSignals.length,
      charterVersions,
      amendmentId: amendment?.id,
      provingRunId: amendment?.provingRunId,
      dayZero: status.dayZero,
      endsAt,
      errors: errors.length,
    },
  });
  const ledger = await sibling.verifyLedger();
  await deps.db.collection<CohortStatus & { id: string }>("meta").upsert({ id: COHORT_MARKER_ID, ...status });

  return {
    status,
    claims: claims.length,
    reviews,
    sweeps,
    payoutReversals: reversed.length,
    ledgerOk: ledger.ok,
    elapsedMs: Math.round(performance.now() - started),
  };
}

/**
 * Resets the store, then plays the seeded synthetic history through the real pipeline (mock integrations only).
 * Throws ValidationError for bad options and ConflictError when an integration is live, the store is in-memory, or
 * another seeding is running on the same store; in each of those cases nothing has been changed.
 */
export async function seedCohort(deps: InsightDeps, opts?: CohortOptions): Promise<CohortResult> {
  const options = resolveCohortOptions(opts);
  assertSeedable(deps);
  g.__meridianCohortSeeding ??= new WeakSet();
  if (g.__meridianCohortSeeding.has(deps.db)) throw new ConflictError("A Proving Cohort is already being seeded into this store.");
  g.__meridianCohortSeeding.add(deps.db);
  try {
    return await playPlan(deps, options);
  } finally {
    g.__meridianCohortSeeding.delete(deps.db);
  }
}
