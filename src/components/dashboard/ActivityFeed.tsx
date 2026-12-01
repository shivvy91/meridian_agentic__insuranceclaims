import Link from "next/link";
import type { AgentDescriptor } from "@/core/agent";
import type { AuditEvent } from "@/core/types";
import { ModeBadge } from "@/components/ui";
import { formatDate, formatDateTime, formatRelative, titleCase } from "@/lib/format";

function actorLabel(event: AuditEvent, agents: AgentDescriptor[]): string {
  if (event.actor.type === "agent") return agents.find((a) => a.id === event.actor.id)?.name ?? event.actor.id;
  if (event.actor.type === "human") return event.actor.name ?? event.actor.id;
  return event.actor.name ?? titleForSystem(event.actor.id);
}

function titleForSystem(id: string): string {
  const known: Record<string, string> = { orchestrator: "Orchestrator", cron: "SLA cron", "straight-through-policy": "Straight-through policy", "stripe-webhook": "Stripe webhook" };
  return known[id] ?? titleCase(id);
}

/**
 * Latest audit events, newest first. `nowFor` picks the clock each event's age is measured from (src/lib/display-clock.ts);
 * events for which `absolute` returns true (synthetic history on a simulated clock) show their date instead of an age.
 */
export function ActivityFeed({
  events,
  agents,
  nowFor,
  absolute,
}: {
  events: AuditEvent[];
  agents: AgentDescriptor[];
  nowFor: (event: AuditEvent) => Date;
  absolute?: (event: AuditEvent) => boolean;
}) {
  return (
    <ul className="feed">
      {events.map((e) => (
        <li key={e.id} className="feed-item">
          <span className={`feed-dot feed-dot-${e.category}`} aria-hidden="true" />
          <div className="feed-body">
            <div className="row row-tight">
              <code className="mono">{e.action}</code>
              {e.mode && <ModeBadge mode={e.mode} />}
            </div>
            <span className="small muted">
              {actorLabel(e, agents)}
              {e.claimId && (
                <>
                  {" · "}
                  <Link href={`/claims/${encodeURIComponent(e.claimId)}`} className="mono">
                    {e.claimId}
                  </Link>
                </>
              )}
              {e.regulatoryRefs && e.regulatoryRefs.length > 0 && <> · {e.regulatoryRefs.join(", ")}</>}
            </span>
          </div>
          <time className="feed-time" dateTime={e.ts} title={formatDateTime(e.ts)}>
            {absolute?.(e) ? formatDate(e.ts) : formatRelative(e.ts, nowFor(e))}
          </time>
        </li>
      ))}
    </ul>
  );
}
