/**
 * Shared plumbing for the CRM agent's steps: idempotent writes through the CrmClient, merging of record
 * links and describe-driven field warnings into `claim.crm`, and one audit event per record operation.
 */
import type { AgentContext } from "@/core/agent";
import type { CrmClient, CrmWriteResult, SObjectFields } from "@/core/integrations";
import { MDL_902 } from "@/core/regulatory";
import type { CrmLinks, ExecutionMode, IntakeResult, Policy } from "@/core/types";
import type { FscObject } from "@/integrations/salesforce";

export interface SyncedRecord {
  sobject: FscObject;
  id: string;
  /** Value of the external-id field the record was upserted on (absent for plain updates). */
  externalId?: string;
  droppedFields: string[];
}

/** Order-preserving union (existing ids first), so re-runs never duplicate or reorder links. */
export function mergeUnique(existing: readonly string[] | undefined, added: readonly string[] = []): string[] {
  return [...new Set([...(existing ?? []), ...added])];
}

export function droppedFieldsWarning(sobject: string, fields: readonly string[]): string {
  return `${sobject}: dropped ${[...fields].sort().join(", ")} — not exposed by the org's describe (verify FSC field API names / field-level security)`;
}

export interface CrmLinksPatch {
  mode?: ExecutionMode;
  accountId?: string;
  policyId?: string;
  claimId?: string;
  paymentSummaryId?: string;
  caseId?: string;
  lastSyncAt?: string;
  participantIds?: string[];
  claimItemIds?: string[];
  claimCoverageIds?: string[];
  warnings?: string[];
}

/** Returns `current` with scalar links overwritten by defined patch values and id/warning lists unioned. */
export function applyCrmLinks(current: Partial<CrmLinks> | undefined, patch: CrmLinksPatch): CrmLinks {
  const base = current ?? {};
  const next: CrmLinks = {
    ...base,
    participantIds: mergeUnique(base.participantIds, patch.participantIds),
    claimItemIds: mergeUnique(base.claimItemIds, patch.claimItemIds),
    claimCoverageIds: mergeUnique(base.claimCoverageIds, patch.claimCoverageIds),
    warnings: mergeUnique(base.warnings, patch.warnings),
  };
  if (patch.mode !== undefined) next.mode = patch.mode;
  if (patch.accountId !== undefined) next.accountId = patch.accountId;
  if (patch.policyId !== undefined) next.policyId = patch.policyId;
  if (patch.claimId !== undefined) next.claimId = patch.claimId;
  if (patch.paymentSummaryId !== undefined) next.paymentSummaryId = patch.paymentSummaryId;
  if (patch.caseId !== undefined) next.caseId = patch.caseId;
  if (patch.lastSyncAt !== undefined) next.lastSyncAt = patch.lastSyncAt;
  return next;
}

/** The policy intake resolved for this claim, if any. */
export async function resolveClaimPolicy(ctx: AgentContext): Promise<Policy | undefined> {
  const number = ctx.claim.intake?.policyNumber;
  return number ? ctx.policies.get(number) : undefined;
}

/**
 * Account that represents the claimant. With a policy, the Account is the policyholder's, which is the
 * claimant only when the claimant is the insured; without one, the Account was built from the claimant.
 */
export function claimantAccountId(policy: Policy | undefined, intake: IntakeResult | undefined, accountId: string | undefined): string | undefined {
  return policy && intake?.claimant.role === "third_party" ? undefined : accountId;
}

/**
 * One sync pass over a claim. Every write lands its link on `ctx.claim.crm` immediately, so a failure part
 * way through still leaves the ids already written on the claim file (the retry upserts onto them).
 */
export class FscSession {
  constructor(private readonly ctx: AgentContext) {}

  get client(): CrmClient {
    return this.ctx.integrations.crm;
  }

  get mode(): ExecutionMode {
    return this.client.mode;
  }

  private get externalIdField(): string {
    return this.ctx.config.salesforce.externalIdField;
  }

  link(patch: CrmLinksPatch): void {
    this.ctx.claim.crm = applyCrmLinks(this.ctx.claim.crm, { mode: this.mode, ...patch });
  }

  warn(warning: string): void {
    this.link({ warnings: [warning] });
  }

  async upsert(sobject: FscObject, externalId: string, fields: SObjectFields): Promise<SyncedRecord> {
    const res = await this.client.upsertByExternalId(sobject, this.externalIdField, externalId, fields);
    return { ...this.noteDropped(sobject, res), externalId };
  }

  async update(sobject: FscObject, id: string, fields: SObjectFields): Promise<SyncedRecord> {
    return this.noteDropped(sobject, await this.client.update(sobject, id, fields));
  }

  private noteDropped(sobject: FscObject, res: CrmWriteResult): SyncedRecord {
    if (res.droppedFields.length > 0) this.warn(droppedFieldsWarning(sobject, res.droppedFields));
    return { sobject, id: res.id, droppedFields: res.droppedFields };
  }

  /**
   * Audits one record operation (MDL-902 §4: the system-of-record trail is part of the reconstructable file).
   * `exposeExternalId: false` keeps identifiers that are personal data (the Account's holder email) out of it.
   */
  async audit(action: string, record: SyncedRecord, detail: Record<string, unknown> = {}, opts: { exposeExternalId?: boolean } = {}): Promise<void> {
    await this.ctx.audit({
      action,
      category: "crm",
      mode: this.mode,
      regulatoryRefs: [MDL_902.fileDocumentation],
      detail: {
        sobject: record.sobject,
        recordId: record.id,
        ...(opts.exposeExternalId === false || record.externalId === undefined ? {} : { externalId: record.externalId }),
        droppedFields: record.droppedFields,
        ...detail,
      },
    });
  }

  /** Audits a batch of records of one sObject as a single event that lists each operation. */
  async auditBatch(action: string, sobject: FscObject, records: readonly SyncedRecord[], detail: Record<string, unknown> = {}): Promise<void> {
    await this.ctx.audit({
      action,
      category: "crm",
      mode: this.mode,
      regulatoryRefs: [MDL_902.fileDocumentation],
      detail: {
        sobject,
        count: records.length,
        records: records.map((r) => ({ recordId: r.id, externalId: r.externalId, droppedFields: r.droppedFields })),
        ...detail,
      },
    });
  }
}

const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function formatCents(cents: number): string {
  return USD.format(cents / 100);
}
