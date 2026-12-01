/**
 * Regulatory profiles for claim-handling timeliness, based on the NAIC Unfair Property/Casualty Claims
 * Settlement Practices Model Regulation (MDL-902). Sections used by Meridian:
 *
 *   §3  Definitions — "Days" means calendar days (model text).
 *   §4  File and Record Documentation — claim files must allow pertinent events and dates to be reconstructed.
 *   §6A Acknowledge notification of claim within 15 days, unless payment is made within that period.
 *       Non-written acknowledgments must be noted in the claim file and dated.
 *   §6C Reply within 15 days to other pertinent communications that reasonably suggest a response is expected.
 *   §6D Promptly provide necessary claim forms, instructions and reasonable assistance; doing so within
 *       15 days of notification constitutes compliance with §6A.
 *   §7A Within 21 days after receipt of properly executed proofs of loss, advise the first-party claimant
 *       of acceptance or denial. A denial must be in writing and reference the specific policy provision,
 *       condition or exclusion relied on; the claim file must contain a copy.
 *   §7B If more time is needed, notify within 21 days of proofs of loss with reasons; while the investigation
 *       remains incomplete, send a letter with reasons 45 days from initial notification and every 45 days thereafter.
 *
 * IMPORTANT: MDL-902 is a model. Each state adopts its own version (different day-counting, deadlines,
 * and notice requirements). The non-model profiles below are ILLUSTRATIVE extension points and are marked
 * `verification: "needs_legal_review"` — confirm against the adopting state's current regulation before use.
 * Business-day counting here skips Saturdays and Sundays only (state holidays are not modeled in the POC).
 *
 * Deadlines: a clock due N days after an event is due through the END of the Nth day (23:59:59.999), so a
 * notice received at 3 p.m. does not expire at 3 p.m. fifteen days later. Days are UTC days — the risk
 * state's local time zone is not modeled in the POC.
 */
import type { ComplianceState, ISODate, SlaClock, SlaClockKey } from "./types";

export type DayCounting = "calendar" | "business";

export interface RegulatoryProfile {
  id: string;
  label: string;
  /** "*" = default for any state without a specific profile. */
  states: string[] | "*";
  /** Day counting for the acknowledgment (§6A/§6D) and pertinent-reply (§6C) windows. */
  dayCounting: DayCounting;
  /** Day counting for the §7A decision window; defaults to `dayCounting`. */
  decisionCounting?: DayCounting;
  /** Day counting for the §7B status-letter interval; defaults to `dayCounting`. */
  statusCounting?: DayCounting;
  ackDays: number; // §6A / §6D
  pertinentReplyDays: number; // §6C
  decisionDays: number; // §7A / §7B
  statusIntervalDays: number; // §7B
  verification: "model_text" | "needs_legal_review";
  source: string;
  notes: string;
}

export const MDL_902 = {
  ack: "NAIC MDL-902 §6A",
  forms: "NAIC MDL-902 §6D",
  pertinentReply: "NAIC MDL-902 §6C",
  decision: "NAIC MDL-902 §7A",
  moreTime: "NAIC MDL-902 §7B",
  fileDocumentation: "NAIC MDL-902 §4",
  days: "NAIC MDL-902 §3 (Days = calendar days)",
} as const;

export const NAIC_MODEL_PROFILE: RegulatoryProfile = {
  id: "NAIC-MDL-902",
  label: "NAIC Model Regulation 902 (model text)",
  states: "*",
  dayCounting: "calendar",
  ackDays: 15,
  pertinentReplyDays: 15,
  decisionDays: 21,
  statusIntervalDays: 45,
  verification: "model_text",
  source: "https://content.naic.org/sites/default/files/model-law-902.pdf",
  notes: "Default profile. Calendar days per the model's definition of 'Days'.",
};

