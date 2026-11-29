/**
 * Claimant correspondence on file. Each letter expands to its rendered HTML inside a fully sandboxed
 * iframe (sandbox="" — no scripts, no same-origin, no forms), so letter markup can never touch the app.
 */
import type { CommunicationKind, CommunicationRecord } from "@/core/types";
import { Badge, type BadgeTone, DefinitionList, EmptyState, ModeBadge } from "@/components/ui";
import { formatDateTime } from "@/lib/format";
import { ClaimStyles } from "./ClaimStyles";

const KIND_META: Record<CommunicationKind, { label: string; tone: BadgeTone }> = {
  acknowledgment: { label: "Acknowledgment", tone: "info" },
  info_request: { label: "Information request", tone: "warning" },
  status_update: { label: "Status update", tone: "neutral" },
  decision_acceptance: { label: "Acceptance", tone: "success" },
  decision_denial: { label: "Denial", tone: "danger" },
  payment_confirmation: { label: "Payment confirmation", tone: "success" },
};

export function CommunicationsPanel({ communications }: { communications: CommunicationRecord[] }) {
  if (communications.length === 0) {
    return <EmptyState title="No correspondence yet">The acknowledgment (MDL-902 §6A/§6D) is sent right after the claim is opened.</EmptyState>;
  }
  const ordered = [...communications].sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  return (
    <>
      <ClaimStyles />
      <ul className="lt-list">
        {ordered.map((c) => {
          const meta = KIND_META[c.kind];
          const notation = c.provider === "claim-file-notation";
          return (
            <li key={c.id}>
              <details className="lt-item">
                <summary>
                  <Badge tone={meta.tone}>{meta.label}</Badge>
                  <span className="lt-subject">{c.subject}</span>
                  <span className="small muted nowrap">{formatDateTime(c.sentAt)}</span>
                </summary>
                <div className="lt-body">
                  {notation && (
                    <div className="callout callout-info" role="note">
                      Not delivered — no email address on file. This dated claim-file notation records that written delivery is pending; it does not satisfy the MDL-902 §6A acknowledgment. Contact the claimant by phone or mail and record the acknowledgment.
                    </div>
                  )}
                  <DefinitionList
                    items={[
                      { label: "To", value: c.to },
                      { label: "From", value: c.from },
                      {
                        label: "Provider",
                        value: (
                          <span className="row row-tight">
                            <span>{c.provider}</span>
                            <ModeBadge mode={c.mode} />
                          </span>
                        ),
                      },
                      { label: "Message id", value: <span className="mono">{c.providerMessageId || "—"}</span> },
                      { label: "Composed by", value: <ModeBadge mode={c.generatedBy} /> },
                      {
                        label: "Regulatory refs",
                        value:
                          c.regulatoryRefs.length > 0 ? (
                            <span className="row row-tight">
                              {c.regulatoryRefs.map((r) => (
                                <Badge key={r} tone="accent">
                                  {r}
                                </Badge>
                              ))}
                            </span>
                          ) : (
                            "—"
                          ),
                      },
                    ]}
                  />
                  <div className="letter-frame">
                    <iframe sandbox="" srcDoc={c.bodyHtml} title={`Letter preview: ${c.subject}`} loading="lazy" referrerPolicy="no-referrer" />
                  </div>
                </div>
              </details>
            </li>
          );
        })}
      </ul>
    </>
  );
}
