/**
 * Live Salesforce FSC adapter (REST API).
 *
 *  - Auth: OAuth 2.0 client-credentials flow (`POST {instanceUrl}/services/oauth2/token`, form-encoded). The
 *    token is cached until shortly before expiry. Salesforce client-credentials responses usually carry no
 *    `expires_in` (the org's session timeout applies), so a conservative lifetime is assumed and a 401 forces
 *    one re-authentication + retry.
 *  - sObjects: create (POST), update (PATCH /{id}), upsert by external id, describe (cached per sObject).
 *  - Describe-driven mapping: intended fields the org does not expose as createable (create/insert) or
 *    updateable (update) are dropped and returned in `droppedFields` instead of failing the write.
 *  - Upsert: looks the record up by external id first, then PATCHes it by Id with updateable fields; otherwise
 *    inserts through the external-id upsert endpoint with createable fields. This avoids sending
 *    create-only fields (e.g. master-detail parents) on update, which Salesforce rejects.
 *  - Queries: SOQL with validated identifiers and escaped string literals (see soql.ts).
 *  - Secrets: the access token and client secret are only ever placed in request headers/bodies — never in
 *    error messages, return values, or logs. Errors name the operation, not the URL (queries carry data).
 */
import type { CrmClient, CrmRecord, CrmWriteResult, SObjectFields } from "@/core/integrations";
import { SalesforceApiError, parseSalesforceErrors } from "./errors";
import { FSC_FIELD_NAMES, isFscObject } from "./field-map";
import { assertLimit, assertSoqlIdentifier, buildFindOneSoql, buildSoql } from "./soql";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface SalesforceLiveOptions {
  /** My Domain URL, e.g. https://acme.my.salesforce.com (https only). */
  instanceUrl: string;
  clientId: string;
  clientSecret: string;
  /** "v62.0" or "62.0". */
  apiVersion: string;
  externalIdField: string;
  /** Epoch-ms clock for token expiry (default Date.now). */
  now?: () => number;
  /** Token lifetime assumed when the token response has no `expires_in` (default 15 minutes). */
  defaultTokenTtlMs?: number;
  /** Refresh this long before expiry (default 60 s). */
  tokenRefreshMarginMs?: number;
  /** Per-request timeout (default 30 s). */
  requestTimeoutMs?: number;
}

interface CachedToken {
  accessToken: string;
  /** REST base returned by the token endpoint (falls back to the configured instance URL). */
  instanceUrl: string;
  expiresAt: number;
}

interface DescribeInfo {
  /** Every field the org exposes on the sObject (queryable names). */
  names: ReadonlySet<string>;
  createable: ReadonlySet<string>;
  updateable: ReadonlySet<string>;
  externalIds: ReadonlySet<string>;
}

const RECORD_ID_RE = /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/;
const DEFAULT_TOKEN_TTL_MS = 15 * 60_000;
const DEFAULT_REFRESH_MARGIN_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_LIST_LIMIT = 200;

/** Accepts "v62.0" / "62.0" → "v62.0". */
export function normalizeApiVersion(version: string): string {
  const v = version.trim().replace(/^v/i, "");
  if (!/^\d{2,3}\.\d$/.test(v)) throw new Error(`Invalid Salesforce API version ${JSON.stringify(version)} (expected e.g. "v62.0")`);
  return `v${v}`;
}

/** Validates an https base URL and strips trailing slashes. */
export function normalizeInstanceUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new Error("SALESFORCE_INSTANCE_URL is not a valid URL");
  }
  if (parsed.protocol !== "https:") throw new Error("SALESFORCE_INSTANCE_URL must use https");
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function assertRecordId(id: string, operation: string): string {
  if (!RECORD_ID_RE.test(id)) {
    throw new SalesforceApiError(operation, 400, [{ errorCode: "MALFORMED_ID", message: "Record id must be a 15- or 18-character Salesforce id", fields: [] }]);
  }
  return id;
}

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (text.trim() === "") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function filterFields(fields: SObjectFields, allowed: ReadonlySet<string>): { kept: SObjectFields; dropped: string[] } {
  const kept: SObjectFields = {};
  const dropped: string[] = [];
  for (const [name, value] of Object.entries(fields)) {
    if (allowed.has(name)) kept[name] = value;
    else dropped.push(name);
  }
  return { kept, dropped };
}

