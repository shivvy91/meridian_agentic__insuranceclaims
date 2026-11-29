/**
 * Disbursement on the payment rail (Stripe Global Payouts v2 Outbound Payment), with the idempotency
 * key that makes retries safe, or the reason no payment exists.
 */
import type { ClaimRecord, PayoutStatus } from "@/core/types";
import { Badge, type BadgeTone, DefinitionList, EmptyState, ModeBadge, Money } from "@/components/ui";
import { formatDateTime, titleCase } from "@/lib/format";

const PAYOUT_TONE: Record<PayoutStatus, BadgeTone> = { processing: "info", posted: "success", failed: "danger", returned: "danger", canceled: "warning" };

function noPaymentReason(claim: ClaimRecord): string {
  const d = claim.decision;
  if (!d) return "No decision yet — payment runs only after an approval is communicated (segregation of duties).";
  if (d.outcome === "denied") return "Claim denied — no payment is made.";
  if (d.payoutCents <= 0) return "Approved at $0 — nothing to disburse.";
  return "Approved — the payment agent has not run yet. Advance the run to disburse.";
}

export function PaymentPanel({ claim, claimantName }: { claim: ClaimRecord; claimantName: string }) {
  const p = claim.payment;
  if (!p) return <EmptyState title="No payment">{noPaymentReason(claim)}</EmptyState>;
  return (
    <div className="stack">
      <div className="row-between">
        <div className="row row-tight">
          <Badge tone={PAYOUT_TONE[p.status]}>{titleCase(p.status)}</Badge>
          <strong>
            <Money cents={p.amountCents} />
          </strong>
          <span className="small muted">{p.currency.toUpperCase()}</span>
        </div>
        <ModeBadge mode={p.mode} />
      </div>
      {p.failureReason && (
        <div className="callout callout-danger" role="note">
          <p className="callout-title">Payout {p.status}</p>
          <p className="small">{p.failureReason}</p>
        </div>
      )}
      <div className="grid-2">
        <DefinitionList
          items={[
            { label: "Rail", value: "Stripe Global Payouts (v2 Outbound Payments)" },
            { label: "Recipient", value: claimantName },
            { label: "Statement descriptor", value: p.statementDescriptor ?? "—" },
            { label: "Created", value: formatDateTime(p.createdAt) },
            { label: "Last update", value: formatDateTime(p.updatedAt) },
          ]}
        />
        <DefinitionList
          items={[
            { label: "Outbound payment", value: <span className="mono">{p.outboundPaymentId}</span> },
            { label: "Recipient account", value: <span className="mono">{p.recipientId}</span> },
            { label: "Payout method", value: p.payoutMethodId ? <span className="mono">{p.payoutMethodId}</span> : "—" },
            { label: "Idempotency key", value: <span className="mono">{p.idempotencyKey}</span> },
          ]}
        />
      </div>
    </div>
  );
}
