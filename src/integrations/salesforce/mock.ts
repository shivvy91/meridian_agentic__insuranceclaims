/**
 * Mock Salesforce FSC org — an in-process stand-in for the insurance data model, persisted in `sf_records`.
 *
 * Behaves like the live adapter where it matters to callers:
 *  - describe-driven writes: `describeFields` exposes the field charter's fields (+ Id, Name and the external-id
 *    field); any other field in a write is dropped and reported in `droppedFields`;
 *  - upsert-by-external-id semantics (the URL value wins), unique external ids (DUPLICATE_VALUE on create);
 *  - `findOne` equality match where the key `Id` matches the record id (15- or 18-char form);
 *  - plausible 18-character ids per object key prefix, with the real case-safe checksum suffix;
 *  - Salesforce-shaped errors (`SalesforceApiError` with NOT_FOUND / INVALID_TYPE / DUPLICATE_VALUE).
 * InsurancePolicy records are seeded from SAMPLE_POLICIES (Name = policy number) on first use, and again after
 * a database reset (the seed marker lives in the same database).
 */
import type { Collection, Database } from "@/core/db";
import type { CrmClient, CrmRecord, CrmWriteResult, SObjectFields } from "@/core/integrations";
import type { Policy } from "@/core/types";
import { SAMPLE_POLICIES } from "@/data/policies";
import { SalesforceApiError } from "./errors";
import { FSC_EXTERNAL_IDS, FSC_FIELD_NAMES, INSURANCE_POLICY_FIELDS, buildFields, isFscObject, type FscObject } from "./field-map";
import { assertLimit, assertSoqlIdentifier, assertWhere, isSoqlIdentifier } from "./soql";

/** Key prefixes for mock ids. Plausible look-alikes only: real FSC key prefixes are not relied on anywhere. */
export const MOCK_KEY_PREFIXES: Readonly<Record<FscObject, string>> = {
  Account: "001",
  Case: "500",
  InsurancePolicy: "0YT",
  Claim: "0Zu",
  ClaimParticipant: "0Zv",
  ClaimItem: "0Zw",
  ClaimCoverage: "0Zx",
  ClaimPaymentSummary: "0Zy",
};

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const CASE_SAFE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
const ID_SPACE = 62n ** 9n;
// Odd and not a multiple of 31, so coprime with 62^9 = 2^9·31^9: seq ↦ seq·K mod 62^9 is a bijection — ids
// stay unique per sequence number without looking sequential.
const ID_SCRAMBLE = 2_654_435_761n;
const MOCK_POD = "8a";
const SEED_MARKER = "sf_mock:seeded";
const DEFAULT_LIST_LIMIT = 200;

/**
 * Salesforce's 3-character case-safe suffix: for each 5-character chunk of the 15-character id, bit i is set
 * when character i is an uppercase letter; the 5-bit value indexes A–Z0–5.
 */
export function caseSafeSuffix(id15: string): string {
  let suffix = "";
  for (let chunk = 0; chunk < 3; chunk++) {
    let bits = 0;
    for (let i = 0; i < 5; i++) {
      const c = id15.charAt(chunk * 5 + i);
      if (c >= "A" && c <= "Z") bits |= 1 << i;
    }
    suffix += CASE_SAFE_ALPHABET.charAt(bits);
  }
  return suffix;
}

/** Per-prefix offset so the n-th Account and the n-th Claim do not share an id body. */
function prefixSalt(prefix: string): bigint {
  let v = 0n;
  for (const c of prefix) v = v * 62n + BigInt(BASE62.indexOf(c));
  return v * 104_729n;
}

/** 18-char id: key prefix (3) + pod (2) + reserved "0" + scrambled base-62 counter (9) + case-safe suffix (3). */
export function mockRecordId(prefix: string, seq: number): string {
  if (!/^[0-9A-Za-z]{3}$/.test(prefix)) throw new Error(`Invalid key prefix ${JSON.stringify(prefix)}`);
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error("Record sequence must be a positive integer");
  let n = ((BigInt(seq) + prefixSalt(prefix)) * ID_SCRAMBLE) % ID_SPACE;
  let body = "";
  for (let i = 0; i < 9; i++) {
    body = BASE62[Number(n % 62n)] + body;
    n /= 62n;
  }
  const id15 = `${prefix}${MOCK_POD}0${body}`;
  return id15 + caseSafeSuffix(id15);
}

/* ───────────────────────────── Per-database write serialization ───────────────────────────── */