function omitField(fields: SObjectFields, name: string): SObjectFields {
  const out: SObjectFields = {};
  for (const [k, v] of Object.entries(fields)) if (k !== name) out[k] = v;
  return out;
}

/** Parses a describe response into field-name sets; tolerant of missing properties. */
export function parseDescribe(body: unknown): DescribeInfo {
  const names = new Set<string>();
  const createable = new Set<string>();
  const updateable = new Set<string>();
  const externalIds = new Set<string>();
  const fields = isRecord(body) && Array.isArray(body.fields) ? body.fields : [];
  for (const f of fields) {
    if (!isRecord(f) || typeof f.name !== "string") continue;
    names.add(f.name);
    if (f.createable === true) createable.add(f.name);
    if (f.updateable === true) updateable.add(f.name);
    if (f.externalId === true) externalIds.add(f.name);
  }
  return { names, createable, updateable, externalIds };
}

function isoOrUndefined(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const ms = Date.parse(v.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

/** SOQL row → CrmRecord (scalar fields only; `attributes` and relationship objects are dropped). */
export function toCrmRecord(sobject: string, row: Record<string, unknown>): CrmRecord | undefined {
  if (typeof row.Id !== "string") return undefined;
  const fields: SObjectFields = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === "attributes") continue;
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") fields[k] = v;
  }
  const createdAt = isoOrUndefined(row.CreatedDate) ?? isoOrUndefined(row.LastModifiedDate) ?? "";
  return { id: row.Id, sobject, fields, createdAt, updatedAt: isoOrUndefined(row.LastModifiedDate) ?? createdAt };
}

function queryRows(body: unknown): Record<string, unknown>[] {
  return isRecord(body) && Array.isArray(body.records) ? body.records.filter(isRecord) : [];
}

function readWriteId(body: unknown): string | undefined {
  return isRecord(body) && typeof body.id === "string" && body.id !== "" ? body.id : undefined;
}

export class SalesforceLiveClient implements CrmClient {
  readonly mode = "live" as const;
  private readonly instanceUrl: string;
  private readonly apiVersion: string;
  private readonly externalIdField: string;
  private readonly now: () => number;
  private readonly tokenTtlMs: number;
  private readonly refreshMarginMs: number;
  private readonly timeoutMs: number;
  private token: CachedToken | undefined;
  private tokenRequest: Promise<CachedToken> | undefined;
  private readonly describeCache = new Map<string, Promise<DescribeInfo>>();