export const REGULATORY_PROFILES: RegulatoryProfile[] = [
  NAIC_MODEL_PROFILE,
  {
    id: "DE-18-902",
    label: "Delaware 18 Del. Admin. Code 902 (illustrative)",
    states: ["DE"],
    dayCounting: "business",
    decisionCounting: "calendar",
    statusCounting: "calendar",
    ackDays: 15,
    pertinentReplyDays: 15,
    decisionDays: 21,
    statusIntervalDays: 45,
    verification: "needs_legal_review",
    source: "https://www.law.cornell.edu/regulations/delaware/18-Del-Admin-Code-SS-902-3.0",
    notes: "Delaware's adoption counts acknowledgment/response time in working days. The decision and status-letter deadlines are copied from the model (calendar days) pending legal review.",
  },
  {
    id: "KY-806-KAR-12-095",
    label: "Kentucky 806 KAR 12:095 (illustrative)",
    states: ["KY"],
    dayCounting: "business",
    decisionCounting: "business",
    statusCounting: "business",
    ackDays: 15,
    pertinentReplyDays: 15,
    decisionDays: 21,
    statusIntervalDays: 45,
    verification: "needs_legal_review",
    source: "https://www.law.cornell.edu/regulations/kentucky/806-KAR-12-095",
    notes: "Kentucky's regulation defines days as working days (Mon–Fri excluding holidays; holidays not modeled), so every clock counts working days. Deadline lengths copied from the model pending legal review.",
  },
];

export function profileForState(state: string | undefined): RegulatoryProfile {
  const s = (state ?? "").toUpperCase();
  return REGULATORY_PROFILES.find((p) => p.states !== "*" && p.states.includes(s)) ?? NAIC_MODEL_PROFILE;
}

/** Adds regulatory days to an instant (time of day kept). Calendar: +N days. Business: skip Sat/Sun (UTC). */
export function addRegulatoryDays(start: ISODate | Date, days: number, counting: DayCounting): Date {
  const d = new Date(typeof start === "string" ? start : start.getTime());
  if (counting === "calendar") {
    d.setUTCDate(d.getUTCDate() + days);
    return d;
  }
  let added = 0;
  while (added < days) {
    d.setUTCDate(d.getUTCDate() + 1);
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) added++;
  }
  return d;
}

/** The last instant of the UTC day containing `at` (23:59:59.999Z). */
export function endOfUtcDay(at: ISODate | Date): Date {
  const d = new Date(typeof at === "string" ? at : at.getTime());
  d.setUTCHours(23, 59, 59, 999);
  return d;
}

/**
 * The deadline N regulatory days after `start`: the END of that day (UTC), never the same clock time.
 * The risk state's local time zone is not modeled — days roll over at 00:00 UTC.
 */
export function regulatoryDueAt(start: ISODate | Date, days: number, counting: DayCounting): Date {
  return endOfUtcDay(addRegulatoryDays(start, days, counting));
}

/** Day counting a profile applies to one clock (acknowledgment/reply use `dayCounting`). */
export function clockCounting(profile: RegulatoryProfile, key: SlaClockKey): DayCounting {
  if (key === "decision_21d") return profile.decisionCounting ?? profile.dayCounting;
  if (key === "status_45d") return profile.statusCounting ?? profile.dayCounting;
  return profile.dayCounting;
}

/** "15 business days" / "21 days". */
export function formatRegulatoryDays(days: number, counting: DayCounting): string {
  return `${days} ${counting === "business" ? "business " : ""}day${days === 1 ? "" : "s"}`;
}

/** One-line summary of a profile's day counting, e.g. "Business days (ack, reply); calendar days (decision, status)". */
export function describeDayCounting(profile: RegulatoryProfile): string {
  const groups = new Map<DayCounting, string[]>();
  const parts: [string, DayCounting][] = [
    ["ack", profile.dayCounting],
    ["reply", profile.dayCounting],
    ["decision", clockCounting(profile, "decision_21d")],
    ["status", clockCounting(profile, "status_45d")],
  ];
  for (const [name, counting] of parts) groups.set(counting, [...(groups.get(counting) ?? []), name]);
  if (groups.size === 1) return profile.dayCounting === "business" ? "Business days" : "Calendar days";
  const label = (c: DayCounting) => (c === "business" ? "business days" : "calendar days");
  const text = [...groups].map(([c, names]) => `${label(c)} (${names.join(", ")})`).join("; ");
  return text[0].toUpperCase() + text.slice(1);
}