const g = globalThis as unknown as { __meridianSfMockQueues?: WeakMap<Database, Promise<unknown>> };

/** Runs `fn` after every earlier mock-org operation on the same database (all adapter instances share it). */
function serialize<T>(db: Database, fn: () => Promise<T>): Promise<T> {
  g.__meridianSfMockQueues ??= new WeakMap();
  const previous = g.__meridianSfMockQueues.get(db) ?? Promise.resolve();
  const run = previous.then(fn);
  g.__meridianSfMockQueues.set(
    db,
    run.catch(() => undefined),
  );
  return run;
}

/* ───────────────────────────── Mock org ───────────────────────────── */

export interface MockFscOrgOptions {
  externalIdField: string;
  /** Clock for record timestamps (default: wall clock — the mock plays an external system). */
  now?: () => Date;
  /** Policies seeded as InsurancePolicy records on first use (default SAMPLE_POLICIES). */
  seedPolicies?: readonly Policy[];
}

function apiError(operation: string, status: number, errorCode: string, message: string, fields: string[] = []): SalesforceApiError {
  return new SalesforceApiError(operation, status, [{ errorCode, message, fields }]);
}

function omitField(fields: SObjectFields, name: string): SObjectFields {
  const out: SObjectFields = {};
  for (const [k, v] of Object.entries(fields)) if (k !== name) out[k] = v;
  return out;
}

function idMatches(recordId: string, value: string): boolean {
  return recordId === value || (value.length === 15 && recordId.startsWith(value));
}

export class MockFscOrg implements CrmClient {
  readonly mode = "mock" as const;
  private readonly externalIdField: string;
  private readonly now: () => Date;
  private readonly seedPolicies: readonly Policy[];
  private readonly describeCache = new Map<FscObject, ReadonlySet<string>>();

  constructor(
    private readonly db: Database,
    opts: MockFscOrgOptions,
  ) {
    this.externalIdField = assertSoqlIdentifier(opts.externalIdField);
    this.now = opts.now ?? (() => new Date());
    this.seedPolicies = opts.seedPolicies ?? SAMPLE_POLICIES;
  }

  private get records(): Collection<CrmRecord> {
    return this.db.collection<CrmRecord>("sf_records");
  }

  async describeFields(sobject: string): Promise<Set<string>> {
    return new Set(this.describe(this.assertObject(sobject, `describe ${sobject}`)));
  }

  create(sobject: string, fields: SObjectFields): Promise<CrmWriteResult> {
    const op = `create ${sobject}`;
    return this.exclusive(async () => {
      const obj = this.assertObject(sobject, op);
      const { kept, dropped } = this.split(obj, fields);
      await this.assertUniqueExternalId(obj, kept, op);
      const rec = await this.insert(obj, kept);
      return { id: rec.id, sobject: obj, droppedFields: dropped };
    });
  }

  update(sobject: string, id: string, fields: SObjectFields): Promise<CrmWriteResult> {
    const op = `update ${sobject}`;
    return this.exclusive(async () => {
      const obj = this.assertObject(sobject, op);
      const existing = await this.records.get(id);
      if (!existing || existing.sobject !== obj) throw apiError(op, 404, "NOT_FOUND", "The requested resource does not exist");
      const { kept, dropped } = this.split(obj, fields);
      await this.assertUniqueExternalId(obj, kept, op, existing.id);
      await this.save(existing, kept);
      return { id: existing.id, sobject: obj, droppedFields: dropped };
    });
  }

  upsertByExternalId(sobject: string, externalIdField: string, externalId: string, fields: SObjectFields): Promise<CrmWriteResult> {
    const op = `upsert ${sobject}`;
    return this.exclusive(async () => {
      const obj = this.assertObject(sobject, op);
      if (!isSoqlIdentifier(externalIdField) || externalIdField !== this.externalIdField) {
        throw apiError(op, 404, "NOT_FOUND", `Provided external ID field does not exist or is not accessible: ${externalIdField.slice(0, 64)}`);
      }
      if (externalId.trim() === "") throw apiError(op, 400, "MALFORMED_QUERY", "External ID value must not be blank", [externalIdField]);
      // The external id travels in the URL; a body value for the same field is ignored.
      const { kept, dropped } = this.split(obj, omitField(fields, externalIdField));
      const existing = await this.findByExternalId(obj, externalId);
      if (existing) {
        await this.save(existing, kept);
        return { id: existing.id, sobject: obj, droppedFields: dropped };
      }
      const rec = await this.insert(obj, { ...kept, [externalIdField]: externalId });
      return { id: rec.id, sobject: obj, droppedFields: dropped };
    });
  }

