import Link from "next/link";
import type { ClaimStatus } from "@/core/types";
import { statusTone } from "@/components/ui";
import { STATUS_LABELS, STATUS_ORDER } from "@/lib/claims-view";

/** Claims by status as proportional bars, each linking to the filtered claims list. */
export function StatusBreakdown({ byStatus, total }: { byStatus: Record<ClaimStatus, number>; total: number }) {
  const rows = STATUS_ORDER.filter((s) => byStatus[s] > 0);
  return (
    <ul className="status-bars">
      {rows.map((s) => {
        const pct = total === 0 ? 0 : Math.round((byStatus[s] / total) * 100);
        return (
          <li key={s}>
            <Link href={`/claims?status=${s}`} className="row-between small">
              <span>{STATUS_LABELS[s]}</span>
              <span className="tabular muted">
                {byStatus[s]} · {pct}%
              </span>
            </Link>
            <div className="bar-track" aria-hidden="true">
              <div className={`bar-fill tone-${statusTone(s)}`} style={{ width: `${Math.max(pct, 3)}%` }} />
            </div>
          </li>
        );
      })}
    </ul>
  );
}