/** Whole regulatory days remaining until `dueAt` (negative = overdue), counted in calendar days for display. */
export function daysRemaining(dueAt: ISODate, asOf: Date): number {
  return Math.ceil((new Date(dueAt).getTime() - asOf.getTime()) / 86_400_000);
}

const CLOCK_LABELS: Record<SlaClockKey, { label: string; ref: string }> = {
  ack_15d: { label: "Acknowledge notification of claim", ref: MDL_902.ack },
  decision_21d: { label: "Accept/deny after proofs of loss (or notify more time needed)", ref: MDL_902.decision },
  status_45d: { label: "Status letter while investigation incomplete", ref: MDL_902.moreTime },
};

/**
 * A new open clock. Due at the end of the Nth regulatory day after `startedAt` (see regulatoryDueAt), counted
 * with the profile's day counting for that clock; status_45d cycle n is due 45 × n days after notification.
 */
export function makeClock(key: SlaClockKey, startedAt: ISODate, profile: RegulatoryProfile, cycle?: number): SlaClock {
  const days = key === "ack_15d" ? profile.ackDays : key === "decision_21d" ? profile.decisionDays : profile.statusIntervalDays * (cycle ?? 1);
  const counting = clockCounting(profile, key);
  return {
    key,
    label: `${CLOCK_LABELS[key].label} (${formatRegulatoryDays(days, counting)})`,
    regulatoryRef: CLOCK_LABELS[key].ref,
    startedAt,
    dueAt: regulatoryDueAt(startedAt, days, counting).toISOString(),
    status: "open",
    cycle,
  };
}

/**
 * Clocks opened at notification of claim:
 *  - ack_15d    from notification (§6A)
 *  - status_45d first cycle due 45 days after notification (§7B), re-armed every 45 days while open
 * decision_21d is opened later, when proofs of loss are complete (§7A).
 */
export function initialClocks(notificationAt: ISODate, profile: RegulatoryProfile): SlaClock[] {
  return [makeClock("ack_15d", notificationAt, profile), makeClock("status_45d", notificationAt, profile, 1)];
}

/** True when a §7B more-time notice was sent in time for this decision clock (it then cannot breach at 21 days). */
export function isExtended(clock: SlaClock): boolean {
  return clock.key === "decision_21d" && clock.extendedAt !== undefined;
}

/**
 * §7B status cycles due before `by` that were not sent on time (never sent, or sent after their due date), lowest
 * cycle first. A missed cycle voids a more-time extension of the §7A decision clock: its 21-day date binds again.
 */
export function missedStatusCycles(clocks: readonly SlaClock[], by: Date): SlaClock[] {
  const t = (iso: ISODate) => new Date(iso).getTime();
  return clocks
    .filter((c) => c.key === "status_45d" && t(c.dueAt) < by.getTime() && (!c.satisfiedAt || t(c.satisfiedAt) > t(c.dueAt)))
    .sort((a, b) => (a.cycle ?? 1) - (b.cycle ?? 1));
}

/**
 * The missed status cycles that voided a decision clock's §7B extension, judged when the decision was made (the
 * clock's satisfiedAt) or, while it is pending, as of `asOf`. Empty when the clock is not extended or the extension
 * holds. Pure: the stored status does not show a lapse (satisfyClock marks an extended clock met), so the compliance
 * evaluation (DECISION_OVERDUE / DECISION_LATE) and every display of the clock judge it with this.
 */
export function extensionLapse(clocks: readonly SlaClock[], clock: SlaClock, asOf: Date): SlaClock[] {
  if (!isExtended(clock)) return [];
  return missedStatusCycles(clocks, clock.satisfiedAt ? new Date(clock.satisfiedAt) : asOf);
}

/** True when `clock` is a decision clock extended by a timely §7B notice and no status letter has been missed since. */
export function extensionHolds(clocks: readonly SlaClock[], clock: SlaClock, asOf: Date): boolean {
  return isExtended(clock) && extensionLapse(clocks, clock, asOf).length === 0;
}