  findOne(sobject: string, where: Record<string, string>): Promise<CrmRecord | undefined> {
    const op = `query ${sobject}`;
    return this.exclusive(async () => {
      const obj = this.assertObject(sobject, op);
      assertWhere(where);
      const conditions = Object.entries(where);
      return (await this.records.list()).find(
        (r) =>
          r.sobject === obj &&
          conditions.every(([field, value]) => {
            if (field === "Id") return idMatches(r.id, value);
            const actual = r.fields[field];
            return actual !== undefined && actual !== null && String(actual) === value;
          }),
      );
    });
  }

  /** Records of one sObject in creation order. */
  list(sobject: string, limit: number = DEFAULT_LIST_LIMIT): Promise<CrmRecord[]> {
    const op = `query ${sobject}`;
    return this.exclusive(async () => {
      const obj = this.assertObject(sobject, op);
      const max = assertLimit(limit);
      return (await this.records.list()).filter((r) => r.sobject === obj).slice(0, max);
    });
  }

  /* ───────────── internals (callers hold the per-database queue) ───────────── */

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return serialize(this.db, async () => {
      await this.ensureSeeded();
      return fn();
    });
  }

  private async ensureSeeded(): Promise<void> {
    const meta = this.db.collection<{ id: string; value: number }>("meta");
    if (await meta.get(SEED_MARKER)) return;
    for (const policy of this.seedPolicies) {
      const externalId = FSC_EXTERNAL_IDS.policy(policy.policyNumber);
      if (await this.findByExternalId("InsurancePolicy", externalId)) continue;
      await this.insert("InsurancePolicy", { ...buildFields(INSURANCE_POLICY_FIELDS, { policy }), [this.externalIdField]: externalId });
    }
    await meta.upsert({ id: SEED_MARKER, value: this.seedPolicies.length });
  }

  private assertObject(sobject: string, operation: string): FscObject {
    if (!isFscObject(sobject)) throw apiError(operation, 400, "INVALID_TYPE", `sObject type '${sobject.slice(0, 64)}' is not supported`);
    return sobject;
  }

  private describe(obj: FscObject): ReadonlySet<string> {
    let fields = this.describeCache.get(obj);
    if (!fields) {
      fields = new Set(["Id", "Name", this.externalIdField, ...FSC_FIELD_NAMES[obj]]);
      this.describeCache.set(obj, fields);
    }
    return fields;
  }

  /** Keeps fields the describe exposes as writable (Id never is); everything else is dropped and reported. */
  private split(obj: FscObject, fields: SObjectFields): { kept: SObjectFields; dropped: string[] } {
    const known = this.describe(obj);
    const kept: SObjectFields = {};
    const dropped: string[] = [];
    for (const [name, value] of Object.entries(fields)) {
      if (name !== "Id" && known.has(name)) kept[name] = value;
      else dropped.push(name);
    }
    return { kept, dropped };
  }

  private async findByExternalId(obj: FscObject, externalId: string): Promise<CrmRecord | undefined> {
    return (await this.records.list()).find((r) => r.sobject === obj && r.fields[this.externalIdField] === externalId);
  }

  private async assertUniqueExternalId(obj: FscObject, fields: SObjectFields, operation: string, selfId?: string): Promise<void> {
    const value = fields[this.externalIdField];
    if (typeof value !== "string" || value === "") return;
    const clash = await this.findByExternalId(obj, value);
    if (clash && clash.id !== selfId) {
      throw apiError(operation, 400, "DUPLICATE_VALUE", `duplicate value found: ${this.externalIdField} duplicates value on record with id: ${clash.id}`, [this.externalIdField]);
    }
  }

  private async insert(obj: FscObject, fields: SObjectFields): Promise<CrmRecord> {
    const seq = await this.db.nextSequence(`sf_mock:${obj}`);
    const at = this.now().toISOString();
    return this.records.upsert({ id: mockRecordId(MOCK_KEY_PREFIXES[obj], seq), sobject: obj, fields, createdAt: at, updatedAt: at });
  }

  private async save(existing: CrmRecord, fields: SObjectFields): Promise<CrmRecord> {
    return this.records.upsert({ ...existing, fields: { ...existing.fields, ...fields }, updatedAt: this.now().toISOString() });
  }
}