  constructor(
    private readonly opts: SalesforceLiveOptions,
    private readonly fetchImpl: FetchLike = (input, init) => globalThis.fetch(input, init),
  ) {
    if (!opts.clientId || !opts.clientSecret) throw new Error("Salesforce live mode needs SALESFORCE_CLIENT_ID and SALESFORCE_CLIENT_SECRET");
    this.instanceUrl = normalizeInstanceUrl(opts.instanceUrl);
    this.apiVersion = normalizeApiVersion(opts.apiVersion);
    this.externalIdField = assertSoqlIdentifier(opts.externalIdField);
    this.now = opts.now ?? Date.now;
    this.tokenTtlMs = opts.defaultTokenTtlMs ?? DEFAULT_TOKEN_TTL_MS;
    this.refreshMarginMs = opts.tokenRefreshMarginMs ?? DEFAULT_REFRESH_MARGIN_MS;
    this.timeoutMs = opts.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /* ───────────────────────────── CrmClient ───────────────────────────── */

  async describeFields(sobject: string): Promise<Set<string>> {
    return new Set((await this.describe(sobject)).createable);
  }

  async create(sobject: string, fields: SObjectFields): Promise<CrmWriteResult> {
    const obj = assertSoqlIdentifier(sobject, "sObject");
    const op = `create ${obj}`;
    const { kept, dropped } = filterFields(fields, (await this.describe(obj)).createable);
    const body = await this.send("POST", `/sobjects/${obj}`, op, kept);
    const id = readWriteId(body);
    if (!id) throw new SalesforceApiError(op, 200, parseSalesforceErrors(body));
    return { id, sobject: obj, droppedFields: dropped };
  }

  async update(sobject: string, id: string, fields: SObjectFields): Promise<CrmWriteResult> {
    const obj = assertSoqlIdentifier(sobject, "sObject");
    const op = `update ${obj}`;
    assertRecordId(id, op);
    const { kept, dropped } = filterFields(fields, (await this.describe(obj)).updateable);
    if (Object.keys(kept).length > 0) await this.send("PATCH", `/sobjects/${obj}/${id}`, op, kept);
    return { id, sobject: obj, droppedFields: dropped };
  }

  async upsertByExternalId(sobject: string, externalIdField: string, externalId: string, fields: SObjectFields): Promise<CrmWriteResult> {
    const obj = assertSoqlIdentifier(sobject, "sObject");
    const extField = assertSoqlIdentifier(externalIdField);
    const op = `upsert ${obj}`;
    if (externalId.trim() === "") throw new SalesforceApiError(op, 400, [{ errorCode: "MALFORMED_QUERY", message: "External ID value must not be blank", fields: [extField] }]);
    // encodeURIComponent leaves "." and ".." intact, and URL normalization would turn ".../Claim/Field/.." into a
    // different resource path. Reject dot segments outright (they are never legitimate Meridian external ids).
    if (externalId === "." || externalId === "..") {
      throw new SalesforceApiError(op, 400, [{ errorCode: "MALFORMED_QUERY", message: "External ID value must not be a dot segment", fields: [extField] }]);
    }
    const info = await this.describe(obj);
    if (!info.externalIds.has(extField)) {
      throw new SalesforceApiError(op, 400, [
        {
          errorCode: "INVALID_FIELD",
          message: `${obj}.${extField} is not an External ID field in this org — create it (Text(255), External ID, Unique) or set SALESFORCE_EXTERNAL_ID_FIELD`,
          fields: [extField],
        },
      ]);
    }
    // The external id travels in the URL; a body value for the same field is ignored.
    const intended = omitField(fields, extField);

    const existing = await this.findOne(obj, { [extField]: externalId });
    if (existing) return this.update(obj, existing.id, intended);

    const { kept, dropped } = filterFields(intended, info.createable);
    const body = await this.send("PATCH", `/sobjects/${obj}/${extField}/${encodeURIComponent(externalId)}`, op, kept);
    // 201 carries { id, created: true }; a concurrent insert can turn this into an update (200 / legacy 204).
    const id = readWriteId(body) ?? (await this.findOne(obj, { [extField]: externalId }))?.id;
    if (!id) throw new SalesforceApiError(op, 200, [{ errorCode: "UNKNOWN_ERROR", message: "upsert returned no record id", fields: [] }]);
    return { id, sobject: obj, droppedFields: dropped };
  }

  async findOne(sobject: string, where: Record<string, string>): Promise<CrmRecord | undefined> {
    const obj = assertSoqlIdentifier(sobject, "sObject");
    const soql = buildFindOneSoql(obj, await this.selectList(obj), where);
    const [row] = queryRows(await this.send("GET", `/query?q=${encodeURIComponent(soql)}`, `query ${obj}`));
    return row ? toCrmRecord(obj, row) : undefined;
  }

  /** Records of one sObject in creation order (oldest first). */
  async list(sobject: string, limit: number = DEFAULT_LIST_LIMIT): Promise<CrmRecord[]> {
    const obj = assertSoqlIdentifier(sobject, "sObject");
    const soql = buildSoql({
      sobject: obj,
      fields: await this.selectList(obj),
      orderBy: [
        { field: "CreatedDate", direction: "ASC" },
        { field: "Id", direction: "ASC" },
      ],
      limit: assertLimit(limit),
    });
    return queryRows(await this.send("GET", `/query?q=${encodeURIComponent(soql)}`, `query ${obj}`))
      .map((row) => toCrmRecord(obj, row))
      .filter((r): r is CrmRecord => r !== undefined);
  }

  /* ───────────────────────────── internals ───────────────────────────── */

  /** Id + audit dates + the mapped fields (and external id) that this org actually exposes. */
  private async selectList(obj: string): Promise<string[]> {
    const info = await this.describe(obj);
    const mapped = isFscObject(obj) ? FSC_FIELD_NAMES[obj] : ["Name"];
    const wanted = ["CreatedDate", "LastModifiedDate", ...mapped, this.externalIdField];
    return ["Id", ...new Set(wanted.filter((f) => f !== "Id" && info.names.has(f)))];
  }

  private describe(sobject: string): Promise<DescribeInfo> {
    const obj = assertSoqlIdentifier(sobject, "sObject");
    let cached = this.describeCache.get(obj);
    if (!cached) {
      cached = this.send("GET", `/sobjects/${obj}/describe`, `describe ${obj}`).then(parseDescribe);
      // Failures are not cached: the next call retries.
      cached.catch(() => this.describeCache.delete(obj));
      this.describeCache.set(obj, cached);
    }
    return cached;
  }

  private async send(method: "GET" | "POST" | "PATCH", path: string, operation: string, body?: SObjectFields, reauthenticated = false): Promise<unknown> {
    const token = await this.accessToken();
    const headers: Record<string, string> = { Authorization: `Bearer ${token.accessToken}`, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await this.fetchImpl(`${token.instanceUrl}/services/data/${this.apiVersion}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (res.status === 401 && !reauthenticated) {
      // Session expired or revoked before our assumed lifetime: re-authenticate once.
      await res.body?.cancel();
      if (this.token === token) this.token = undefined;
      return this.send(method, path, operation, body, true);
    }
    const payload = await readBody(res);
    if (!res.ok) throw new SalesforceApiError(operation, res.status, parseSalesforceErrors(payload));
    return payload;
  }

  private accessToken(): Promise<CachedToken> {
    if (this.token && this.token.expiresAt > this.now()) return Promise.resolve(this.token);
    this.tokenRequest ??= this.requestToken().finally(() => {
      this.tokenRequest = undefined;
    });
    return this.tokenRequest;
  }

  private async requestToken(): Promise<CachedToken> {
    const op = "OAuth token request";
    const form = new URLSearchParams({ grant_type: "client_credentials", client_id: this.opts.clientId, client_secret: this.opts.clientSecret });
    const res = await this.fetchImpl(`${this.instanceUrl}/services/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: form.toString(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const payload = await readBody(res);
    if (!res.ok) throw new SalesforceApiError(op, res.status, parseSalesforceErrors(payload));
    if (!isRecord(payload) || typeof payload.access_token !== "string" || payload.access_token === "") {
      throw new SalesforceApiError(op, res.status, [{ errorCode: "INVALID_TOKEN_RESPONSE", message: "token response did not include an access_token", fields: [] }]);
    }
    const expiresInSec = typeof payload.expires_in === "number" ? payload.expires_in : Number(payload.expires_in);
    const ttl = Number.isFinite(expiresInSec) && expiresInSec > 0 ? expiresInSec * 1000 : this.tokenTtlMs;
    // Never let the margin swallow a short lifetime entirely.
    const usable = Math.max(ttl - this.refreshMarginMs, ttl / 2);
    this.token = {
      accessToken: payload.access_token,
      instanceUrl: typeof payload.instance_url === "string" ? safeInstanceUrl(payload.instance_url, this.instanceUrl) : this.instanceUrl,
      expiresAt: this.now() + usable,
    };
    return this.token;
  }
}

function safeInstanceUrl(candidate: string, fallback: string): string {
  try {
    return normalizeInstanceUrl(candidate);
  } catch {
    return fallback;
  }
}