/**
 * Clocks still running as of `asOf` (open, or breached and never satisfied), earliest due first: the deadlines a
 * queue, a countdown or an SLA check works from. A decision clock whose §7B extension holds is left out (the
 * status-letter cadence governs it); one whose extension lapsed counts again from its 21-day date.
 */
export function runningClocks(clocks: readonly SlaClock[], asOf: Date): SlaClock[] {
  return clocks
    .filter((c) => !c.satisfiedAt && (c.status === "breached" || (c.status === "open" && !extensionHolds(clocks, c, asOf))))
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt));
}

/**
 * Marks open clocks as breached when past due as of `asOf`. Returns keys that newly breached.
 * An extended decision clock (§7B notice sent within the 21 days) is not breached by its due date; the 45-day
 * status-letter cadence governs it instead. Whether that extension later lapsed is judged by extensionLapse, not
 * recorded here.
 */
export function refreshClockStatuses(clocks: SlaClock[], asOf: Date): SlaClockKey[] {
  const newly: SlaClockKey[] = [];
  for (const c of clocks) {
    if (c.status === "open" && !isExtended(c) && new Date(c.dueAt).getTime() < asOf.getTime()) {
      c.status = "breached";
      newly.push(c.key);
    }
  }
  return newly;
}

/**
 * Satisfies a clock at `at`: met if on/before due, breached (late) otherwise. An extended decision clock is
 * met — whether the extension held (status letters on schedule) is judged by extensionLapse.
 */
export function satisfyClock(clocks: SlaClock[], key: SlaClockKey, at: ISODate): SlaClock | undefined {
  const c = clocks.find((x) => x.key === key && (x.status === "open" || x.status === "breached") && !x.satisfiedAt);
  if (!c) return undefined;
  c.satisfiedAt = at;
  c.status = isExtended(c) || new Date(at).getTime() <= new Date(c.dueAt).getTime() ? "met" : "breached";
  return c;
}

/**
 * §7B: records that the claimant was told in writing, with reasons, that more time is needed. Applies only to
 * an open, unsatisfied decision clock that is not yet due; the first timely notice wins. Returns the clock
 * when this call extended it.
 */
export function extendDecisionClock(clocks: SlaClock[], at: ISODate): SlaClock | undefined {
  const c = clocks.find((x) => x.key === "decision_21d" && x.status === "open" && !x.satisfiedAt);
  if (!c || c.extendedAt !== undefined || new Date(at).getTime() > new Date(c.dueAt).getTime()) return undefined;
  c.extendedAt = at;
  return c;
}

/** The current §7B cycle: the lowest-cycle status_45d clock not yet satisfied (open, or breached unsent). */
export function currentStatusCycle(clocks: readonly SlaClock[]): SlaClock | undefined {
  return clocks
    .filter((c) => c.key === "status_45d" && !c.satisfiedAt && (c.status === "open" || c.status === "breached"))
    .sort((a, b) => (a.cycle ?? 1) - (b.cycle ?? 1))[0];
}

/**
 * How a delivered §7B status letter sent at `at` moves the clocks (pure — nothing is mutated):
 *  - extendsDecision: the open decision clock is not yet due and not yet extended → this letter is the §7B
 *    "more time needed" notice and extends it.
 *  - satisfiesStatusCycle: the letter counts as the current 45-day letter — unless it is the early more-time
 *    notice for the 21-day decision deadline and that cycle falls due after the deadline. §7B wants a letter
 *    45 days from notification and every 45 days thereafter on top of the more-time notice, so the 45-day
 *    letter is still owed on its own date.
 */
