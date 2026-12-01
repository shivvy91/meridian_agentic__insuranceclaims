/**
 * Which "now" a relative date on an operational page is measured from (ADR 0016, "Time").
 *
 * A store can hold two clocks. Claims filed through the app run on the wall clock. The Proving Cohort runs on a
 * simulated clock that starts on the policy-book day and ends weeks later (`insightsAsOf`), so on a freshly
 * hydrated showcase its claims would otherwise read "received in 34 days" and "due in 50 days". Synthetic claims and
 * their events are therefore measured from the store's present (the later of the wall clock and the cohort's end);
 * everything else from the wall clock, so a real claim's regulatory countdown is never shifted.
 */
import type { AuditEvent, ClaimRecord, CohortStatus } from "@/core/types";
import { insightsAsOf, isSyntheticClaim } from "@/insights/format";

export interface DisplayClock {
  /** The wall clock at render time. */
  wall: Date;
  /** The store's present for synthetic history: max(wall, cohort end). Equal to `wall` when no cohort is loaded. */
  simulated: Date;
  /** Ids of the claims that belong to the cohort. */
  syntheticClaimIds: ReadonlySet<string>;
}

export function displayClock(wall: Date, cohort: CohortStatus, claims: readonly Pick<ClaimRecord, "id" | "submission">[]): DisplayClock {
  return { wall, simulated: insightsAsOf(wall, cohort), syntheticClaimIds: new Set(claims.filter(isSyntheticClaim).map((c) => c.id)) };
}

/** "Now" for a claim's countdowns and ages. */
export function nowForClaim(clock: DisplayClock, claim: Pick<ClaimRecord, "id" | "submission">): Date {
  return isSyntheticClaim(claim) || clock.syntheticClaimIds.has(claim.id) ? clock.simulated : clock.wall;
}

/** "Now" for a ledger event: synthetic when it belongs to a synthetic claim or is dated after the wall clock. */
export function nowForEvent(clock: DisplayClock, event: Pick<AuditEvent, "ts" | "claimId">): Date {
  if (event.claimId && clock.syntheticClaimIds.has(event.claimId)) return clock.simulated;
  return Date.parse(event.ts) > clock.wall.getTime() ? clock.simulated : clock.wall;
}
