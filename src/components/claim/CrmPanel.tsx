/**
 * Salesforce Financial Services Cloud records linked to the claim (resolved live from the CRM adapter),
 * with describe-driven mapping warnings. Field API names are best-effort and org-dependent, so key
 * fields are chosen generically rather than hard-coded per object.
 */
import type { CrmLinks } from "@/core/types";
import type { CrmRecord, SObjectFields } from "@/core/integrations";
import { Badge, EmptyState, ModeBadge } from "@/components/ui";
import { formatDate, formatDateTime } from "@/lib/format";
import { ClaimStyles } from "./ClaimStyles";

/** Fields worth surfacing first when present, in priority order (names are illustrative FSC mappings). */
const PREFERRED_FIELDS = ["Name", "Status", "ClaimType", "PolicyType", "PolicyName", "Role", "ParticipantRole", "LossDate", "ApprovedAmount", "TotalAmount", "Amount", "Subject"];
const MAX_KEY_FIELDS = 6;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/;
const MONEY_FIELD = /(Amount|Reserve|Limit|Deductible)$/i;
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/** Salesforce currency fields carry dollars; ISO instants are shown as dates. */
function displayValue(field: string, v: SObjectFields[string]): string {
  if (v === null) return "—";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return MONEY_FIELD.test(field) ? usd.format(v) : v.toLocaleString("en-US");
  if (ISO_INSTANT.test(v)) return formatDate(v);
  return v.length > 80 ? `${v.slice(0, 79)}…` : v;
}

/** Up to six non-empty fields: preferred names first, then the rest alphabetically; ids and external-id fields are skipped. */
export function keyFields(fields: SObjectFields, externalIdField?: string): [string, string][] {
  const usable = Object.entries(fields).filter(
    ([k, v]) => k !== "Id" && k !== externalIdField && !/External_Id__c$/i.test(k) && !k.endsWith("Id") && v !== null && v !== "",
  );
  const rank = (k: string) => {
    const i = PREFERRED_FIELDS.indexOf(k);
    return i === -1 ? PREFERRED_FIELDS.length : i;
  };
  return usable
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .slice(0, MAX_KEY_FIELDS)
    .map(([k, v]) => [k, displayValue(k, v)]);
}

export interface CrmPanelProps {
  links: CrmLinks;
  records: CrmRecord[];
  /** Set when the CRM lookup itself failed (e.g. live org unreachable). */
  error?: string;
  externalIdField?: string;
}

export function CrmPanel({ links, records, error, externalIdField }: CrmPanelProps) {
  const ordered = [...records].sort((a, b) => a.sobject.localeCompare(b.sobject) || a.id.localeCompare(b.id));
  return (
    <div className="stack">
      <ClaimStyles />
      <div className="row-between">
        <span className="small muted">{links.lastSyncAt ? `Last sync ${formatDateTime(links.lastSyncAt)}` : "Not synced yet"}</span>
        {links.mode && <ModeBadge mode={links.mode} />}
      </div>
      {error && (
        <div className="callout callout-danger" role="note">
          <p className="callout-title">Could not load FSC records</p>
          <p className="small">{error}</p>
        </div>
      )}
      {links.warnings.length > 0 && (
        <div className="callout callout-warning" role="note">
          <p className="callout-title">Field-mapping warnings ({links.warnings.length})</p>
          <ul className="plain-list">
            {links.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}
      {ordered.length === 0 ? (
        !error && <EmptyState title="No FSC records linked">The Salesforce FSC agent creates the claim records in the crm_open step.</EmptyState>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">sObject</th>
                <th scope="col">Id</th>
                <th scope="col">Key fields</th>
              </tr>
            </thead>
            <tbody>
              {ordered.map((r) => {
                const fields = keyFields(r.fields, externalIdField);
                return (
                  <tr key={`${r.sobject}-${r.id}`}>
                    <td>
                      <Badge tone="info">{r.sobject}</Badge>
                    </td>
                    <td className="mono nowrap">{r.id}</td>
                    <td>
                      {fields.length === 0 ? (
                        <span className="muted">—</span>
                      ) : (
                        <ul className="crm-fields">
                          {fields.map(([k, v]) => (
                            <li key={k}>
                              <span className="mono muted">{k}</span> {v}
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="small muted">Field API names are illustrative FSC mappings; the live adapter drops fields the connected org does not expose.</p>
    </div>
  );
}
