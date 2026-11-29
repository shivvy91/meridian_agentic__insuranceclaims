/**
 * Result of re-verifying the whole SHA-256 hash chain: intact (with head hash and event count) or
 * broken at a specific sequence number with the reason (edit, deletion, or reordering detected).
 */
import type { LedgerVerification } from "@/core/types";
import { Mono } from "@/components/ui";
import { AuditStyles } from "./AuditStyles";

export function LedgerBanner({ verification, brokenRowHref }: { verification: LedgerVerification; brokenRowHref?: string }) {
  const count = verification.count.toLocaleString("en-US");
  if (verification.ok) {
    return (
      <div className="callout callout-success" role="status">
        <AuditStyles />
        <p className="callout-title">Chain verified — {count} events, every hash commits to its predecessor.</p>
        <p className="small at-banner-hash">
          Head hash <Mono>{verification.headHash}</Mono>
        </p>
      </div>
    );
  }
  return (
    <div className="callout callout-danger" role="alert">
      <AuditStyles />
      <p className="callout-title">
        Chain broken at seq {verification.brokenAtSeq ?? "?"}
        {verification.reason ? `: ${verification.reason}` : ""}
      </p>
      <p className="small at-banner-hash">
        {count} events stored. Last verified hash before the break <Mono>{verification.headHash}</Mono>
      </p>
      {brokenRowHref && verification.brokenAtSeq !== undefined && (
        <p className="small">
          <a href={brokenRowHref}>Jump to event #{verification.brokenAtSeq}</a> (if it is within the rows shown).
        </p>
      )}
    </div>
  );
}
