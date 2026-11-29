/**
 * Trace Register — the event log built from the audit ledger (WP2).
 *
 * PHASE 0 STUB: the signature is final; WP2 replaces the body. Pure: no clock, no I/O.
 */
import type { AuditEvent, ClaimRecord, EventLog, ProcessCharter } from "@/core/types";

/** One TraceEvent per step-level ledger row, ordered by ledger seq; claims without ledger rows are flagged degraded. */
export function buildEventLog(claims: readonly ClaimRecord[], events: readonly AuditEvent[], charter: ProcessCharter): EventLog {
  throw new Error("not implemented: WP2");
}
