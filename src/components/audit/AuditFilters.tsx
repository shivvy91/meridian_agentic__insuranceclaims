/**
 * GET filter form for the audit ledger (claim + category). Plain HTML form — works without JavaScript
 * and keeps filters in the URL so filtered views can be bookmarked or shared with an examiner.
 */
import Link from "next/link";
import type { AuditCategory } from "@/core/types";
import { AuditStyles } from "./AuditStyles";

export const AUDIT_CATEGORIES: readonly AuditCategory[] = ["workflow", "decision", "communication", "payment", "crm", "compliance", "grading", "llm", "security", "ops"];

export function isAuditCategory(v: unknown): v is AuditCategory {
  return typeof v === "string" && (AUDIT_CATEGORIES as readonly string[]).includes(v);
}

export interface AuditFiltersProps {
  claimIds: string[];
  claimId?: string;
  category?: AuditCategory;
  action?: string;
}

export function AuditFilters({ claimIds, claimId, category, action = "/audit" }: AuditFiltersProps) {
  const filtered = Boolean(claimId || category);
  return (
    <form method="get" action={action} className="at-filters" role="search" aria-label="Filter audit events">
      <AuditStyles />
      <div className="field">
        <label className="label" htmlFor="audit-claim">
          Claim
        </label>
        <select id="audit-claim" name="claimId" className="select" defaultValue={claimId ?? ""}>
          <option value="">All claims and platform events</option>
          {claimId && !claimIds.includes(claimId) && <option value={claimId}>{claimId}</option>}
          {claimIds.map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label className="label" htmlFor="audit-category">
          Category
        </label>
        <select id="audit-category" name="category" className="select" defaultValue={category ?? ""}>
          <option value="">All categories</option>
          {AUDIT_CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </div>
      <div className="form-actions">
        <button type="submit" className="btn btn-primary">
          Apply filters
        </button>
        {filtered && (
          <Link href={action} className="btn btn-ghost">
            Clear
          </Link>
        )}
      </div>
    </form>
  );
}