export function statusLetterEffect(clocks: readonly SlaClock[], at: ISODate): { extendsDecision: boolean; satisfiesStatusCycle: boolean; cycle?: SlaClock } {
  const t = new Date(at).getTime();
  const decision = clocks.find((c) => c.key === "decision_21d" && c.status === "open" && !c.satisfiedAt);
  const extendsDecision = decision !== undefined && decision.extendedAt === undefined && t <= new Date(decision.dueAt).getTime();
  const cycle = currentStatusCycle(clocks);
  if (!cycle) return { extendsDecision, satisfiesStatusCycle: false };
  const satisfiesStatusCycle = !extendsDecision || !decision || new Date(cycle.dueAt).getTime() <= new Date(decision.dueAt).getTime();
  return { extendsDecision, satisfiesStatusCycle, cycle };
}

/* ───────────────────────── Compliance state helpers (shared by all agents) ───────────────────────── */


/** Opens the claim's compliance state at notification of claim. Jurisdiction may be "UNKNOWN" until intake resolves the policy. */
export function initComplianceState(args: { notificationAt: ISODate; jurisdiction?: string }): ComplianceState {
  const jurisdiction = (args.jurisdiction ?? "UNKNOWN").toUpperCase();
  const profile = profileForState(jurisdiction);
  return {
    jurisdiction,
    regime: "NAIC_MDL_902",
    profileId: profile.id,
    clocks: initialClocks(args.notificationAt, profile),
    findings: [],
  };
}

/**
 * Re-points the compliance state at the jurisdiction resolved by intake/verification. Open clocks are
 * recomputed under the new profile from their original start; satisfied clocks are left untouched.
 */
export function rebaseJurisdiction(state: ComplianceState, jurisdiction: string): ComplianceState {
  const j = jurisdiction.toUpperCase();
  if (state.jurisdiction === j) return state;
  const profile = profileForState(j);
  state.jurisdiction = j;
  state.profileId = profile.id;
  state.clocks = state.clocks.map((c) => {
    if (c.status !== "open" || c.satisfiedAt) return c;
    const next = makeClock(c.key, c.startedAt, profile, c.cycle);
    return c.extendedAt ? { ...next, extendedAt: c.extendedAt } : next;
  });
  return state;
}

/** Records receipt of properly executed proofs of loss and opens the §7A 21-day decision clock (idempotent). */
export function markProofOfLoss(state: ComplianceState, at: ISODate): SlaClock {
  const existing = state.clocks.find((c) => c.key === "decision_21d");
  if (existing) return existing;
  state.proofOfLossReceivedAt = at;
  const clock = makeClock("decision_21d", at, profileForState(state.jurisdiction));
  state.clocks.push(clock);
  return clock;
}

/**
 * §7B recurring status letter: satisfies the current status_45d cycle and arms the next one
 * (due at notification + 45 × (cycle+1) days). Returns the newly armed clock.
 */
export function rearmStatusClock(state: ComplianceState, at: ISODate): SlaClock | undefined {
  const current = state.clocks.filter((c) => c.key === "status_45d").sort((a, b) => (b.cycle ?? 0) - (a.cycle ?? 0))[0];
  if (!current) return undefined;
  if (!current.satisfiedAt) {
    current.satisfiedAt = at;
    current.status = new Date(at).getTime() <= new Date(current.dueAt).getTime() ? "met" : "breached";
  }
  const next = makeClock("status_45d", current.startedAt, profileForState(state.jurisdiction), (current.cycle ?? 1) + 1);
  state.clocks.push(next);
  return next;
}

/**
 * Closes clocks that no longer apply (e.g. status_45d once a decision is communicated). With `at`, an open
 * clock already past due is recorded as breached — a missed deadline is never erased by closing the clock;
 * the rest become not_applicable. Returns the clocks it changed.
 */
export function closeClock(state: ComplianceState, key: SlaClockKey, at?: ISODate | Date): SlaClock[] {
  const asOf = at === undefined ? undefined : new Date(typeof at === "string" ? at : at.getTime()).getTime();
  const changed: SlaClock[] = [];
  for (const c of state.clocks) {
    if (c.key !== key || c.status !== "open") continue;
    c.status = asOf !== undefined && !isExtended(c) && new Date(c.dueAt).getTime() < asOf ? "breached" : "not_applicable";
    changed.push(c);
  }
  return changed;
}
