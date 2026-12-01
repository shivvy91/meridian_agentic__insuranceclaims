/**
 * MDL-902 timeliness clocks: label, regulatory reference, due date and a live countdown (open),
 * or when the clock was met / breached. `now` is the render instant (server request time).
 * A §7A decision clock extended by a §7B more-time notice shows the extension instead of a countdown while the
 * extension holds; once a status letter is missed the extension has lapsed (extensionLapse) and the clock reads as
 * due, or overdue, from its own date again, as the compliance evaluation reports it.
 */
import { extensionLapse, isExtended } from "@/core/regulatory";
import type { SlaClock } from "@/core/types";
import { Badge } from "@/components/ui";
import { formatCountdown, formatDate, formatDateTime } from "@/lib/format";
import { ClaimStyles } from "./ClaimStyles";
import { clockTone, missedCyclesLabel } from "./claim-view";

const DAY_MS = 86_400_000;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function clockState(clock: SlaClock, now: Date, clocks: readonly SlaClock[]): string {
  if (clock.status === "not_applicable") return "No longer applicable";
  const lapse = extensionLapse(clocks, clock, now);
  const missed = `status letter ${missedCyclesLabel(lapse)} missed`;
  if (clock.satisfiedAt) {
    const lateMs = new Date(clock.satisfiedAt).getTime() - new Date(clock.dueAt).getTime();
    if (clock.status === "met") {
      if (isExtended(clock) && lateMs > 0) {
        if (lapse.length === 0) return `Met · extended by §7B notice on ${formatDate(clock.extendedAt)}`;
        const late = Math.floor(lateMs / DAY_MS);
        return `Decided ${late >= 1 ? `${plural(late, "day")} ` : ""}after the due date · extension lapsed (${missed})`;
      }
      const early = Math.floor(-lateMs / DAY_MS);
      return early >= 1 ? `Met · ${plural(early, "day")} early` : "Met on time";
    }
    const late = Math.floor(lateMs / DAY_MS);
    return late >= 1 ? `Breached · satisfied ${plural(late, "day")} late` : "Breached · satisfied late (< 1 day)";
  }
  if (clock.status === "breached") return `Breached · ${formatCountdown(clock.dueAt, now).toLowerCase()}`;
  if (isExtended(clock)) {
    if (lapse.length > 0) return `Extension lapsed (${missed}) · ${formatCountdown(clock.dueAt, now)}`;
    return `Extended by §7B notice on ${formatDate(clock.extendedAt)} · 45-day status letters govern`;
  }
  return formatCountdown(clock.dueAt, now);
}

export function ClockList({ clocks, now }: { clocks: SlaClock[]; now: Date }) {
  if (clocks.length === 0) return <p className="small muted">No clocks are running for this claim.</p>;
  const ordered = [...clocks].sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.dueAt.localeCompare(b.dueAt));
  return (
    <>
      <ClaimStyles />
      <ul className="cl-list">
        {ordered.map((clock, i) => {
          const tone = clockTone(clock, now, clocks);
          return (
            <li key={`${clock.key}-${clock.cycle ?? 0}-${i}`} className={`cl-item cl-${tone}`}>
              <span className="cl-label">
                {clock.label}
                {clock.cycle !== undefined && clock.cycle > 1 && <span className="muted"> · cycle {clock.cycle}</span>}
              </span>
              <span className="cl-state">{clockState(clock, now, clocks)}</span>
              <span className="cl-meta">
                <Badge tone="accent">{clock.regulatoryRef}</Badge>
                <span>Started {formatDate(clock.startedAt)}</span>
                <span>Due {formatDateTime(clock.dueAt)}</span>
                {clock.satisfiedAt && <span>Satisfied {formatDateTime(clock.satisfiedAt)}</span>}
              </span>
            </li>
          );
        })}
      </ul>
    </>
  );
}
