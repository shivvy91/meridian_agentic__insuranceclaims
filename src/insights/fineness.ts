/**
 * Fineness Check — a well-formedness checklist for a charter (WP6). Passing means well-formed, not correct.
 *
 * PHASE 0 STUB: the signature is final; WP6 replaces the body. Pure: no clock, no I/O.
 */
import type { AuditEvent, CharterAmendment, FinenessReport, ProcessCharter } from "@/core/types";

export interface FinenessContext {
  /** Published snapshots by version (`version:<v>` documents). */
  snapshots: ReadonlyMap<string, ProcessCharter>;
  amendments: readonly CharterAmendment[];
  events: readonly AuditEvent[];
  /** Whether `charter` is the active document (integrity checks apply only to it). */
  isActive: boolean;
}

export function assessCharter(charter: ProcessCharter, ctx: FinenessContext): FinenessReport {
  throw new Error("not implemented: WP6");
}
