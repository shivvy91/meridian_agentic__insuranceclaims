/**
 * Hash-chained audit events as a table: sequence, time, actor, action (with expandable PII-minimized
 * detail), category, mode, regulatory refs, and the chain link — each row's hash prefix plus a link to
 * the row whose hash it commits to (prevHash), so the chain can be walked by eye.
 */
import Link from "next/link";
import type { AuditCategory, AuditEvent } from "@/core/types";
import { GENESIS_HASH } from "@/core/ledger";
import { Badge, type BadgeTone, EmptyState, JsonDetails, ModeBadge } from "@/components/ui";
import { formatDate, shortHash, titleCase } from "@/lib/format";
import { AuditStyles } from "./AuditStyles";

const CATEGORY_TONE: Record<AuditCategory, BadgeTone> = {
  workflow: "neutral",
  decision: "accent",
  communication: "info",
  payment: "success",
  crm: "info",
  compliance: "warning",
  grading: "accent",
  llm: "neutral",
  security: "danger",
  ops: "neutral",
};

/** "07:06:12" from an ISO instant (UTC), for audit precision beyond the minute. */
function timeOfDay(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(11, 19);
}

export interface EventTableProps {
  /** Events in display order (callers choose newest- or oldest-first). */
  events: AuditEvent[];
  /** Show the claim column (off on a single claim's file). */
  showClaim?: boolean;
  /** Row to flag, e.g. where chain verification failed. */
  highlightSeq?: number;
  /** Anchor prefix for row ids; keep unique per page. */
  anchorPrefix?: string;
  caption?: string;
  emptyMessage?: string;
}

export function EventTable({ events, showClaim = false, highlightSeq, anchorPrefix = "evt", caption, emptyMessage = "No audit events match." }: EventTableProps) {
  if (events.length === 0) return <EmptyState title={emptyMessage} />;
  const seqByHash = new Map(events.map((e) => [e.hash, e.seq]));
  const rowId = (seq: number) => `${anchorPrefix}-${seq}`;

  return (
    <>
      <AuditStyles />
      <div className="table-wrap tall">
        <table className="table at-table">
          {caption && <caption>{caption}</caption>}
          <thead>
            <tr>
              <th scope="col">Seq · hash ← prev</th>
              <th scope="col">Time (UTC)</th>
              {showClaim && <th scope="col">Claim</th>}
              <th scope="col">Actor</th>
              <th scope="col">Action</th>
              <th scope="col">Category · mode</th>
              <th scope="col">Refs</th>
            </tr>
          </thead>
          <tbody>
            {events.map((e) => {
              const prevSeq = seqByHash.get(e.prevHash);
              const flagged = e.seq === highlightSeq;
              return (
                <tr key={e.id} id={rowId(e.seq)} className={flagged ? "at-flagged" : undefined}>
                  <td className="nowrap">
                    <span className="at-seq">{e.seq}</span>
                    <span className="at-hash">
                      <span className="mono" title={e.hash}>
                        {shortHash(e.hash)}
                      </span>
                      <span aria-hidden="true" className="muted">
                        ←
                      </span>
                      {e.prevHash === GENESIS_HASH ? (
                        <span className="muted small" title="Genesis: first event in the chain">
                          genesis
                        </span>
                      ) : prevSeq !== undefined ? (
                        <a href={`#${rowId(prevSeq)}`} className="mono" title={`prevHash ${e.prevHash} — event #${prevSeq}`}>
                          #{prevSeq}
                        </a>
                      ) : (
                        <span className="mono muted" title={`prevHash ${e.prevHash}`}>
                          {shortHash(e.prevHash, 6)}
                        </span>
                      )}
                    </span>
                    {flagged && <span className="at-broken">chain breaks here</span>}
                  </td>
                  <td className="nowrap small">
                    <time dateTime={e.ts}>
                      {formatDate(e.ts)}
                      <span className="at-time">{timeOfDay(e.ts)}</span>
                    </time>
                  </td>
                  {showClaim && (
                    <td className="nowrap">
                      {e.claimId ? (
                        <Link href={`/claims/${encodeURIComponent(e.claimId)}`} className="mono">
                          {e.claimId}
                        </Link>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                  )}
                  <td>
                    <span className="at-actor">
                      <span className="mono">{e.actor.id}</span>
                      <span className="at-actor-type">{e.actor.type}</span>
                    </span>
                  </td>
                  <td>
                    <div className="at-action">
                      <span className="mono">{e.action}</span>
                      {e.step && <span className="at-step">step {titleCase(e.step)}</span>}
                      {Object.keys(e.detail).length > 0 && <JsonDetails summary="Detail" data={e.detail} />}
                    </div>
                  </td>
                  <td>
                    <div className="at-badges">
                      <Badge tone={CATEGORY_TONE[e.category] ?? "neutral"}>{e.category}</Badge>
                      {e.mode && <ModeBadge mode={e.mode} />}
                    </div>
                  </td>
                  <td>
                    {e.regulatoryRefs && e.regulatoryRefs.length > 0 ? (
                      <span className="at-refs">
                        {e.regulatoryRefs.map((r) => (
                          <Badge key={r} tone="accent">
                            {r.replace(/^NAIC MDL-902 /, "")}
                          </Badge>
                        ))}
                      </span>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
